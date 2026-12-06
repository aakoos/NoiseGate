/**
 * Every error NoiseGate raises on purpose carries a stable `code`.
 * The CLI and the web UI translate the code; `message` is an English fallback.
 */
export class NoiseGateError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'NoiseGateError';
    this.code = code;
    this.details = details;
  }
}

/** HTTP status a given error code maps to when it reaches the web API. */
export function httpStatusFor(code) {
  switch (code) {
    case 'URL_INVALID':
    case 'LOCK_INVALID_JSON':
    case 'LOCK_UNSUPPORTED_FORMAT':
    case 'LOCK_PARSE':
      return 400;
    case 'AUTH_REQUIRED':
      return 401;
    case 'REPO_NOT_FOUND':
    case 'LOCK_NOT_FOUND':
    case 'LOCK_UNSUPPORTED':
      return 404;
    case 'REPO_TOO_LARGE':
      return 413;
    case 'RATE_LIMITED':
    case 'GITHUB_RATE_LIMITED':
    case 'BUSY':
      return 429;
    case 'OSV_UNAVAILABLE':
    case 'GITHUB_UNAVAILABLE':
      return 502;
    case 'TIMEOUT':
      return 504;
    default:
      return 500;
  }
}
