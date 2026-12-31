/**
 * Per-session continuation state and the decision that guards it.
 *
 * This module is deliberately pure: no timers, no HTTP, no Harness objects.
 * It receives observations (session events, request identities, agent status)
 * and answers one question — may this session be continued automatically, and
 * on the strength of which request identity. Every refusal carries a stable
 * code so the UI and the tests can name the reason without reading a prompt.
 *
 * The order of the checks is the safety contract, not an implementation
 * detail: identity, then human/permission/tool exclusions, then proof of the
 * exact request, then loop and rate limits.
 *
 * @module dsh-ir-connect/state
 */
import { matchesAny } from './match.js'

/** Defaults; every one is overridable from the plugin configuration. */
export const DEFAULT_LIMITS = Object.freeze({
  /** Automatic continuations allowed in a row before the session is left alone. */
  maxConsecutive: 3,
  /** Minimum gap between two automatic continuations of one session. */
  cooldownMs: 5000,
  /** Automatic continuations allowed per session per rolling minute. */
  perMinute: 6,
  /** How long a request identity stays usable for a receipt lookup. */
  requestTtlMs: 600000,
  /** Request identities remembered per session. */
  maxRequestsPerSession: 64,
  /** Sessions remembered at once; the oldest idle ones are dropped. */
  maxSessions: 200,
  /** Assistant text kept for pattern matching, in characters. */
  maxAssistantChars: 4000,
})

/** Error codes that mean a human decision is required, never a retry. */
const PERMISSION_CODES = /^(APPROVAL|PERMISSION|DENIED|AUTH|CREDENTIAL|INVALID_CREDENTIAL)|APPROVAL|PERMISSION_DENIED/i

/** The host normalizes an upstream HTTP 403 into AUTH. Only the explicit
 * upstream response marker distinguishes it from a local permission refusal. */
function isUpstreamHttpFailure(error) {
  const status = error?.status
  if (!Number.isInteger(status) || status < 400 || status > 599) return false
  const message = typeof error?.message === 'string' ? error.message : ''
  return new RegExp('\\bHTTP\\s+' + status + '\\b', 'i').test(message)
}

/** Error codes that mean a tool, not the model transport, failed. */
const TOOL_CODES = /^TOOL_/

/**
 * Create the empty state for one session.
 * @param {string} sessionId
 * @param {number} now
 * @returns {object}
 */
export function createSessionState(sessionId, now) {
  return {
    sessionId,
    createdAt: now,
    updatedAt: now,
    alive: true,
    status: 'idle',
    openTurn: null,
    lastTurn: 0,
    step: { turn: 0, step: 0 },
    selection: null,
    requests: [],
    lastTurnEnd: null,
    lastError: null,
    toolErrorTurns: new Set(),
    assistantText: '',
    assistantTurn: 0,
    humanAt: 0,
    revision: 0,
    ownNext: false,
    activeAttempt: null,
    toolTurns: new Set(),
    ownMessageIds: new Set(),
    continuedTurns: new Set(),
    consecutive: 0,
    lastContinueAt: 0,
    continues: [],
    inFlight: false,
    lastDecision: null,
  }
}

/** Keep a string field bounded. */
function bound(text, max) {
  return typeof text === 'string' && text.length > max ? text.slice(0, max) : text
}

/**
 * Record one durable session event.
 * @param {object} state
 * @param {{type: string, data: any}} event
 * @param {number} now
 */
export function observeEvent(state, event, now) {
  if (state === null || typeof state !== 'object' || event === null || typeof event !== 'object') return state
  state.updatedAt = now
  state.revision += 1
  const data = event.data ?? {}
  switch (event.type) {
    case 'turn/start':
      if (Number.isInteger(data.turn)) {
        state.openTurn = data.turn
        state.lastTurn = Math.max(state.lastTurn, data.turn)
      }
      break
    case 'step/start':
      if (Number.isInteger(data.turn) && Number.isInteger(data.step)) state.step = { turn: data.turn, step: data.step }
      break
    case 'turn/end':
      if (Number.isInteger(data.turn)) {
        state.openTurn = null
        state.lastTurn = Math.max(state.lastTurn, data.turn)
        state.lastTurnEnd = { turn: data.turn, reason: data.reason ?? { kind: 'unknown' }, at: now }
      }
      break
    case 'model/selection':
      if (typeof data.provider === 'string' && typeof data.model === 'string') {
        state.selection = { provider: data.provider, model: data.model }
      }
      break
    case 'request/header': {
      const config = data.header?.config
      if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
        state.selection = { provider: config.provider, model: config.model }
      }
      break
    }
    case 'tool/call':
      if (Number.isInteger(data.turn)) state.toolTurns.add(data.turn)
      break
    case 'tool/result':
      if (data.message?.isError === true && Number.isInteger(data.turn)) state.toolErrorTurns.add(data.turn)
      break
    case 'assistant/message': {
      const blocks = data.message?.content
      if (Array.isArray(blocks)) {
        const text = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
        state.assistantText = bound(text, DEFAULT_LIMITS.maxAssistantChars)
        state.assistantTurn = Number.isInteger(data.turn) ? data.turn : state.assistantTurn
      }
      break
    }
    case 'user/message': {
      const id = data.id
      const ours = typeof id === 'string' && state.ownMessageIds.has(id)
      if (!ours && data.source?.kind === 'user') state.humanAt = now
      break
    }
    default:
      break
  }
  return state
}

/**
 * Record one request identity issued for this session.
 * @param {object} state
 * @param {{requestId: string, turn?: number, step?: number, provider?: string, model?: string, baseURL?: string, at: number}} input
 * @param {object} limits
 */
export function observeRequest(state, input, limits = DEFAULT_LIMITS) {
  if (state === null || typeof state !== 'object') return state
  if (typeof input?.requestId !== 'string') return state
  state.requests.push({
    requestId: input.requestId,
    turn: Number.isInteger(input.turn) ? input.turn : null,
    step: Number.isInteger(input.step) ? input.step : null,
    provider: typeof input.provider === 'string' ? input.provider : undefined,
    model: typeof input.model === 'string' ? input.model : undefined,
    baseURL: typeof input.baseURL === 'string' ? input.baseURL : undefined,
    at: input.at,
    terminal: null,
  })
  const cap = limits.maxRequestsPerSession ?? DEFAULT_LIMITS.maxRequestsPerSession
  if (state.requests.length > cap) state.requests.splice(0, state.requests.length - cap)
  return state
}

/**
 * Record the normalized failure of one request attempt.
 * @param {object} state
 * @param {{turn?: number, step?: number, provider?: string, failure?: {message?: string, code?: string, status?: number}, at: number}} input
 */
export function observeRequestError(state, input) {
  if (state === null || typeof state !== 'object') return state
  const failure = input?.failure ?? {}
  state.lastError = {
    turn: Number.isInteger(input?.turn) ? input.turn : null,
    step: Number.isInteger(input?.step) ? input.step : null,
    provider: typeof input?.provider === 'string' ? input.provider : undefined,
    message: typeof failure.message === 'string' ? bound(failure.message, DEFAULT_LIMITS.maxAssistantChars) : '',
    code: typeof failure.code === 'string' ? failure.code : 'UNKNOWN',
    status: Number.isInteger(failure.status) ? failure.status : undefined,
    at: input?.at,
  }
  // Bind the attempt to the request identity of the same turn/step, which is
  // the only request a receipt may later confirm.
  const match = [...state.requests].reverse().find((request) =>
    request.terminal === null
    && (state.lastError.turn === null || request.turn === null || request.turn === state.lastError.turn)
    && (state.lastError.step === null || request.step === null || request.step === state.lastError.step))
  if (match !== undefined) match.terminal = { kind: 'error', code: state.lastError.code, at: input?.at }
  return state
}

/** Drop request identities older than the TTL. */
export function pruneRequests(state, now, limits = DEFAULT_LIMITS) {
  const ttl = limits.requestTtlMs ?? DEFAULT_LIMITS.requestTtlMs
  state.requests = state.requests.filter((request) => now - request.at <= ttl)
  return state
}

/** The most recent request identity recorded for one turn. */
export function requestOfTurn(state, turn) {
  if (!Number.isInteger(turn)) return undefined
  for (let index = state.requests.length - 1; index >= 0; index -= 1) {
    const request = state.requests[index]
    if (request.turn === turn) return request
  }
  return undefined
}

/**
 * Decide whether one session may be continued now.
 *
 * @param {object} state session state, already updated by {@link observeEvent}
 * @param {{
 *   now: number,
 *   enabled: boolean,
 *   limits?: object,
 *   patterns: Array<{source: string, test: Function}>,
 *   ir: { healthy: boolean, autoContinue: boolean, deferOnFailure: boolean },
 *   agentIdle: boolean,
 *   sessionAlive: boolean,
 * }} facts
 * @returns {{ action: 'continue'|'skip', code: string, turn?: number, requestId?: string, provider?: string, model?: string }}
 */
export function evaluateContinue(state, facts) {
  const limits = { ...DEFAULT_LIMITS, ...(facts?.limits ?? {}) }
  const skip = (code, extra = {}) => ({ action: 'skip', code, ...extra })
  if (state === null || typeof state !== 'object') return skip('no-session')
  if (facts?.enabled !== true) return skip('disabled')
  if (facts?.sessionAlive !== true || state.alive !== true) return skip('session-gone')
  if (facts?.ir?.healthy !== true) return skip('ir-unreachable')
  if (facts.ir.upstreamMessage?.enabled !== true && facts.ir.upstreamContent?.enabled !== true) return skip('ir-both-guards-off')
  if (facts?.agentIdle !== true || state.status !== 'idle') return skip('not-idle')
  if (state.inFlight) return skip('in-flight')
  const end = state.lastTurnEnd
  if (end === null) return skip('no-turn-end')
  if (state.continuedTurns.has(end.turn)) return skip('duplicate', { turn: end.turn })
  const reason = end.reason ?? { kind: 'unknown' }
  switch (reason.kind) {
    case 'completed':
      if (facts.ir.upstreamContent?.enabled !== true) return skip('normal-completion', { turn: end.turn })
      break
    case 'max-tokens':
      return skip('normal-completion', { turn: end.turn })
    case 'blocked':
      return skip('permission-blocked', { turn: end.turn })
    case 'interrupted':
    case 'forked':
      return skip('not-live', { turn: end.turn })
    case 'aborted': {
      const cause = reason.reason?.kind ?? 'unknown'
      // Only an explicit machine-side hook abort is a candidate. A human stop,
      // a parent stop, or disposal is a decision to stay stopped.
      if (cause !== 'hook') return skip('human-stop', { turn: end.turn })
      break
    }
    case 'error':
      break
    default:
      return skip('unknown-reason', { turn: end.turn })
  }
  const error = state.lastError
  if (error !== null && error.turn !== null && error.turn !== end.turn) return skip('stale-error', { turn: end.turn })
  const code = error?.code ?? ''
  if (code !== '' && PERMISSION_CODES.test(code) && !isUpstreamHttpFailure(error ?? reason.error)) return skip('permission-blocked', { turn: end.turn })
  if (code !== '' && TOOL_CODES.test(code)) return skip('tool-failure', { turn: end.turn })
  if (state.toolTurns.has(end.turn)) return skip('tool-turn', { turn: end.turn })
  if (state.toolErrorTurns.has(end.turn)) return skip('tool-failure', { turn: end.turn })
  if (state.humanAt >= (error?.at ?? end.at) && state.humanAt > 0) return skip('manual-intervention', { turn: end.turn })
  const messageHit = reason.kind === 'error' && facts.ir.upstreamMessage?.enabled === true && (facts.ir.upstreamMessage.statuses?.includes(reason.error?.status ?? error?.status) || matchesAny(facts.messagePatterns ?? [], [reason.error?.message, error?.message]).matched)
  const contentHit = facts.ir.upstreamContent?.enabled === true && state.assistantTurn === end.turn && matchesAny(facts.contentPatterns ?? [], [state.assistantText]).matched
  if (!messageHit && !contentHit) return skip('no-match', { turn: end.turn })
  const request = requestOfTurn(state, end.turn)
  // A turn with no request identity of its own cannot be confirmed by IR, and
  // an unconfirmed continuation is exactly what this plugin must not do.
  if (request === undefined) return skip('unproven-request', { turn: end.turn })
  if (state.selection !== null && request.model !== undefined
    && (state.selection.provider !== request.provider || state.selection.model !== request.model)) {
    return skip('manual-intervention', { turn: end.turn })
  }
  if (state.consecutive >= limits.maxConsecutive) return skip('loop-limit', { turn: end.turn })
  if (state.lastContinueAt > 0 && facts.now - state.lastContinueAt < limits.cooldownMs) return skip('cooldown', { turn: end.turn })
  const recent = state.continues.filter((at) => facts.now - at < 60000)
  if (recent.length >= limits.perMinute) return skip('rate-limit', { turn: end.turn })
  return {
    action: 'continue',
    code: 'ready',
    turn: end.turn,
    requestId: request.requestId,
    provider: request.provider,
    model: request.model,
    source: reason.kind === 'completed' ? 'content' : messageHit ? 'message' : 'content',
  }
}

/**
 * Record that a continuation was actually sent.
 * @param {object} state
 * @param {{turn: number, messageId?: string, at: number}} input
 */
export function markContinued(state, input) {
  state.continuedTurns.add(input.turn)
  state.consecutive += 1
  state.lastContinueAt = input.at
  state.continues = [...state.continues.filter((at) => input.at - at < 60000), input.at]
  if (typeof input.messageId === 'string') state.ownMessageIds.add(input.messageId)
  return state
}

/**
 * Record the outcome of a decision for diagnostics and the UI.
 * @param {object} state
 * @param {{code: string, action: string, at: number, requestId?: string}} decision
 */
export function markDecision(state, decision) {
  state.lastDecision = { ...decision }
  return state
}

/** Render one state as the small, prompt-free record the status route returns. */
export function describeState(state) {
  return {
    sessionId: state.sessionId,
    alive: state.alive,
    status: state.status,
    turn: state.openTurn ?? state.lastTurn,
    lastTurnEnd: state.lastTurnEnd === null ? null : { turn: state.lastTurnEnd.turn, kind: state.lastTurnEnd.reason?.kind ?? 'unknown' },
    consecutive: state.consecutive,
    continued: state.continuedTurns.size,
    inFlight: state.inFlight,
    lastDecision: state.lastDecision,
  }
}
