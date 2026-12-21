/**
 * Wire contract between this DSH plugin and the local IR companion service.
 *
 * Nothing here performs I/O: the constants are the whole agreement, so the IR
 * side and the offline suite can import them without a running Harness.
 *
 * Two directions exist, and they are not interchangeable:
 *
 *   1. DSH → IR, per inference request, synchronously, through headers the
 *      native `llm-pi-ai/request-headers` waterfall can still add. This is the
 *      only place a request identity can be attached: the request body is
 *      deep-frozen and read-only, so no metadata field can be written here.
 *      IR's loopback reverse proxy reads these headers, registers the request
 *      with its own middleware, and strips them before the upstream call.
 *   2. IR → DSH, after the turn settled, through the bridge HTTP API. The
 *      receipt and the defer acknowledgement are the only evidence that may
 *      authorize an automatic "继续".
 *
 * @module dsh-ir-connect/protocol
 */
import { randomBytes } from 'node:crypto'

/** Protocol revision both halves send and check. */
export const PROTOCOL_VERSION = 1

/** Header names. IR's proxy MUST strip every one of them before Magpie. */
export const HEADERS = Object.freeze({
  /** Per-request capability: 128 random bits, hex. Unique per inference call. */
  requestId: 'x-ir-bridge-request-id',
  /** DSH session identity the request belongs to. */
  sessionId: 'x-ir-bridge-session-id',
  /** "<turn>:<step>" of the request, digits only. */
  turn: 'x-ir-bridge-turn',
  /** Bearer capability copied from the IR info file; never forwarded upstream. */
  token: 'x-ir-bridge-token',
  /** Only the first request caused by an acknowledged synthetic continuation. */
  resumeId: 'x-ir-bridge-resume-id',
})

/** Request identity format: 32 lowercase hex characters (128 bits). */
export const REQUEST_ID_RE = /^[0-9a-f]{32}$/

/** Session identity accepted on the wire: bounded, no control characters. */
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

/** Turn/step pair accepted on the wire. */
const TURN_RE = /^\d{1,9}:\d{1,9}$/

/** Mint one request identity. 128 bits: collisions are not a practical concern. */
export function newRequestId() {
  return randomBytes(16).toString('hex')
}

/**
 * Normalize a base URL for exact comparison.
 * The header hook must never attach a capability to a request that is not
 * actually going to the bridge, so equality is strict: same scheme, host,
 * explicit port, and path, with only the trailing slash and case of the
 * scheme/host normalized away.
 * @param {unknown} value
 * @returns {string | undefined} the normalized URL, or undefined when unusable
 */
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  let url
  try { url = new URL(value.trim()) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (url.search !== '' || url.hash !== '') return undefined
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.protocol}//${url.host.toLowerCase()}${path}`
}

/** Whether a normalized URL points at the local machine only. */
export function isLoopbackUrl(normalized) {
  if (typeof normalized !== 'string') return false
  let host
  try { host = new URL(normalized).hostname } catch { return false }
  const bare = host.startsWith('[') ? host.slice(1, -1) : host
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1'
}

/** Whether a token looks like the 32-byte capability IR publishes. */
export function isBridgeToken(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

/**
 * Build the header set for one request, or nothing at all.
 * Returning an empty object is the normal case: every provider that is not the
 * bridge must see exactly the headers it would have seen without this plugin.
 * @param {{ requestId?: unknown, sessionId?: unknown, turn?: unknown, step?: unknown, token?: unknown }} input
 * @returns {Record<string, string>} headers to add; empty when the input is incomplete
 */
export function bridgeHeaders(input) {
  const requestId = input?.requestId
  const sessionId = input?.sessionId
  const token = input?.token
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) return {}
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return {}
  if (!isBridgeToken(token)) return {}
  const headers = {
    [HEADERS.requestId]: requestId,
    [HEADERS.sessionId]: sessionId,
    [HEADERS.token]: token,
  }
  return headers
}

/**
 * Validate an incoming request's bridge headers.
 * IR's proxy calls this; a request that fails it is a plain request and MUST be
 * forwarded untouched, never treated as a registered continuation candidate.
 * @param {Record<string, unknown>} headers lower-cased header map
 * @returns {{ ok: true, requestId: string, sessionId: string, turn?: number, step?: number, token: string } | { ok: false, code: string }}
 */
export function readBridgeHeaders(headers) {
  const get = (name) => {
    const value = headers?.[name]
    return Array.isArray(value) ? value[0] : value
  }
  const requestId = get(HEADERS.requestId)
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) return { ok: false, code: 'bad-request-id' }
  const sessionId = get(HEADERS.sessionId)
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return { ok: false, code: 'bad-session-id' }
  const token = get(HEADERS.token)
  if (!isBridgeToken(token)) return { ok: false, code: 'missing-token' }
  const turnHeader = get(HEADERS.turn)
  const result = { ok: true, requestId, sessionId, token }
  if (typeof turnHeader === 'string' && TURN_RE.test(turnHeader)) {
    const [turn, step] = turnHeader.split(':').map(Number)
    return { ...result, turn, step }
  }
  return result
}
