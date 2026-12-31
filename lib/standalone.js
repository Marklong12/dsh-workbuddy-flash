#!/usr/bin/env node
/**
 * Standalone runner (outside DSH) for debugging:
 *   node lib/standalone.js [config.json]
 * Config may also be passed through the WORKBUDDY_PROXY_CONFIG env var (JSON string).
 */

import { readFileSync } from 'node:fs'
import { createProxyServer } from './server.js'

function fail(message) {
  console.error(`[dsh-workbuddy-flash] ${message}`)
  process.exit(1)
}

let rawConfig = {}
const configPath = process.argv[2]
try {
  if (configPath) rawConfig = JSON.parse(readFileSync(configPath, 'utf8'))
  else if (process.env.WORKBUDDY_PROXY_CONFIG) rawConfig = JSON.parse(process.env.WORKBUDDY_PROXY_CONFIG)
} catch (err) {
  fail(`cannot parse config: ${err instanceof Error ? err.message : String(err)}`)
}

const logger = (message) => console.error(`[dsh-workbuddy-flash] ${message}`)
let proxy
try {
  proxy = createProxyServer(rawConfig, logger)
} catch (err) {
  fail(err instanceof Error ? err.message : String(err))
}

proxy
  .start()
  .then(({ host, port }) => {
    const base = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`
    logger(`standalone listening on ${base} (OpenAI-compatible base URL: ${base}/v1)`)
  })
  .catch((err) => fail(`failed to start: ${err instanceof Error ? err.message : String(err)}`))

const shutdown = async () => {
  await proxy.stop().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
