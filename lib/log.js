/**
 * Diagnostics for this plugin.
 *
 * The contract this file enforces: a log line carries identities, codes, and
 * timings, never prompt text, never a token, never a response body. Every
 * caller passes a flat record of whitelisted keys, and anything else is
 * dropped rather than trusted to be safe.
 *
 * @module dsh-ir-connect/log
 */

/** Keys a diagnostic line may carry. */
const ALLOWED = new Set([
  'code', 'requestId', 'sessionId', 'turn', 'step', 'provider', 'model',
  'status', 'ms', 'attempt', 'patterns', 'lamp', 'version', 'url',
])

/** Maximum characters kept per field, so one long identity cannot flood a log. */
const MAX_CHARS = 200

/**
 * @param {object} ctx cordis context (uses ctx.logger when present)
 * @param {string} prefix
 * @returns {{ info: Function, warn: Function, debug: Function, error: Function, event: Function }}
 */
export function createLogger(ctx, prefix = 'ir-connect') {
  const sink = (level) => (typeof ctx?.logger?.[level] === 'function'
    ? ctx.logger[level].bind(ctx.logger)
    : (message) => { if (level === 'error' || level === 'warn') console[level === 'error' ? 'error' : 'warn'](message) })
  const emit = (level) => (message, fields) => {
    const safe = {}
    if (fields !== null && typeof fields === 'object') {
      for (const [key, value] of Object.entries(fields)) {
        if (!ALLOWED.has(key)) continue
        if (value === undefined || value === null) continue
        if (typeof value === 'string') safe[key] = value.length > MAX_CHARS ? `${value.slice(0, MAX_CHARS)}…` : value
        else if (typeof value === 'number' || typeof value === 'boolean') safe[key] = value
      }
    }
    const tail = Object.keys(safe).length === 0 ? '' : ` ${JSON.stringify(safe)}`
    try { sink(level)(`${prefix}: ${message}${tail}`) } catch { /* a logger must never break a request */ }
  }
  return {
    info: emit('info'),
    warn: emit('warn'),
    debug: emit('debug'),
    error: emit('error'),
    /** One structured status event, always at debug level. */
    event: emit('debug'),
  }
}

/** A logger that discards everything; the default in tests and in dry runs. */
export const silentLogger = { info() {}, warn() {}, debug() {}, error() {}, event() {} }
