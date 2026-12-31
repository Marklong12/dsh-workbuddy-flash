import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createProxyServer } from '../lib/server.js'

/** Mock WorkBuddy upstream: /v2/chat/completions + token refresh. */
function createMockUpstream() {
  const state = {
    requests: [],
    refreshes: [],
    /** token -> behavior */
    mode: 'ok',
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body = {}
      try {
        body = JSON.parse(raw || '{}')
      } catch {
        /* ignore */
      }
      if (req.url === '/v2/plugin/auth/token/refresh') {
        state.refreshes.push({ headers: req.headers, body })
        const ok = req.headers['x-refresh-token'] === 'refresh-1'
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            ok
              ? { code: 0, data: { accessToken: 'fresh-token', refreshToken: 'refresh-2', expiresAt: Date.now() + 3600_000 } }
              : { code: 401, msg: 'invalid refresh token' },
          ),
        )
        return
      }
      if (req.url !== '/v2/chat/completions') {
        res.writeHead(404)
        res.end('not found')
        return
      }
      state.requests.push({ headers: req.headers, body })

      if (state.mode === 'rate_limit') {
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'too many requests', type: 'rate_limit_error', code: 'rate_limited' } }))
        return
      }
      if (req.headers.authorization !== 'Bearer token-1' && req.headers.authorization !== 'Bearer fresh-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 401, msg: 'token expired' }))
        return
      }

      const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')
      const prompt = typeof lastUser?.content === 'string' ? lastUser.content : ''

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      const base = {
        id: 'chatcmpl-upstream-1',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: body.model,
      }
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)

      if (prompt.includes('tool')) {
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: null }] })
        send({
          ...base,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] },
              finish_reason: null,
            },
          ],
        })
        send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }, finish_reason: null }] })
        send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Beijing"}' } }] }, finish_reason: null }] })
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
        send({ ...base, choices: [], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: { reasoning_content: 'think' }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: { reasoning_content: 'ing' }, finish_reason: null }] })
      // Intentionally split one SSE line across two writes and use CRLF for another.
      const line = `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] })}\n\n`
      res.write(line.slice(0, 17))
      res.write(line.slice(17))
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] })}\r\n\r\n`)
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      send({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })

  return { server, state }
}

function writeCredential(dir, overrides = {}) {
  const now = Date.now()
  const data = {
    account: { uid: 'u-123', nickname: 'tester', type: 'personal' },
    auth: {
      accessToken: 'token-1',
      refreshToken: 'refresh-1',
      domain: 'www.workbuddy.cn',
      expiresAt: now + 3600_000,
      ...overrides,
    },
  }
  const file = join(dir, 'account.info')
  writeFileSync(file, JSON.stringify(data))
  return file
}

async function withHarness(fn, { credential = {}, config = {}, mode = 'ok' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-flash-test-'))
  const credentialFile = writeCredential(dir, credential)
  const mock = createMockUpstream()
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
  const upstreamPort = mock.server.address().port
  mock.state.mode = mode

  const proxy = createProxyServer(
    {
      host: '127.0.0.1',
      port: 0,
      apiKey: '',
      credentialFile,
      upstreamEndpoint: `http://127.0.0.1:${upstreamPort}`,
      requestTimeoutMs: 15_000,
      ...config,
    },
    () => {},
  )
  const { port } = await proxy.start()
  const base = `http://127.0.0.1:${port}`
  try {
    await fn({ base, proxy, mock, upstreamPort, dir, credentialFile })
  } finally {
    await proxy.stop()
    await new Promise((resolve) => mock.server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
}

function parseSse(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
}

test('GET /v1/models lists the flash model and aliases', async () => {
  await withHarness(async ({ base }) => {
    const res = await fetch(`${base}/v1/models`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, 'list')
    const ids = body.data.map((m) => m.id)
    assert.ok(ids.includes('deepseek-v4.1-flash'))
    assert.ok(ids.includes('deepseek-flash'))
    assert.ok(body.data.every((m) => m.owned_by === 'workbuddy'))
  })
})

test('downstream API key is enforced when configured', async () => {
  await withHarness(
    async ({ base }) => {
      const noKey = await fetch(`${base}/v1/models`)
      assert.equal(noKey.status, 401)
      const wrong = await fetch(`${base}/v1/models`, { headers: { Authorization: 'Bearer nope' } })
      assert.equal(wrong.status, 401)
      const ok = await fetch(`${base}/v1/models`, { headers: { Authorization: 'Bearer local-secret' } })
      assert.equal(ok.status, 200)
      const xApiKey = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': 'local-secret' } })
      assert.equal(xApiKey.status, 200)
    },
    { config: { apiKey: 'local-secret' } },
  )
})

test('streaming chat completion forwards to WorkBuddy with client identity headers', async () => {
  await withHarness(async ({ base, mock }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-flash',
        stream: true,
        messages: [
          { role: 'developer', content: 'you are helpful' },
          { role: 'user', content: 'hi' },
        ],
      }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const text = await res.text()

    const events = parseSse(text)
    assert.equal(events.at(-1), '[DONE]')
    const chunks = events.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e))
    assert.ok(chunks.every((c) => c.model === 'deepseek-flash'), 'model rewritten to requested alias')
    const content = chunks.map((c) => c.choices?.[0]?.delta?.content || '').join('')
    assert.equal(content, 'Hello world')
    const reasoning = chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content || '').join('')
    assert.equal(reasoning, 'thinking')
    const usage = chunks.find((c) => c.usage)
    assert.equal(usage.usage.total_tokens, 14)

    assert.equal(mock.state.requests.length, 1)
    const upstream = mock.state.requests[0]
    assert.equal(upstream.headers.authorization, 'Bearer token-1')
    assert.equal(upstream.headers['x-domain'], 'www.workbuddy.cn')
    assert.equal(upstream.headers['x-user-id'], 'u-123')
    assert.equal(upstream.headers['x-ide-type'], 'WorkBuddy')
    assert.equal(upstream.headers['x-product'], 'SaaS')
    assert.match(upstream.headers['user-agent'], /^WorkBuddy\/5\.13\.1 /)
    assert.ok(upstream.headers['x-conversation-id'])
    assert.equal(upstream.body.model, 'deepseek-v4.1-flash')
    assert.equal(upstream.body.stream, true)
    assert.equal(upstream.body.stream_options.include_usage, true)
    assert.equal(upstream.body.messages[0].role, 'system')
    assert.equal(upstream.body.messages[1].content, 'hi')
  })
})

test('non-stream request aggregates SSE into a chat.completion object', async () => {
  await withHarness(async ({ base, mock }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, 'chat.completion')
    assert.equal(body.model, 'deepseek-v4.1-flash')
    assert.equal(body.choices[0].message.role, 'assistant')
    assert.equal(body.choices[0].message.content, 'Hello world')
    assert.equal(body.choices[0].message.reasoning_content, 'thinking')
    assert.equal(body.choices[0].finish_reason, 'stop')
    assert.equal(body.usage.total_tokens, 14)
    assert.equal(mock.state.requests[0].body.stream, true, 'upstream is always streamed')
  })
})

test('non-stream tool calls are reassembled from deltas', async () => {
  await withHarness(async ({ base }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'use the tool' }] }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    const message = body.choices[0].message
    assert.equal(message.content, null)
    assert.equal(message.tool_calls.length, 1)
    assert.equal(message.tool_calls[0].id, 'call_1')
    assert.equal(message.tool_calls[0].function.name, 'get_weather')
    assert.equal(message.tool_calls[0].function.arguments, '{"city":"Beijing"}')
    assert.equal(body.choices[0].finish_reason, 'tool_calls')
  })
})

test('default model is used when the client omits it', async () => {
  await withHarness(async ({ base, mock }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(mock.state.requests[0].body.model, 'deepseek-v4.1-flash')
  })
})

test('expired token is refreshed in memory and the new token is reused', async () => {
  await withHarness(
    async ({ base, mock }) => {
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
        })
        assert.equal(res.status, 200)
      }
      assert.equal(mock.state.refreshes.length, 1, 'refresh only once while the new token is valid')
      const refresh = mock.state.refreshes[0]
      assert.equal(refresh.headers['x-refresh-token'], 'refresh-1')
      assert.equal(refresh.headers['x-auth-refresh-source'], 'plugin')
      assert.equal(refresh.headers.authorization, 'Bearer token-1')
      assert.equal(refresh.headers['x-domain'], 'www.workbuddy.cn')
      assert.equal(refresh.headers['x-request-id'].length, 32)
      assert.equal(refresh.body && typeof refresh.body, 'object')
      const tokens = mock.state.requests.map((r) => r.headers.authorization)
      assert.deepEqual(tokens, ['Bearer fresh-token', 'Bearer fresh-token'])
    },
    { credential: { expiresAt: Date.now() - 1000 } },
  )
})

test('upstream error status and OpenAI error body pass through', async () => {
  await withHarness(
    async ({ base }) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(res.status, 429)
      const body = await res.json()
      assert.equal(body.error.code, 'rate_limited')
    },
    { mode: 'rate_limit' },
  )
})

test('non-OpenAI upstream errors are wrapped in an OpenAI error envelope', async () => {
  await withHarness(
    async ({ base }) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(res.status, 401)
      const body = await res.json()
      assert.equal(body.error.type, 'upstream_error')
      assert.match(body.error.message, /HTTP 401/)
    },
    { credential: { accessToken: 'revoked-token' } },
  )
})

test('missing credential returns an actionable 503', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-flash-empty-'))
  const proxy = createProxyServer(
    { host: '127.0.0.1', port: 0, credentialFile: join(dir, 'none.info'), upstreamEndpoint: 'http://127.0.0.1:1' },
    () => {},
  )
  const { port } = await proxy.start()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 503)
    const body = await res.json()
    assert.equal(body.error.code, 'workbuddy_credential_missing')
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.credential.available, false)
  } finally {
    await proxy.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('invalid bodies are rejected before hitting upstream', async () => {
  await withHarness(async ({ base, mock }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [] }),
    })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error.code, 'invalid_request')
    assert.equal(mock.state.requests.length, 0)

    const badJson = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{nope' })
    assert.equal(badJson.status, 400)
  })
})

test('unauthenticated upstream that returns JSON is converted to SSE for stream clients', async () => {
  const upstream = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'cmpl-json',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'plain json' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        }),
      )
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'wb-flash-json-'))
  const file = writeCredential(dir)
  const proxy = createProxyServer(
    { host: '127.0.0.1', port: 0, credentialFile: file, upstreamEndpoint: `http://127.0.0.1:${upstream.address().port}` },
    () => {},
  )
  const { port } = await proxy.start()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    const events = parseSse(await res.text())
    assert.equal(events.at(-1), '[DONE]')
    const text = events
      .filter((e) => e !== '[DONE]')
      .map((e) => JSON.parse(e))
      .map((c) => c.choices?.[0]?.delta?.content || '')
      .join('')
    assert.equal(text, 'plain json')
  } finally {
    await proxy.stop()
    await new Promise((resolve) => upstream.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
