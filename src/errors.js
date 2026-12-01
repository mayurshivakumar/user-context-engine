export const payloadErrors = {
  413: ['PAYLOAD_TOO_LARGE', 'The request payload is too large'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'The request media type is not supported'],
}

export class EngineError extends Error {
  constructor(statusCode, code, message, details) {
    super(message)
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}

export class UpstreamError extends Error {
  constructor(statusCode, { body, text, retryAfter }) {
    super('OpenAI returned an HTTP error')
    this.statusCode = statusCode
    this.body = body
    this.text = text
    this.retryAfter = retryAfter
  }
}

export function unusableOutput(message) {
  return new EngineError(502, 'UNUSABLE_MODEL_OUTPUT', message)
}
