/**
 * DSH (DeepSeek Harness) plugin entry.
 *
 * A DSH plugin is a cordis plugin: this module exports `name` and `apply`.
 * `apply` registers a `ctx.effect`, which starts the local OpenAI-compatible
 * reverse proxy when the plugin mounts and stops it when the plugin unloads.
 */

import { createProxyServer } from './server.js'
import { PLUGIN_NAME, PLUGIN_VERSION } from './config.js'

export const name = PLUGIN_NAME

function logger(message) {
  // eslint-disable-next-line no-console
  console.error(`[${PLUGIN_NAME}] ${message}`)
}

/**
 * @param {object} ctx cordis context
 * @param {object} [rawConfig] plugin config from the profile patch row
 */
export function apply(ctx, rawConfig) {
  const run = () => {
    let proxy
    let stopped = false
    try {
      proxy = createProxyServer(rawConfig || {}, logger)
    } catch (err) {
      logger(`invalid config: ${err instanceof Error ? err.message : String(err)}`)
      return () => {}
    }

    proxy
      .start()
      .then(({ host, port }) => {
        if (stopped) return
        const base = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`
        logger(`v${PLUGIN_VERSION} listening on ${base} (OpenAI-compatible: ${base}/v1, model: ${proxy.config.model})`)
        if (!proxy.config.apiKey && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
          logger('warning: proxy is bound beyond loopback without an apiKey; anyone who can reach it can use your WorkBuddy account')
        }
      })
      .catch((err) => {
        logger(`failed to start on ${proxy.config.host}:${proxy.config.port}: ${err instanceof Error ? err.message : String(err)}`)
      })

    return () => {
      stopped = true
      return proxy.stop().catch(() => {})
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(run)
  } else {
    // Very old cordis compositions had no ctx.effect; fall back to direct start.
    run()
  }
}

export default { name, apply }
