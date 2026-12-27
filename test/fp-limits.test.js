import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FingerprintHost, checkAnswerFormat, FP_MAX_TOKENS, FP_IDLE_MS } from '../lib/fp.js'

// 指纹测试的两道保险：每题输出的 token 上限，以及空闲看门狗。
// 被中断的回答必须先过格式校验：格式合法就保留（带 interrupted 标记），
// 不合法就带着「中断原因 + 格式原因」判失败。另外覆盖单题重试（kind: retry）。
// 全部离线：不连模型、不发网络请求，只用假的 DSH 上下文和事件流。

const JOB = 'a'.repeat(32)
const SLOT_MODEL = { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能', reasoningEffort: 'high' }

/** 一步指纹步骤（与 IR 下发的形状一致）。 */
function step(id, kind, extra = {}) { return { id, kind, jobId: JOB, ...extra } }

/**
 * 一个能真正创建/删除会话的假 DSH 上下文。
 *
 * agents.create 会为每个会话建一个临时 JSONL 目录，dispose 时注销 Agent，
 * 这样 deleteFingerprintSession 的每条所有权校验都能被真实走到
 * （与 test/fp-cleanup-regression.test.js 的 fixture 同形）。
 */
async function ownedFixture(t) {
  const handlers = new Map()
  const agents = new Map()
  const sessions = new Map()
  const titles = new Map()
  const events = []
  const requests = []
  const archived = []
  const root = await mkdtemp(join(tmpdir(), 'dic-fp-limits-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // 0.4.0 形状：工作区不再有 path，目录在它拥有的默认环境里。
  const workspace = { id: 'ws-default', defaultEnvironmentId: 'env-default', async attachSession() {}, async detachSession() {} }
  const registry = { list: () => [workspace], get: (id) => (id === workspace.id ? workspace : undefined),
    environments: { mainDirectory: (id) => (id === workspace.defaultEnvironmentId ? root : undefined) },
    async archiveSession(id) { archived.push(id) }, async unarchiveSession() {},
    async deleteSession(id) { agents.delete(id); sessions.delete(id); events.push('removed:' + id);
      await rm(join(root, id), { recursive: true, force: true }); return [id] } }
  const controller = { async selectModel() { return {} }, async rename(request) { titles.set(request.sessionId, request.title); return request } }
  const ctx = {
    on(name, fn) { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); return () => {} },
    agents: {
      get: (id) => agents.get(id),
      async create(request) {
        const id = request.sessionId
        const dir = join(root, id)
        await mkdir(dir)
        await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'mock session data')
        const header = { id, cwd: root }
        const agent = { id, status: 'idle', session: { id, header }, inbox: [], cancelled: null, async whenIdle() {},
          followup(message) { agent.inbox.push(message) },
          cancel(cause) { agent.cancelled = cause },
          model: { select(value) { agent.selected = value } } }
        const handle = { agent, async dispose() { agents.delete(id); events.push('deleted:' + id) } }
        agents.set(id, agent)
        sessions.set(id, { header, dir })
        requests.push(request)
        events.push('created:' + id)
        await request.setup?.(agent, { id })
        return handle
      },
    },
    get(name) {
      if (name === 'sessionController') return controller
      if (name === 'agentPresets') return { async resolve() { return { id: 'chat' } }, async mount() {} }
      if (name === 'workspaceRegistry') return registry
      if (name === 'workspaceController') return { async initializeDefault() { return { workspace: { workspaceId: 'ws-default' } } } }
      if (name === 'sessionPersistence') return { capabilities: () => ({ delete: true }), async list() { return [...sessions.values()] }, async stat(id) {
        const entry = sessions.get(id)
        return entry ? { header: entry.header, location: { kind: 'jsonl', path: join(entry.dir, 'session.v4.jsonl.zstd') } } : undefined
      } }
      return undefined
    },
    async waterfall() { return [] },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => null },
  }
  const fixture = { root, ctx, agents, sessions, titles, events, requests, archived, workspace }
  fixture.emit = (name, ...args) => { for (const fn of handlers.get(name) ?? []) fn(...args) }
  fixture.host = (options = {}) => new FingerprintHost(ctx, { sdk: { createUserMessage: ({ content, source }) => ({ content, source }) }, timeoutMs: 5000, ...options })
  return fixture
}

/** 每收到一个题目就按给定文本正常答完（用于重试与正常回合）。 */
function answerEveryPrompt(fixture, text) {
  const timer = setInterval(() => {
    for (const agent of fixture.agents.values()) {
      if (!agent.inbox.length) continue
      agent.inbox.shift()
      queueMicrotask(() => {
        fixture.emit('session/event', { id: agent.id }, { type: 'turn/start', data: { turn: 1 } })
        fixture.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', turn: 1, chunk: { type: 'text-delta', index: 0, text } } })
        fixture.emit('session/event', { id: agent.id }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text }] } } })
        fixture.emit('session/event', { id: agent.id }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      })
    }
  }, 5)
  timer.unref?.()
  return timer
}

test('an answer list accepts commas, Chinese commas, whitespace and one code fence', () => {
  assert.deepEqual(checkAnswerFormat('1，2 3\n4', 4).numbers, [1, 2, 3, 4])
  assert.equal(checkAnswerFormat('```text\n12 34 355\n```', 3).ok, true)
  assert.equal(checkAnswerFormat('12,34,355', 3).ok, true)
  assert.equal(checkAnswerFormat('1 2', 3).reason, '只输出了 2 个数字（要求 3 个）')
  assert.equal(checkAnswerFormat('1 356 3', 3).ok, false, 'a number outside 1–355 is not an answer list')
  assert.equal(checkAnswerFormat('0 1 2', 3).ok, false)
  assert.equal(checkAnswerFormat('好的：1 2 3', 3).ok, false)
  assert.equal(checkAnswerFormat('', 0).ok, false)
  assert.equal(checkAnswerFormat('1 2 3', 0).ok, true, 'a missing expected count is not checked')
})

test('the three fingerprint sessions carry the per-reply output cap in their agentOptions', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host()
  const opened = await host.openSessions(step('1'.repeat(32), 'open', { model: SLOT_MODEL }))
  assert.equal(opened.sessions.length, 3)
  assert.equal(fixture.requests.length, 3)
  for (const request of fixture.requests) {
    assert.equal(request.agentOptions.maxTokens, FP_MAX_TOKENS)
    assert.deepEqual({ provider: request.agentOptions.provider, model: request.agentOptions.model, reasoningEffort: request.agentOptions.reasoningEffort },
      { provider: 'magpie', model: 'group/ir-all', reasoningEffort: 'high' })
    assert.equal(request.meta.agentPreset, 'chat')
    assert.equal(request.meta.cwd, fixture.root)
  }
  const overridden = fixture.host({ maxTokens: 777 })
  fixture.requests.length = 0
  await overridden.openSessions(step('2'.repeat(32), 'open', { model: SLOT_MODEL }))
  for (const request of fixture.requests) assert.equal(request.agentOptions.maxTokens, 777)
  await host.dispose()
  await overridden.dispose()
})

test('a max-tokens truncation whose text is not an answer list fails with the cap and the format reason', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host({ maxTokens: 1500 })
  const workspace = await host.defaultWorkspace()
  const sessionId = await host.createChatSession(workspace, SLOT_MODEL, 'IR指纹 1/3 · IR 全能')
  host.jobs.set(JOB, { id: JOB, phase: 'opened', round: 0, sessions: [sessionId], slots: [], startedAt: 0 })
  const client = { async fpProgress() { return { ok: true } }, async fpControl() { return { ok: true, cancel: false } } }
  const pending = host.execute(step('2'.repeat(32), 'ask', { round: 1, slots: [{ slot: 0, prompt: 'q', expected: 300 }] }), client)
  await new Promise(resolve => setImmediate(resolve))
  const agent = fixture.agents.get(sessionId)
  fixture.emit('session/event', { id: sessionId }, { type: 'turn/start', data: { turn: 1 } })
  fixture.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', turn: 1, chunk: { type: 'text-delta', index: 0, text: '12 34 355' } } })
  fixture.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  const round = await pending
  const result = round.results[0]
  assert.equal(result.ok, false)
  assert.equal(result.interrupted, 'max-tokens')
  assert.equal(result.text, '', 'a failed sample keeps no answer text')
  assert.match(result.error, /上限/)
  assert.match(result.error, /格式/)
  assert.match(result.error, /只输出了 3 个数字（要求 300 个）/)
  await host.dispose()
})

test('a truncated reply that is still a valid integer list is kept with an interrupted marker', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host()
  const workspace = await host.defaultWorkspace()
  const sessionId = await host.createChatSession(workspace, SLOT_MODEL, 'IR指纹 1/3 · IR 全能')
  host.jobs.set(JOB, { id: JOB, phase: 'opened', round: 0, sessions: [sessionId], slots: [], startedAt: 0 })
  const client = { async fpProgress() { return { ok: true } }, async fpControl() { return { ok: true, cancel: false } } }
  const text = '```\n12 34 355\n```'
  const pending = host.execute(step('3'.repeat(32), 'ask', { round: 1, slots: [{ slot: 0, prompt: 'q', expected: 3 }] }), client)
  await new Promise(resolve => setImmediate(resolve))
  const agent = fixture.agents.get(sessionId)
  fixture.emit('session/event', { id: sessionId }, { type: 'turn/start', data: { turn: 1 } })
  fixture.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', turn: 1, chunk: { type: 'text-delta', index: 0, text } } })
  fixture.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  const round = await pending
  const result = round.results[0]
  assert.equal(result.ok, true)
  assert.equal(result.text, text, 'the full streamed text comes back unchanged')
  assert.equal(result.error, '')
  assert.equal(result.interrupted, 'max-tokens')
  await host.dispose()
})

test('a reply that stays silent is interrupted by the idle watchdog and reports no output', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host({ idleMs: 25, timeoutMs: 5000 })
  const workspace = await host.defaultWorkspace()
  const sessionId = await host.createChatSession(workspace, SLOT_MODEL, 'IR指纹 1/3 · IR 全能')
  const agent = fixture.agents.get(sessionId)
  const outcome = await host.ask(agent, 0, 'q', JOB, 5)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.interrupted, 'idle')
  assert.equal(outcome.cancelled, false)
  assert.match(outcome.error, /没有任何输出/)
  assert.match(outcome.error, /格式/)
  assert.deepEqual(agent.cancelled, { kind: 'user' }, 'the silent turn is cancelled')
  assert.equal(host.waiting.size, 0, 'the waiter is settled exactly once')
  await host.dispose()
})

test('the idle watchdog is reset by every assistant stream increment', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host({ idleMs: 40, timeoutMs: 5000 })
  const workspace = await host.defaultWorkspace()
  const sessionId = await host.createChatSession(workspace, SLOT_MODEL, 'IR指纹 1/3 · IR 全能')
  const agent = fixture.agents.get(sessionId)
  const pending = host.ask(agent, 0, 'q', JOB, 0)
  fixture.emit('session/event', { id: sessionId }, { type: 'turn/start', data: { turn: 1 } })
  // 每 15ms 一个增量：总时长远超 idleMs，但空闲窗口从未走完。
  for (let i = 0; i < 4; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 15))
    fixture.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', turn: 1, chunk: { type: 'text-delta', index: 0, text: (i + 1) + ' ' } } })
  }
  fixture.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const outcome = await pending
  assert.equal(outcome.ok, true)
  assert.equal(outcome.text, '1 2 3 4 ')
  assert.equal(outcome.interrupted, undefined)
  await host.dispose()
})

test('a retry step deletes the old session, asks in a fresh one and deletes that too', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host()
  const workspace = await host.defaultWorkspace()
  const oldId = await host.createChatSession(workspace, SLOT_MODEL, 'IR指纹 1/3 · IR 全能')
  const wire = []
  const client = { async fpResult(value) { wire.push(value); return { ok: true } } }
  const retry = step('4'.repeat(32), 'retry', { round: 2, slot: 1, prompt: '重新回答', expected: 3, model: SLOT_MODEL, sessionId: oldId })
  const timer = answerEveryPrompt(fixture, '1 2 3')
  try { await host.runStep(retry, client) } finally { clearInterval(timer) }
  assert.equal(wire.length, 1)
  const result = wire[0]
  assert.equal(result.kind, 'retry')
  assert.equal(result.stepId, retry.id)
  assert.equal(result.jobId, JOB)
  assert.equal(result.ok, true)
  assert.equal(result.retry, true)
  assert.equal(result.round, 2)
  assert.equal(result.slot, 1)
  assert.ok(result.result, 'the single-question result is nested')
  const answer = result.result
  assert.equal(answer.slot, 1)
  assert.equal(answer.ok, true)
  assert.equal(answer.cancelled, false)
  assert.equal(answer.text, '1 2 3')
  assert.equal(answer.error, '')
  assert.equal(typeof answer.ms, 'number')
  const newId = answer.sessionId
  assert.notEqual(newId, oldId)
  // 旧会话先删、新会话建好答完再删：中间不长期保留任何会话。
  assert.deepEqual(fixture.events, ['created:' + oldId, 'deleted:' + oldId, 'removed:' + oldId,
    'created:' + newId, 'deleted:' + newId, 'removed:' + newId])
  assert.equal(host.ownedSessions.size, 0)
  assert.equal(host.waiting.size, 0)
  assert.match(fixture.titles.get(newId), /重试/)
  const created = fixture.requests.find(request => request.sessionId === newId)
  assert.equal(created.agentOptions.maxTokens, FP_MAX_TOKENS)
  await assert.rejects(access(join(fixture.root, oldId)), 'the old session data is gone')
  await assert.rejects(access(join(fixture.root, newId)), 'the retry session data is gone')
  await host.dispose()
})

test('a retry for an unknown or archived session id is still answered', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host()
  const wire = []
  const client = { async fpResult(value) { wire.push(value); return { ok: true } } }
  const retry = step('5'.repeat(32), 'retry', { round: 1, slot: 2, prompt: 'q', expected: 0, model: SLOT_MODEL,
    sessionId: 'session-00000000-0000-4000-8000-000000000000' })
  const timer = answerEveryPrompt(fixture, '7 8 9')
  try { await host.runStep(retry, client) } finally { clearInterval(timer) }
  const answer = wire[0].result
  assert.equal(wire[0].ok, true)
  assert.equal(answer.ok, true)
  assert.equal(answer.slot, 2)
  assert.equal(answer.text, '7 8 9')
  assert.equal(host.ownedSessions.size, 0)
  await host.dispose()
})

test('a retry without a usable model is an infrastructure failure, not a scored answer', async (t) => {
  const fixture = await ownedFixture(t)
  const host = fixture.host()
  const wire = []
  const client = { async fpResult(value) { wire.push(value); return { ok: true } } }
  await host.runStep(step('6'.repeat(32), 'retry', { round: 1, slot: 0, prompt: 'q', expected: 3, model: {} }), client)
  assert.equal(wire[0].ok, false)
  assert.equal(wire[0].retry, undefined)
  assert.match(wire[0].error, /模型/)
  assert.deepEqual(fixture.events, [], 'no session is created for a rejected retry')
  await host.dispose()
})

test('the default bounds are a 1500-token cap and a 60-second idle window', () => {
  assert.equal(FP_MAX_TOKENS, 1500)
  assert.equal(FP_IDLE_MS, 60_000)
  const host = new FingerprintHost({ agents: { get() {} } })
  assert.equal(host.maxTokens, 1500)
  assert.equal(host.idleMs, 60_000)
  assert.equal(host.timeoutMs, 240_000)
})
