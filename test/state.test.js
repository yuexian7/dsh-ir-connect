import test from 'node:test'
import assert from 'node:assert/strict'
import { compilePatterns } from '../lib/match.js'
import { createSessionState, observeEvent, observeRequest, observeRequestError, evaluateContinue, markContinued } from '../lib/state.js'

const NOW = 1_000_000
const limits = { maxConsecutive: 3, cooldownMs: 5000, perMinute: 6, requestTtlMs: 600000 }

function facts(overrides = {}) {
  return {
    now: NOW, enabled: true, limits,
    messagePatterns: compilePatterns(['upstream error']).patterns,
    contentPatterns: compilePatterns(['服务不可用']).patterns,
    ir: { healthy: true, upstreamMessage: { enabled: true, statuses: [502] }, upstreamContent: { enabled: true, limit: 100 } },
    agentIdle: true, sessionAlive: true,
    ...overrides,
  }
}

/** One turn that failed with an upstream error and carries a request identity. */
function failed(error = { message: 'upstream error: 服务不可用', code: 'PROVIDER', status: 502 }) {
  const state = createSessionState('s-1', NOW)
  observeEvent(state, { type: 'turn/start', data: { turn: 1 } }, NOW)
  observeEvent(state, { type: 'step/start', data: { turn: 1, step: 1 } }, NOW)
  observeRequest(state, { requestId: 'a'.repeat(32), turn: 1, step: 1, provider: 'magpie', model: 'auto', at: NOW }, limits)
  observeRequestError(state, { turn: 1, step: 1, provider: 'magpie', failure: error, at: NOW })
  observeEvent(state, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error } } }, NOW)
  return state
}

test('an attributable upstream error with a proven request is the only ready case', () => {
  const decision = evaluateContinue(failed(), facts())
  assert.equal(decision.action, 'continue')
  assert.equal(decision.requestId, 'a'.repeat(32))
  assert.equal(decision.turn, 1)
})

test('a human stop is never continued', () => {
  const state = failed()
  observeEvent(state, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }, NOW)
  assert.equal(evaluateContinue(state, facts()).code, 'human-stop')
})

test('a permission block is never continued', () => {
  const state = failed()
  observeEvent(state, { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } }, NOW)
  assert.equal(evaluateContinue(state, facts()).code, 'permission-blocked')
})

test('an authentication failure is treated as a human decision', () => {
  assert.equal(evaluateContinue(failed({ message: 'bad key', code: 'AUTH', status: 401 }), facts()).code, 'permission-blocked')
})

test('an upstream 403 normalized to AUTH is attributable to the upstream status', () => {
  const error = { message: '403: {"error":{"message":"LobsterAI: 账号已停止提供服务 (HTTP 403, 40302)"}}', code: 'AUTH', status: 403 }
  const decision = evaluateContinue(failed(error), facts({ ir: { healthy: true, upstreamMessage: { enabled: true, statuses: [403] }, upstreamContent: { enabled: false } } }))
  assert.equal(decision.action, 'continue')
  assert.equal(decision.source, 'message')
})

test('AUTH without an explicit HTTP response marker remains a permission refusal', () => {
  const error = { message: '403: denied by local policy', code: 'AUTH', status: 403 }
  assert.equal(evaluateContinue(failed(error), facts({ ir: { healthy: true, upstreamMessage: { enabled: true, statuses: [403] }, upstreamContent: { enabled: false } } })).code, 'permission-blocked')
})

test('upstream AUTH is still not retried when IR message guard does not include the status', () => {
  const error = { message: '403: upstream failed (HTTP 403)', code: 'AUTH', status: 403 }
  assert.equal(evaluateContinue(failed(error), facts({ ir: { healthy: true, upstreamMessage: { enabled: true, statuses: [502] }, upstreamContent: { enabled: false } } })).code, 'no-match')
})

test('a turn that ran tools is never continued', () => {
  const state = failed()
  observeEvent(state, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c', name: 'bash', arguments: '{}' } }, NOW)
  assert.equal(evaluateContinue(state, facts()).code, 'tool-turn')
})

test('a tool error is never continued', () => {
  const state = failed()
  observeEvent(state, { type: 'tool/result', data: { turn: 1, step: 1, message: { isError: true } } }, NOW)
  assert.equal(evaluateContinue(state, facts()).code, 'tool-failure')
})

test('an ordinary completed turn is not continued while content detection is off', () => {
  const state = failed()
  observeEvent(state, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, NOW)
  observeEvent(state, { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '服务不可用' }] } } }, NOW)
  const decision = evaluateContinue(state, facts({ ir: { healthy: true, upstreamMessage: { enabled: true, statuses: [502] }, upstreamContent: { enabled: false, limit: 100 } } }))
  assert.equal(decision.code, 'normal-completion')
})

test('a completed turn may only continue on IR content evidence, never an error-message receipt', () => {
  const state = failed()
  observeEvent(state, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, NOW)
  observeEvent(state, { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '上游服务不可用' }] } } }, NOW)
  const decision = evaluateContinue(state, facts())
  assert.equal(decision.action, 'continue')
  assert.equal(decision.source, 'content')
})

test('both IR guards off means nothing is ever continued', () => {
  assert.equal(evaluateContinue(failed(), facts({ ir: { healthy: true, upstreamMessage: { enabled: false }, upstreamContent: { enabled: false } } })).code, 'ir-both-guards-off')
})

test('an unreachable IR is never continued', () => {
  assert.equal(evaluateContinue(failed(), facts({ ir: { healthy: false } })).code, 'ir-unreachable')
})

test('a turn with no request identity cannot be proven', () => {
  const state = failed()
  state.requests = []
  assert.equal(evaluateContinue(state, facts()).code, 'unproven-request')
})

test('the same turn is continued at most once', () => {
  const state = failed()
  markContinued(state, { turn: 1, at: NOW })
  assert.equal(evaluateContinue(state, facts({ now: NOW + 60000 })).code, 'duplicate')
})

test('a cooldown and a loop cap stop runaway continuation', () => {
  const state = failed()
  markContinued(state, { turn: 1, at: NOW - 1000 })
  observeEvent(state, { type: 'turn/start', data: { turn: 2 } }, NOW)
  observeRequest(state, { requestId: 'b'.repeat(32), turn: 2, step: 1, provider: 'magpie', model: 'auto', at: NOW }, limits)
  const error = { message: 'upstream error', code: 'PROVIDER', status: 502 }
  observeRequestError(state, { turn: 2, step: 1, provider: 'magpie', failure: error, at: NOW })
  observeEvent(state, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error } } }, NOW)
  assert.equal(evaluateContinue(state, facts()).code, 'cooldown')
  state.lastContinueAt = NOW - 60000
  state.consecutive = 3
  assert.equal(evaluateContinue(state, facts()).code, 'loop-limit')
})

test('a manual model change or a human message ends automation for that turn', () => {
  const changed = failed()
  observeEvent(changed, { type: 'model/selection', data: { provider: 'magpie', model: 'other' } }, NOW)
  assert.equal(evaluateContinue(changed, facts()).code, 'manual-intervention')
  const typed = failed()
  observeEvent(typed, { type: 'user/message', data: { id: 'm-1', source: { kind: 'user' } } }, NOW)
  assert.equal(evaluateContinue(typed, facts()).code, 'manual-intervention')
})

test('a busy or replaced session is never continued', () => {
  assert.equal(evaluateContinue(failed(), facts({ agentIdle: false })).code, 'not-idle')
  assert.equal(evaluateContinue(failed(), facts({ sessionAlive: false })).code, 'session-gone')
})

test('an unconfigured or disabled plugin does nothing', () => {
  assert.equal(evaluateContinue(failed(), facts({ enabled: false })).code, 'disabled')
  assert.equal(evaluateContinue(createSessionState('s', NOW), facts()).code, 'no-turn-end')
})
