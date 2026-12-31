/**
 * Minimal SSE helpers for OpenAI-style chat completion streams:
 * line buffering, model rewriting, and non-stream aggregation.
 */

/** Accumulates OpenAI streaming chunks into a single chat.completion object. */
export class ChatAccumulator {
  constructor() {
    this.id = ''
    this.created = 0
    this.model = ''
    this.content = ''
    this.reasoning = ''
    this.toolCalls = []
    this.finishReason = null
    this.usage = null
  }

  /** Feed one parsed `data:` JSON object (or a whole non-stream completion). */
  feed(chunk) {
    if (!chunk || typeof chunk !== 'object') return
    if (chunk.id && !this.id) this.id = chunk.id
    if (chunk.created && !this.created) this.created = chunk.created
    if (chunk.model && !this.model) this.model = chunk.model
    if (chunk.usage) this.usage = chunk.usage
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    for (const choice of choices) {
      if (!choice || typeof choice !== 'object') continue
      // Non-stream completion shape: choices[0].message
      if (choice.message && typeof choice.message === 'object') {
        this._mergeMessage(choice.message)
        if (choice.finish_reason) this.finishReason = choice.finish_reason
        continue
      }
      const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {}
      if (typeof delta.content === 'string') this.content += delta.content
      if (typeof delta.reasoning_content === 'string') this.reasoning += delta.reasoning_content
      else if (typeof delta.reasoning === 'string') this.reasoning += delta.reasoning
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) this._mergeToolCall(tc)
      }
      if (choice.finish_reason) this.finishReason = choice.finish_reason
    }
  }

  _mergeMessage(message) {
    if (typeof message.content === 'string') this.content += message.content
    if (typeof message.reasoning_content === 'string') this.reasoning += message.reasoning_content
    else if (typeof message.reasoning === 'string') this.reasoning += message.reasoning
    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) this._mergeToolCall(tc)
    }
  }

  _mergeToolCall(tc) {
    if (!tc || typeof tc !== 'object') return
    const index = Number.isInteger(tc.index) ? tc.index : this.toolCalls.length
    let slot = this.toolCalls[index]
    if (!slot) {
      slot = { id: '', type: 'function', function: { name: '', arguments: '' } }
      this.toolCalls[index] = slot
    }
    if (tc.id) slot.id = tc.id
    if (tc.type) slot.type = tc.type
    const fn = tc.function && typeof tc.function === 'object' ? tc.function : {}
    if (typeof fn.name === 'string' && fn.name) slot.function.name = fn.name
    if (typeof fn.arguments === 'string') slot.function.arguments += fn.arguments
  }

  /** Build a non-stream `chat.completion` object. */
  toCompletion(publicModel) {
    const calls = this.toolCalls.filter(Boolean)
    const message = { role: 'assistant', content: this.content === '' && calls.length > 0 ? null : this.content }
    if (this.reasoning) message.reasoning_content = this.reasoning
    if (calls.length > 0) message.tool_calls = calls
    const usage = this.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    return {
      id: this.id || `chatcmpl-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
      object: 'chat.completion',
      created: this.created || Math.floor(Date.now() / 1000),
      model: publicModel,
      choices: [
        {
          index: 0,
          message,
          finish_reason: this.finishReason || (calls.length > 0 ? 'tool_calls' : 'stop'),
        },
      ],
      usage,
    }
  }

  /** Convert an aggregated state (or non-stream completion) into SSE events for streaming clients. */
  toSseEvents(publicModel) {
    const completion = this.toCompletion(publicModel)
    const base = { id: completion.id, object: 'chat.completion.chunk', created: completion.created, model: publicModel }
    const events = []
    const push = (obj) => events.push(`data: ${JSON.stringify(obj)}\n\n`)
    const message = completion.choices[0].message

    push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
    if (message.reasoning_content) {
      push({ ...base, choices: [{ index: 0, delta: { reasoning_content: message.reasoning_content }, finish_reason: null }] })
    }
    if (typeof message.content === 'string' && message.content) {
      push({ ...base, choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }] })
    }
    if (message.tool_calls) {
      push({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: message.tool_calls.map((tc, index) => ({ index, ...tc })),
            },
            finish_reason: null,
          },
        ],
      })
    }
    push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: completion.choices[0].finish_reason }] })
    if (completion.usage) push({ ...base, choices: [], usage: completion.usage })
    events.push('data: [DONE]\n\n')
    return events
  }
}

/**
 * Rewrite the `model` field of one SSE line. Non-data lines and unparsable
 * payloads pass through untouched. Returns the line (without trailing newline).
 */
export function transformSseLine(line, publicModel) {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line
  if (!clean.startsWith('data:')) return clean
  const payload = clean.slice(5).trim()
  if (!payload || payload === '[DONE]') return clean
  let obj
  try {
    obj = JSON.parse(payload)
  } catch {
    return clean
  }
  if (obj && typeof obj === 'object' && obj.model !== undefined) obj.model = publicModel
  return `data: ${JSON.stringify(obj)}`
}

/**
 * Incremental parser: push decoded text chunks, receive complete `data:` JSON
 * objects. Handles events split across network chunks.
 */
export class SseParser {
  constructor() {
    this.buffer = ''
    this.done = false
  }

  /** @param {string} text decoded chunk */
  push(text) {
    this.buffer += text
    const out = []
    let idx
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + 1)
      this._feedLine(line, out)
    }
    return out
  }

  flush() {
    const out = []
    if (this.buffer) {
      this._feedLine(this.buffer, out)
      this.buffer = ''
    }
    return out
  }

  _feedLine(line, out) {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    if (!clean.startsWith('data:')) return
    const payload = clean.slice(5).trim()
    if (!payload) return
    if (payload === '[DONE]') {
      this.done = true
      return
    }
    try {
      out.push(JSON.parse(payload))
    } catch {
      /* ignore malformed keepalive/comment payloads */
    }
  }
}
