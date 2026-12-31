/** Builds the upstream WorkBuddy chat request from a client request body. */

import { randomUUID } from 'node:crypto'
import { buildUpstreamHeaders } from './credentials.js'
import { ProxyError } from './errors.js'
import { resolveUpstreamModel } from './config.js'

export const CHAT_PATH = '/v2/chat/completions'

/**
 * @param {object} cfg normalized plugin config
 * @param {object} credential resolved credential
 * @param {object} body incoming OpenAI chat-completions body
 * @returns {{url: string, headers: Record<string,string>, payload: object, upstreamModel: string}}
 */
export function buildChatRequest(cfg, credential, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ProxyError(400, 'invalid_request', 'request body must be a JSON object')
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new ProxyError(400, 'invalid_request', '`messages` must be a non-empty array')
  }
  for (const message of body.messages) {
    if (!message || typeof message !== 'object' || typeof message.role !== 'string') {
      throw new ProxyError(400, 'invalid_request', 'every message must be an object with a string `role`')
    }
  }

  const publicModel = String(body.model || cfg.model)
  const upstreamModel = resolveUpstreamModel(cfg, publicModel)
  const { headers, endpoint } = buildUpstreamHeaders(credential, cfg, { conversationId: randomUUID() })

  const payload = { ...body }
  payload.model = upstreamModel
  // Upstream is always streamed; non-stream clients are aggregated locally.
  payload.stream = true
  payload.stream_options = {
    ...(body.stream_options && typeof body.stream_options === 'object' ? body.stream_options : {}),
    include_usage: true,
  }
  // Some upstreams reject the newer `developer` role; copy it as `system`.
  payload.messages = body.messages.map((message) =>
    message.role === 'developer' ? { ...message, role: 'system' } : message,
  )

  return { url: `${endpoint}${CHAT_PATH}`, headers, payload, upstreamModel }
}
