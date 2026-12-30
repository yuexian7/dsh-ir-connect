import { randomUUID } from 'node:crypto'
import { ContinueEngine } from '../../lib/engine.js'

/** A deliberately small stand-in for the native host: only the surfaces the engine uses. */
export function harness(overrides = {}) {
  const handlers = new Map()
  const agents = new Map()
  const marked = new WeakSet()
  const ctx = {
    on(name, fn) { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); return () => {} },
    agents: { get: (id) => agents.get(id) },
    effect(fn) { const off = fn(); return () => typeof off === 'function' && off() },
  }
  const emit = (name, ...args) => { for (const fn of handlers.get(name) ?? []) fn(...args) }
  const sdk = {
    isAgentLoopRequest: (value) => marked.has(value),
    mark: (value) => { marked.add(value); return value },
    createUserMessage: ({ content, source }) => ({ id: randomUUID(), role: 'user', content, source }),
  }
  const sent = []
  const agent = (id) => {
    const existing = agents.get(id)
    if (existing) return existing
    const value = {
      id,
      status: 'idle',
      session: { id },
      inbox: { nextTurn: [], nextStep: [] },
      followup(message) { sent.push({ id, message }) },
      runMaintenance: async (task) => task(new AbortController().signal),
      model: { current: () => overrides.selection ?? { provider: 'magpie', model: 'auto' } },
    }
    agents.set(id, value)
    return value
  }
  const client = {
    calls: [],
    async health() { client.calls.push('health'); return overrides.health ?? { ok: true, name: 'magpie-ir-bridge', protocol: 1, version: '0.9.0', connected: true, upstreamURL: 'http://127.0.0.1:3425' } },
    async config() { client.calls.push('config'); return overrides.config ?? { ok: true, config: { protocol: 1, upstreamMessage: { enabled: true, statuses: [502], keywords: ['upstream error'] }, upstreamContent: { enabled: true, limit: 100, keywords: ['服务不可用'] } } } },
    async heartbeat() { client.calls.push('heartbeat'); return { ok: true, protocol: 1, at: Date.now(), challenge: '' } },
    async test() { client.calls.push('test'); return { ok: true, protocol: 1 } },
    async receipt(id) { client.calls.push('receipt'); return overrides.receipt ? overrides.receipt(id) : { ok: true, receipt: null } },
    async defer(receipt) { client.calls.push('defer'); return overrides.defer ? overrides.defer(receipt) : { ok: true, applied: false } },
  }
  const engine = new ContinueEngine(ctx, {
    sdk,
    settings: { enabled: true, irWorkspace: 'IR', ...(overrides.settings ?? {}) },
    discover: async () => ({ url: 'http://127.0.0.1:34679', token: 'a'.repeat(64), providerBaseURL: 'http://127.0.0.1:34679/v1' }),
    clientFactory: () => client,
    ...(overrides.magpieNames ? { magpieNames: overrides.magpieNames } : {}),
  })
  engine.wire()
  return { ctx, engine, sdk, agent, emit, sent, client, marked, handlers }
}

/**
 * Dispatch one inference call through the native waterfall and capture the
 * headers the pi-ai hook added. Returns the issued request identity.
 */
export async function dispatch(h, { sessionId = 's-1', provider = 'magpie', model = 'auto', baseURL = 'http://127.0.0.1:34679/v1', purpose, capture = true } = {}) {
  const options = Object.freeze(h.sdk.mark({ provider, model, sessionId, purpose, messages: [], tools: [] }))
  const streamHandler = (h.handlers.get('llm/stream') ?? [])[0]
  const carried = new Headers()
  let observed = null, headerRequest = null
  const next = () => ({ [Symbol.asyncIterator]: () => ({ next: async () => {
    if (capture) { headerRequest = Object.freeze({ provider, model, sessionId, purpose, baseURL }); observed = (h.handlers.get('llm-pi-ai/request-headers') ?? [])[0](headerRequest, carried, () => carried) }
    return { done: true, value: undefined }
  }, return: async () => ({ done: true }) }) })
  const stream = streamHandler(options, next)
  for await (const chunk of stream) void chunk
  return { options, headers: observed ?? carried, requestId: carried.get('x-ir-bridge-request-id') ?? undefined, requestBaseURL: headerRequest?.baseURL }
}

/** Start a turn and its first attempt, as the real loop does. */
export function beginTurn(h, { sessionId = 's-1', turn = 1, step = 1, attemptId = 'a-1' } = {}) {
  const a = h.agent(sessionId)
  h.emit('agent/created', { agent: a, source: 'startup' })
  h.emit('agent/status', { agent: a, status: 'running' })
  h.emit('session/event', a.session, { type: 'turn/start', data: { turn } })
  h.emit('session/event', a.session, { type: 'step/start', data: { turn, step } })
  h.emit('agent/assistant-stream', { agent: a, frame: { type: 'start', attemptId, revision: 1, turn, step } })
  return a
}

/** Close the attempt, record the failure, close the turn, and go idle. */
export async function failTurn(h, { a, turn = 1, step = 1, attemptId = 'a-1', reason, failure, settle = 'committed' } = {}) {
  const session = a.session
  // 0.4：每次模型请求尝试结束都派发 agent/request-finish，失败原因在 reason 里。
  if (failure) h.emit('agent/request-finish', { agent: a, turn, step, attemptId, config: { provider: 'magpie', model: 'auto' }, reason: { kind: 'error', failure }, startTime: 0, endTime: 1, retryPolicy: undefined, signal: new AbortController().signal }, () => Promise.resolve(undefined))
  h.emit('agent/assistant-stream', { agent: a, frame: { type: 'end', attemptId, revision: 2, index: 0, outcome: settle === 'committed' ? { kind: 'committed', eventType: 'assistant/attempt', seq: 5 } : { kind: 'abandoned' } } })
  h.emit('session/event', session, { type: 'turn/end', data: { turn, reason: reason ?? { kind: 'error', error: failure ?? { message: 'upstream error: 服务不可用', code: 'PROVIDER', status: 502 } } } })
  h.emit('agent/status', { agent: a, status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 20))
}

/** Wrap one real receipt in the envelope the bridge returns. */
export function receiptEnvelope(requestId, sessionId, receipt) {
  return { ok: true, receipt: { requestId, sessionId, source: 'message', eligible: true, terminal: true, provider: 'magpie', model: 'auto', reason: 'upstream error', status: 502, expiresAt: Date.now() + 60000, ...receipt } }
}

export function ackEnvelope(requestId, sessionId, receipt) {
  return { ok: true, applied: true, requestId, sessionId, provider: receipt.provider, model: receipt.model, revision: 'r1', until: Date.now() + 300000 }
}
