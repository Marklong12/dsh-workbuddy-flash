/** Local HTTP server exposing an OpenAI-compatible reverse proxy. */

import http from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { ProxyError, errorBody } from './errors.js'
import { CredentialManager, endpointForCredential, profileForCredential } from './credentials.js'
import { PLUGIN_NAME, PLUGIN_VERSION, normalizeConfig, resolveUpstreamModel } from './config.js'
import { ChatAccumulator, SseParser, transformSseLine } from './sse.js'
import { buildChatRequest } from './upstream.js'

function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest()
  const hb = createHash('sha256').update(String(b)).digest()
  return timingSafeEqual(ha, hb) && String(a) === String(b)
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent) {
    res.end()
    return
  }
  const payload = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    ...extraHeaders,
  })
  res.end(payload)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      reject(new ProxyError(413, 'payload_too_large', `request body exceeds ${limit} bytes`))
      return
    }
    const chunks = []
    let size = 0
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      size += chunk.length
      if (size > limit) {
        failed = true
        reject(new ProxyError(413, 'payload_too_large', `request body exceeds ${limit} bytes`))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (!failed) reject(err)
    })
  })
}

async function readJson(req, cfg) {
  const raw = await readBody(req, cfg.maxBodyBytes)
  if (raw.length === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new ProxyError(400, 'invalid_json', 'request body is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProxyError(400, 'invalid_request', 'request body must be a JSON object')
  }
  return parsed
}

/** Feed an upstream SSE byte stream into callbacks line by line. */
async function consumeSseStream(body, onLine) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      pending += decoder.decode(value, { stream: true })
      let idx
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx)
        pending = pending.slice(idx + 1)
        onLine(line)
      }
    }
    pending += decoder.decode()
    if (pending) onLine(pending)
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
}

/**
 * @param {object} rawConfig user config (see config.js)
 * @param {(message: string) => void} log
 */
export function createProxyServer(rawConfig, log = (msg) => console.error(`[${PLUGIN_NAME}] ${msg}`)) {
  const cfg = normalizeConfig(rawConfig)
  const credentials = new CredentialManager(cfg, log)
  let actualPort = cfg.port

  function modelsResponse() {
    const ids = [cfg.model, ...Object.keys(cfg.modelAliases), ...cfg.extraModels]
    const unique = [...new Set(ids.filter(Boolean))]
    return {
      object: 'list',
      data: unique.map((id) => ({
        id,
        object: 'model',
        created: 0,
        owned_by: 'workbuddy',
      })),
    }
  }

  function isAuthorized(req) {
    if (!cfg.apiKey) return true
    const auth = req.headers.authorization
    let token = ''
    if (typeof auth === 'string' && /^bearer\s+/i.test(auth)) token = auth.replace(/^bearer\s+/i, '').trim()
    if (!token && typeof req.headers['x-api-key'] === 'string') token = req.headers['x-api-key'].trim()
    return safeEqual(token, cfg.apiKey)
  }

  function applyCors(req, res) {
    if (!cfg.cors) return
    const origin = req.headers.origin
    res.setHeader('Access-Control-Allow-Origin', cfg.cors === '*' ? '*' : cfg.cors)
    if (cfg.cors !== '*' && origin) res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Api-Key')
  }

  async function handleModels(res) {
    sendJson(res, 200, modelsResponse())
  }

  async function handleHealth(res) {
    const status = await credentials.status()
    const body = {
      ok: true,
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      mode: 'reverse-proxy',
      model: cfg.model,
      upstream: cfg.upstreamEndpoint || (status.domain ? endpointForCredential(status.domain, '', cfg.upstreamEndpoint) : null),
      authRequired: Boolean(cfg.apiKey),
      credential: { ...status },
    }
    if (cfg.apiKey) delete body.credential.uid
    sendJson(res, 200, body)
  }

  async function handleChatCompletions(req, res) {
    const startedAt = Date.now()
    const body = await readJson(req, cfg)
    const publicModel = String(body.model || cfg.model)
    const wantsStream = body.stream === true

    const credential = await credentials.get()
    const { url, headers, payload } = buildChatRequest(cfg, credential, body)

    const abort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) abort.abort()
    }
    res.on('close', onClose)

    let upstream
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(cfg.requestTimeoutMs)]),
      })
    } catch (err) {
      res.off('close', onClose)
      if (abort.signal.aborted) return // downstream client went away
      const message = err instanceof Error ? err.message : String(err)
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new ProxyError(
        timeout ? 504 : 502,
        timeout ? 'upstream_timeout' : 'upstream_unreachable',
        `failed to reach WorkBuddy upstream: ${message}`,
      )
    }

    try {
      if (!upstream.ok) {
        const text = await upstream.text()
        let upstreamJson = null
        try {
          upstreamJson = JSON.parse(text)
        } catch {
          /* non-JSON upstream error */
        }
        if (cfg.verbose) log(`POST /v1/chat/completions model=${publicModel} -> upstream ${upstream.status}`)
        if (upstreamJson && upstreamJson.error) {
          sendJson(res, upstream.status, upstreamJson)
        } else {
          const detail = (upstreamJson?.message || text || upstream.statusText || '').slice(0, 2000)
          sendJson(res, upstream.status, errorBody('upstream_error', `WorkBuddy upstream returned HTTP ${upstream.status}: ${detail}`, 'upstream_error'))
        }
        return
      }

      const contentType = upstream.headers.get('content-type') || ''
      const isSse = contentType.includes('text/event-stream')

      if (wantsStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        if (isSse) {
          await consumeSseStream(upstream.body, (line) => {
            res.write(`${transformSseLine(line, publicModel)}\n`)
          })
        } else {
          const json = await upstream.json().catch(() => null)
          const acc = new ChatAccumulator()
          if (json) acc.feed(json)
          for (const event of acc.toSseEvents(publicModel)) res.write(event)
        }
        res.end()
      } else {
        const acc = new ChatAccumulator()
        if (isSse) {
          const parser = new SseParser()
          await consumeSseStream(upstream.body, (line) => {
            for (const chunk of parser.push(`${line}\n`)) acc.feed(chunk)
          })
          for (const chunk of parser.flush()) acc.feed(chunk)
        } else {
          const json = await upstream.json().catch(() => null)
          if (json) acc.feed(json)
        }
        sendJson(res, 200, acc.toCompletion(publicModel))
      }
    } catch (err) {
      if (abort.signal.aborted) {
        if (!res.writableEnded) res.end()
      } else if (!res.headersSent) {
        throw err
      } else {
        const message = err instanceof Error ? err.message : String(err)
        log(`stream aborted: ${message}`)
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ error: { message: `upstream stream error: ${message}`, type: 'upstream_error', code: 'stream_error' } })}\n\n`)
          res.end()
        }
      }
    } finally {
      res.off('close', onClose)
      if (cfg.verbose) {
        log(`POST /v1/chat/completions model=${publicModel} stream=${wantsStream} -> ${res.statusCode} (${Date.now() - startedAt}ms)`)
      }
    }
  }

  async function route(req, res) {
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.pathname

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'GET' && (path === '/' || path === '/health')) {
      if (path === '/') {
        sendJson(res, 200, {
          name: PLUGIN_NAME,
          version: PLUGIN_VERSION,
          endpoints: ['/v1/models', '/v1/chat/completions', '/health'],
          model: cfg.model,
        })
        return
      }
      await handleHealth(res)
      return
    }

    if (path === '/v1' || path === '/v1/') {
      sendJson(res, 404, errorBody('not_found', 'use /v1/models or /v1/chat/completions'))
      return
    }

    if (path.startsWith('/v1/')) {
      if (!isAuthorized(req)) {
        sendJson(res, 401, errorBody('invalid_api_key', 'invalid or missing API key', 'authentication_error'))
        return
      }
      if (req.method === 'GET' && path === '/v1/models') {
        await handleModels(res)
        return
      }
      if (req.method === 'POST' && path === '/v1/chat/completions') {
        await handleChatCompletions(req, res)
        return
      }
      sendJson(res, 404, errorBody('not_found', `unsupported endpoint: ${req.method} ${path}. Supported: GET /v1/models, POST /v1/chat/completions`))
      return
    }

    sendJson(res, 404, errorBody('not_found', `no route for ${req.method} ${path}`))
  }

  const server = http.createServer((req, res) => {
    applyCors(req, res)
    route(req, res).catch((err) => {
      if (err instanceof ProxyError) {
        if (!res.headersSent) sendJson(res, err.status, err.toJSON())
        else if (!res.writableEnded) res.end()
        if (err.status >= 500) log(`${req.method} ${req.url} failed: ${err.code}: ${err.message}`)
        return
      }
      const message = err instanceof Error ? err.stack || err.message : String(err)
      log(`unhandled error on ${req.method} ${req.url}: ${message}`)
      if (!res.headersSent) sendJson(res, 500, errorBody('internal_error', 'internal proxy error', 'server_error'))
      else if (!res.writableEnded) res.end()
    })
  })

  return {
    config: cfg,
    credentials,
    server,
    /** Start listening; resolves to the bound host/port. */
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err)
        server.once('error', onError)
        server.listen(cfg.port, cfg.host, () => {
          server.off('error', onError)
          const addr = server.address()
          if (addr && typeof addr === 'object') actualPort = addr.port
          resolve({ host: cfg.host, port: actualPort })
        })
      })
    },
    /** Stop listening and drop open connections. */
    stop() {
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      })
    },
    get port() {
      return actualPort
    },
    resolveUpstreamModel: (name) => resolveUpstreamModel(cfg, name),
  }
}
