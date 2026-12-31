/** Error type that maps cleanly onto an HTTP response / OpenAI error envelope. */
export class ProxyError extends Error {
  /**
   * @param {number} status HTTP status code.
   * @param {string} code Machine-readable error code.
   * @param {string} message Human-readable message.
   */
  constructor(status, code, message) {
    super(message)
    this.name = 'ProxyError'
    this.status = status
    this.code = code
  }

  toJSON() {
    return {
      error: {
        message: this.message,
        type: this.status === 401 ? 'authentication_error' : this.status >= 500 ? 'server_error' : 'invalid_request_error',
        code: this.code,
      },
    }
  }
}

export function errorBody(code, message, type = 'invalid_request_error') {
  return { error: { message, type, code } }
}
