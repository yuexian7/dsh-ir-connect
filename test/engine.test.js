import test from 'node:test'
import assert from 'node:assert/strict'
import { harness, dispatch, beginTurn, failTurn, receiptEnvelope, ackEnvelope } from './helpers/harness.js'

async function settle(h) {
  for (let round = 0; round < 5; round += 1) {
    await Promise.allSettled([...h.engine.pending])
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** One failed turn whose request identity is known to the test. */
async function failedWithRequest(h, options = {}) {
  const a = beginTurn(h, options)
  const { requestId } = await dispatch(h, options)
  await failTurn(h, { a, ...options })
  await settle(h)
  return { a, requestId }
}

test('legacy workspace settings cannot override automatic installed-IR discovery', async t => {
  const h = harness({ settings: { irWorkspace: 'D:/obsolete-development-checkout' } }); t.after(() => h.engine.dispose())
  let selection
  h.engine.discover = async (workspace, options) => { selection = { workspace, options }; throw new Error('offline') }
  await h.engine.connect()
  assert.deepEqual(selection, { workspace: undefined, options: { infoFile: '' } })
  assert.equal('irWorkspace' in h.engine.settings, false)
  assert.equal('irWorkspace' in h.engine.status(), false)
})

test('nothing is sent when IR has no receipt for the request', async () => {
  const h = harness()
  await h.engine.connect()
  const { requestId } = await failedWithRequest(h)
  assert.ok(requestId)
  assert.equal(h.sent.length, 0)
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.code, 'receipt-identity-mismatch')
})

test('nothing is sent when the acknowledgement is not applied', async () => {
  const h = harness({
    receipt: (id) => receiptEnvelope(id, 's-1', {}),
    defer: (receipt) => ({ ok: true, applied: false, requestId: receipt.requestId, sessionId: receipt.sessionId, provider: receipt.provider, model: receipt.model, revision: 'r1', until: Date.now() + 1000 }),
  })
  await h.engine.connect()
  await failedWithRequest(h)
  assert.equal(h.sent.length, 0)
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.code, 'defer-not-proven')
})

test('a receipt for another request cannot authorize this turn', async () => {
  const h = harness({ receipt: () => receiptEnvelope('f'.repeat(32), 's-1', {}) })
  await h.engine.connect()
  await failedWithRequest(h)
  assert.equal(h.sent.length, 0)
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.code, 'receipt-identity-mismatch')
})

test('an expired receipt or an expired acknowledgement is refused', async () => {
  const expired = harness({ receipt: (id) => receiptEnvelope(id, 's-1', { expiresAt: Date.now() - 1 }) })
  await expired.engine.connect()
  await failedWithRequest(expired)
  assert.equal(expired.sent.length, 0)
  assert.equal(expired.engine.sessions.get('s-1').state.lastDecision.code, 'receipt-expired')

  const stale = harness({
    receipt: (id) => receiptEnvelope(id, 's-1', {}),
    defer: (receipt) => ({ ...ackEnvelope(receipt.requestId, 's-1', receipt), until: Date.now() - 1 }),
  })
  await stale.engine.connect()
  await failedWithRequest(stale)
  assert.equal(stale.sent.length, 0)
  assert.equal(stale.engine.sessions.get('s-1').state.lastDecision.code, 'defer-expired')
})

test('a confirmed request continues the same session exactly once, with no prompt content', async () => {
  const h = harness({
    receipt: (id) => receiptEnvelope(id, 's-1', {}),
    defer: (receipt) => ackEnvelope(receipt.requestId, 's-1', receipt),
  })
  await h.engine.connect()
  const { requestId } = await failedWithRequest(h)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].id, 's-1')
  assert.deepEqual(h.sent[0].message.content, [{ type: 'text', text: '继续' }])
  assert.equal(h.sent[0].message.source.kind, 'ir-connect')
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.requestId, requestId)
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.code, 'ir-confirmed')
  // A second idle transition for the same turn must not send again.
  h.emit('agent/status', { agent: h.agent('s-1'), status: 'idle' })
  await settle(h)
  assert.equal(h.sent.length, 1)
})

test('the acknowledged continuation carries the resume header for exactly one inference call', async () => {
  const h = harness({
    receipt: (id) => receiptEnvelope(id, 's-1', {}),
    defer: (receipt) => ackEnvelope(receipt.requestId, 's-1', receipt),
  })
  await h.engine.connect()
  const { requestId } = await failedWithRequest(h)
  const message = h.sent[0].message
  const a = h.agent('s-1')
  h.emit('session/event', a.session, { type: 'turn/start', data: { turn: 2 } })
  h.emit('session/event', a.session, { type: 'step/start', data: { turn: 2, step: 1 } })
  h.emit('session/event', a.session, { type: 'user/message', data: { id: message.id, source: { kind: 'ir-connect' } } })
  h.emit('agent/inbox/claimed', { agent: a, message, turn: 2 })
  h.emit('agent/assistant-stream', { agent: a, frame: { type: 'start', attemptId: 'a-2', revision: 1, turn: 2, step: 1 } })
  const first = await dispatch(h, { turn: 2, attemptId: 'a-2' })
  assert.equal(first.headers.get('x-ir-bridge-resume-id'), requestId)
  assert.equal(first.headers.get('x-ir-bridge-request-id').length, 32)
  assert.notEqual(first.headers.get('x-ir-bridge-request-id'), requestId)
  h.emit('agent/assistant-stream', { agent: a, frame: { type: 'start', attemptId: 'a-3', revision: 2, turn: 2, step: 1 } })
  const second = await dispatch(h, { turn: 2, attemptId: 'a-3' })
  assert.equal(second.headers.get('x-ir-bridge-resume-id'), null)
})

test('a normalized upstream 403 continues its root and subagent sessions only with IR proof', async t => {
  const h = harness({
    config: { ok: true, config: { protocol: 1,
      upstreamMessage: { enabled: true, statuses: [403], keywords: [] },
      upstreamContent: { enabled: false, limit: 100, keywords: [] } } },
    receipt: (id) => receiptEnvelope(id, h.receiptSession, { status: 403, reason: 'status:403' }),
    defer: (receipt) => ackEnvelope(receipt.requestId, receipt.sessionId, receipt),
  }); t.after(() => h.engine.dispose())
  await h.engine.connect()
  const failure = { message: '403: {"error":{"message":"LobsterAI: 账号已停止提供服务 (HTTP 403, 40302)"}}', code: 'AUTH', status: 403 }
  for (const sessionId of ['root-1', 'subagent-1']) {
    h.receiptSession = sessionId
    const a = beginTurn(h, { sessionId })
    const { requestId } = await dispatch(h, { sessionId })
    assert.ok(requestId)
    await failTurn(h, { a, sessionId, failure })
    await settle(h)
    assert.equal(h.engine.sessions.get(sessionId).state.lastDecision.code, 'ir-confirmed')
  }
  assert.deepEqual(h.sent.map((item) => item.id), ['root-1', 'subagent-1'])
  for (const item of h.sent) assert.deepEqual(item.message.content, [{ type: 'text', text: '继续' }])
})

test('a human stop, a tool turn and a permission block never reach the bridge', async () => {
  for (const scenario of ['human', 'tool', 'permission']) {
    const h = harness({ receipt: (id) => receiptEnvelope(id, 's-1', {}) })
    await h.engine.connect()
    const a = beginTurn(h)
    await dispatch(h)
    if (scenario === 'tool') h.emit('session/event', a.session, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c', name: 'bash', arguments: '{}' } })
    const reason = scenario === 'human' ? { kind: 'aborted', reason: { kind: 'user' } } : scenario === 'permission' ? { kind: 'blocked' } : { kind: 'error', error: { message: 'upstream error', code: 'PROVIDER', status: 502 } }
    await failTurn(h, { a, reason })
    await settle(h)
    assert.equal(h.sent.length, 0, scenario)
    assert.equal(h.client.calls.includes('receipt'), false, scenario)
  }
})

test('a normal completion is only continued on IR content evidence, never on an error receipt', async () => {
  const content = harness({
    receipt: (id) => receiptEnvelope(id, 's-1', { source: 'content', reason: '服务不可用' }),
    defer: (receipt) => ackEnvelope(receipt.requestId, 's-1', receipt),
  })
  await content.engine.connect()
  const a = beginTurn(content)
  const { requestId } = await dispatch(content)
  assert.ok(requestId)
  content.emit('session/event', a.session, { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '上游服务不可用' }] } } })
  await failTurn(content, { a, reason: { kind: 'completed' } })
  await settle(content)
  assert.equal(content.sent.length, 1)
  assert.equal(content.engine.sessions.get('s-1').state.lastDecision.code, 'ir-confirmed')

  const mismatched = harness({
    receipt: (id) => receiptEnvelope(id, 's-1', { source: 'message' }),
    defer: (receipt) => ackEnvelope(receipt.requestId, 's-1', receipt),
  })
  await mismatched.engine.connect()
  const b = beginTurn(mismatched)
  await dispatch(mismatched)
  mismatched.emit('session/event', b.session, { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '上游服务不可用' }] } } })
  await failTurn(mismatched, { a: b, reason: { kind: 'completed' } })
  await settle(mismatched)
  assert.equal(mismatched.sent.length, 0)
  assert.equal(mismatched.engine.sessions.get('s-1').state.lastDecision.code, 'normal-completion')
})

test('two sessions are isolated and get distinct request identities', async () => {
  const h = harness({
    receipt: (id) => receiptEnvelope(id, h.receiptSession ?? 's-1', {}),
    defer: (receipt) => ackEnvelope(receipt.requestId, receipt.sessionId, receipt),
  })
  await h.engine.connect()
  const first = beginTurn(h, { sessionId: 's-1' })
  const firstDispatch = await dispatch(h, { sessionId: 's-1' })
  const second = beginTurn(h, { sessionId: 's-2' })
  const secondDispatch = await dispatch(h, { sessionId: 's-2' })
  assert.notEqual(firstDispatch.requestId, secondDispatch.requestId)
  h.receiptSession = 's-2'
  await failTurn(h, { a: second, sessionId: 's-2' })
  await settle(h)
  h.receiptSession = 's-1'
  await failTurn(h, { a: first, sessionId: 's-1' })
  await settle(h)
  assert.deepEqual(h.sent.map((item) => item.id).sort(), ['s-1', 's-2'])
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.code, 'ir-confirmed')
  assert.equal(h.engine.sessions.get('s-2').state.lastDecision.code, 'ir-confirmed')
})

test('no private header is added for another base URL, another purpose, or an unmarked call', async () => {
  const h = harness()
  await h.engine.connect()
  const a = beginTurn(h)
  const elsewhere = await dispatch(h, { baseURL: 'http://127.0.0.1:34679/v2' })
  assert.equal(elsewhere.requestId, undefined)
  assert.equal(elsewhere.headers.get('x-ir-bridge-token'), null)
  const aux = await dispatch(h, { purpose: 'title' })
  assert.equal(aux.requestId, undefined)
  const raw = h.handlers.get('llm/stream')[0]({ provider: 'magpie', model: 'auto', sessionId: 's-1', messages: [], tools: [] }, () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true }) }) }))
  for await (const chunk of raw) void chunk
  assert.equal(h.engine.sessions.get('s-1').state.requests.length, 0)
  assert.ok(a)
})

test('a human message during the handshake cancels the continuation', async () => {
  const h = harness({
    receipt: (id) => receiptEnvelope(id, 's-1', {}),
    defer: (receipt) => ackEnvelope(receipt.requestId, 's-1', receipt),
  })
  await h.engine.connect()
  const a = beginTurn(h)
  await dispatch(h)
  h.emit('session/event', a.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'upstream error', code: 'PROVIDER', status: 502 } } } })
  h.emit('session/event', a.session, { type: 'user/message', data: { id: 'human-1', source: { kind: 'user' } } })
  h.emit('agent/status', { agent: a, status: 'idle' })
  await settle(h)
  assert.equal(h.sent.length, 0)
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.code, 'manual-intervention')
})

test('connected alone cannot override an explicit failed challenge roundtrip', async () => {
  const h = harness({ health: { ok:true, name:'magpie-ir-bridge', protocol:1, connected:true, roundtrip:false } })
  await h.engine.connect()
  assert.equal(h.engine.status().lamps.dshToIr,'green')
  assert.equal(h.engine.status().lamps.irToDsh,'red')
  h.client.health = async () => ({ok:true,name:'magpie-ir-bridge',protocol:1,connected:true,roundtrip:true})
  await h.engine.connect()
  assert.equal(h.engine.status().lamps.irToDsh,'green')
})

test('a disconnected bridge disables continuation entirely', async () => {
  const h = harness({ health: { ok: true, name: 'magpie-ir-bridge', protocol: 1, connected: false } })
  h.engine.discover = async () => { throw new Error('no bridge') }
  await h.engine.connect()
  await failedWithRequest(h)
  assert.equal(h.sent.length, 0)
  assert.equal(h.engine.sessions.get('s-1').state.lastDecision.code, 'ir-unreachable')
})

test('DSH 0.4 frozen routes: direct Magpie gets no private headers, configured bridge works', async t => {
  const h = harness(); t.after(() => h.engine.dispose())
  await h.engine.connect()
  beginTurn(h)
  for (const [provider, suffix] of [['magpie', '/v1'], ['magpie-anthropic', '']]) {
    const baseURL = 'http://127.0.0.1:3425' + suffix
    const direct = await dispatch(h, { provider, baseURL })
    assert.equal(direct.requestBaseURL, baseURL)
    assert.equal(direct.options.baseURL, undefined)
    assert.deepEqual([...direct.headers], [])
    assert.equal(h.engine.status().routing, 'direct')
    const bridged = await dispatch(h, { provider, baseURL: 'http://127.0.0.1:34679' + suffix })
    assert.ok(bridged.requestId)
    assert.equal(h.engine.status().routing, 'bridge')
  }
  const foreign = await dispatch(h, { provider: 'other-local', baseURL: 'http://127.0.0.1:3425/v1' })
  assert.equal(foreign.requestBaseURL, 'http://127.0.0.1:3425/v1')
  assert.equal(foreign.requestId, undefined)
})

test('request-finish forwards the waterfall once and only records failed attempts', async t => {
  const h = harness(); t.after(() => h.engine.dispose())
  const agent = beginTurn(h)
  const finish = h.handlers.get('agent/request-finish')[0]
  const state = h.engine.state(agent).state
  let calls = 0
  const result = { kind: 'retry' }
  for (const kind of ['stop', 'tool-calls', 'max-tokens', 'error', 'aborted']) {
    const reason = { kind, failure: { code: 'SERVER', message: kind, status: 502 } }
    const config = { provider: 'magpie-responses', model: 'auto' }
    assert.equal(await finish({ agent, turn: 1, step: 2, config, reason }, async () => { calls++; return result }), result)
    if (kind === 'error' || kind === 'aborted') {
      assert.equal(state.lastError.provider, config.provider)
      assert.equal(state.lastError.message, kind)
      assert.equal(state.lastError.status, 502)
    } else assert.equal(state.lastError, null)
  }
  assert.equal(calls, 5)
  assert.deepEqual(h.sent, [])
})

test('a disabled plugin never rewrites the Magpie provider URL', async () => {
  const h = harness({ settings: { enabled: false } })
  await h.engine.connect()
  beginTurn(h)
  const out = await dispatch(h, { baseURL: 'http://127.0.0.1:3425/v1' })
  assert.equal(out.requestBaseURL, 'http://127.0.0.1:3425/v1')
  assert.equal(out.requestId, undefined)
})
