import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FingerprintHost } from '../lib/fp.js'
import { FpOutbox } from '../lib/outbox.js'

// 指纹测试的断线恢复：结果先落盘再发送，发送失败不丢，重连后先补发再领新步骤。
// 这些用例全部离线：不连模型、不发网络请求，只用假的 client。

/** 最小可用的 host 上下文：只需要能建会话、归档会话。 */
function fakeCtx() {
  const agents = new Map()
  const sessions = new Map()
  const archived = []
  const controller = {
    async create() {
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { id })
      const agent = { id, status: 'idle', session: { id }, inbox: [], followup() {} }
      agents.set(id, agent)
      return { sessionId: id, agentPreset: 'chat' }
    },
    async selectModel() { return {} },
    async rename() { return {} },
  }
  const registry = {
    list: () => [{ id: 'ws-default', path: '/default' }],
    get: (id) => (id === 'ws-default' ? { id: 'ws-default', path: '/default' } : undefined),
    async archiveSession(id) { archived.push(id) },
  }
  return {
    agents, sessions, archived,
    ctx: {
      on() { return () => {} },
      agents: { get: (id) => agents.get(id) },
      get(name) {
        if (name === 'sessionController') return controller
        if (name === 'workspaceRegistry') return registry
        if (name === 'workspaceController') return { async initializeDefault() { return { workspace: { workspaceId: 'ws-default' } } } }
        return undefined
      },
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => null },
    },
  }
}

const JOB = 'a'.repeat(32)
function step(id, kind, extra = {}) { return { id, kind, jobId: JOB, ...extra } }

/** 临时投递箱路径（磁盘 outbox 的测试目录）。 */
async function outboxPath(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dic-outbox-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'fp-outbox.json')
}

/**
 * 一个会按脚本行动的假 client：记录每一次调用，可让某次 fpResult 抛错。
 */
function fakeClient(steps = []) {
  const calls = []
  const queue = [...steps]
  let failNext = 0
  const client = {
    calls,
    queue,
    failResults(times = 1) { failNext = times },
    async fpPoll() {
      calls.push('poll')
      return { ok: true, step: queue.shift() ?? null }
    },
    async fpResult(result) {
      calls.push('result:' + result.kind + ':' + result.stepId)
      if (failNext > 0) { failNext -= 1; throw new Error('bridge-http-503') }
      return { ok: true }
    },
    async fpCatalog() { calls.push('catalog'); return { ok: true } },
    async fpControl() { return { ok: true, cancel: false } },
  }
  return client
}

test('an archive result survives a failed delivery and is re-sent after the link comes back', async (t) => {
  const path = await outboxPath(t)
  const { ctx, archived } = fakeCtx()
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  const archiveStep = step('3'.repeat(32), 'archive', { sessions: ['session-1'] })
  host.jobs.set(archiveStep.jobId, { id: archiveStep.jobId, sessions: ['session-1'] })
  const client = fakeClient([archiveStep])

  // 第一次：桥接不可达，结果发不出去。
  client.failResults(1)
  await host.pump(client)
  assert.deepEqual(archived, ['session-1'], 'the side effect happened exactly once')
  assert.equal(client.calls.filter(c => c.startsWith('result:')).length, 1)

  // 结果必须还在箱里（不能像旧实现那样在发送前就被丢掉）。
  const stored = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(stored.entries.length, 1)
  assert.equal(stored.entries[0].state, 'pending')
  assert.equal(stored.entries[0].stepId, '3'.repeat(32))
  assert.equal(stored.entries[0].kind, 'archive')

  // 第二次：桥接恢复。补发必须发生，而且必须早于领取新步骤。
  const second = fakeClient([])
  await host.pump(second)
  assert.equal(second.calls[0], 'result:archive:' + '3'.repeat(32), 'the backlog is re-sent first')
  assert.ok(second.calls.includes('poll'), 'the pump still polls for new steps')
  assert.ok(second.calls.indexOf('result:archive:' + '3'.repeat(32)) < second.calls.indexOf('poll'),
    'the backlog is re-sent before a new step is taken')
  assert.deepEqual(archived, ['session-1'], 'the archive side effect is not repeated')

  // 补发成功后条目才降级为已确认。
  const after = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(after.entries.length, 1)
  assert.equal(after.entries[0].state, 'confirmed')
})

test('a backlog that survives a plugin reload is still delivered after the new host starts', async (t) => {
  const path = await outboxPath(t)
  const first = fakeCtx()
  const hostA = new FingerprintHost(first.ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  const archiveStep = step('4'.repeat(32), 'archive', { sessions: ['session-1'] })
  hostA.jobs.set(archiveStep.jobId, { id: archiveStep.jobId, sessions: ['session-1'] })
  const client = fakeClient([archiveStep])
  client.failResults(1)
  await hostA.pump(client)
  assert.deepEqual(first.archived, ['session-1'])

  // 插件被重载：全新的 FingerprintHost，内存里没有任何东西。
  const second = fakeCtx()
  const hostB = new FingerprintHost(second.ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  const clientB = fakeClient([])
  await hostB.pump(clientB)
  assert.equal(clientB.calls[0], 'result:archive:' + '4'.repeat(32), 'the reloaded host re-sends the backlog')
  assert.deepEqual(second.archived, [], 'the reloaded host does not repeat the archive side effect')

  const after = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(after.entries[0].state, 'confirmed')
})

test('a step that was already executed is never executed twice, even when IR re-issues the same step id', async (t) => {
  const path = await outboxPath(t)
  const { ctx, sessions } = fakeCtx()
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  const openStep = step('1'.repeat(32), 'open', { model: { provider: 'magpie', model: 'm' } })
  const client = fakeClient([openStep])
  await host.pump(client)
  assert.equal(sessions.size, 3, 'the open step created three sessions')

  // IR 重发同一个 step.id（DIC 重启或断线重连后 IR 会按同一 token 继续同一步）。
  const again = fakeClient([openStep])
  await host.pump(again)
  assert.equal(sessions.size, 3, 'the open step is not executed twice')
  assert.equal(again.calls.filter(c => c.startsWith('result:')).length, 1)
  // IR 既然又问了一次，就用同一个 stepId 再回报一次（IR 按 stepId 去重，幂等）。
  assert.equal(again.calls[1], 'result:open:' + '1'.repeat(32))
  assert.equal(again.calls[0], 'poll', 'the re-issued step is taken from the bridge first')
})

test('the backlog is re-sent before any new step is taken', async (t) => {
  const path = await outboxPath(t)
  const { ctx } = fakeCtx()
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  const client = fakeClient([step('5'.repeat(32), 'archive', { sessions: [] })])
  client.failResults(1)
  await host.pump(client)

  const order = []
  const next = fakeClient([])
  const originalResult = next.fpResult
  next.fpResult = async (result) => { order.push('result:' + result.stepId); return originalResult(result) }
  const originalPoll = next.fpPoll
  next.fpPoll = async () => { order.push('poll'); return originalPoll() }
  await host.pump(next)
  assert.deepEqual(order, ['result:' + '5'.repeat(32), 'poll'])
})

test('a re-issued step whose re-delivery fails is queued for the next round', async (t) => {
  const path = await outboxPath(t)
  const { ctx, sessions } = fakeCtx()
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  const openStep = step('1'.repeat(32), 'open', { model: { provider: 'magpie', model: 'm' } })

  // 第一次正常交付。
  await host.pump(fakeClient([openStep]))
  assert.equal(sessions.size, 3)
  const confirmed = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(confirmed.entries[0].state, 'confirmed')

  // IR 重新下发同一步，但这次桥接不可达。结果必须重新变成待投递。
  const again = fakeClient([openStep])
  again.failResults(1)
  await host.pump(again)
  assert.equal(sessions.size, 3, 'the side effect is still not repeated')
  const reopened = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(reopened.entries[0].state, 'pending')

  // 下一轮补发把它送出去。
  const next = fakeClient([])
  await host.pump(next)
  assert.equal(next.calls[0], 'result:open:' + '1'.repeat(32))
  const done = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(done.entries[0].state, 'confirmed')
})

test('a corrupted outbox file never keeps the plugin from starting', async (t) => {
  const path = await outboxPath(t)
  await writeFile(path, 'not json at all')
  const { ctx } = fakeCtx()
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  const client = fakeClient([])
  await host.pump(client)
  assert.equal(host.outbox.error, 'outbox-corrupt')
  assert.equal(host.outbox.pending().length, 0)
  assert.ok(client.calls.includes('poll'))
})

test('the outbox keeps pending entries but only a bounded number of confirmed ones', async () => {
  const box = new FpOutbox({ path: null })
  await box.put({ key: 'k1', jobId: JOB, stepId: 's1', kind: 'ask', result: { kind: 'ask', stepId: 's1', jobId: JOB, ok: true } })
  assert.equal(box.pending().length, 1)
  await box.confirm('k1')
  assert.equal(box.pending().length, 0)
  assert.equal(box.get('k1').state, 'confirmed')
  for (let i = 0; i < 64; i += 1) {
    await box.put({ key: 'k' + (i + 2), jobId: JOB, stepId: 's' + i, kind: 'ask', result: { ok: true } })
    await box.confirm('k' + (i + 2))
  }
  assert.ok(box.entries.size <= 40, 'confirmed history stays bounded')
})

test('a full job never repeats a side effect, even when every step is re-issued', async (t) => {
  const path = await outboxPath(t)
  const { ctx, sessions, archived } = fakeCtx()
  // 短的回复超时：ask 步骤的会话不会真的回话，这里只关心「副作用不重复」。
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path, timeoutMs: 30 })

  const openStep = step('1'.repeat(32), 'open', { model: { provider: 'magpie', model: 'm' } })
  const askStep = step('2'.repeat(32), 'ask', { round: 1, slots: [{ slot: 0, prompt: 'q1' }] })
  const archiveStep = step('3'.repeat(32), 'archive', { sessions: ['session-1', 'session-2', 'session-3'] })

  // 第一轮：正常跑完 open → ask → archive。
  await host.pump(fakeClient([openStep, askStep, archiveStep]))
  assert.equal(sessions.size, 3, 'three sessions were opened')
  assert.deepEqual(archived, ['session-1', 'session-2', 'session-3'], 'the sessions were archived once')

  // 第二轮：IR 把同样的三个 step.id 全部重发一次（它自己的落盘落后）。
  const again = fakeClient([openStep, askStep, archiveStep])
  await host.pump(again)
  assert.equal(sessions.size, 3, 'no extra sessions were opened')
  assert.deepEqual(archived, ['session-1', 'session-2', 'session-3'], 'the archive did not run twice')
  // 每个 step 都用原 stepId 回报一次（IR 按 stepId 去重）。
  assert.deepEqual(
    again.calls.filter(c => c.startsWith('result:')),
    ['result:open:' + '1'.repeat(32), 'result:ask:' + '2'.repeat(32), 'result:archive:' + '3'.repeat(32)],
    'each step is reported exactly once per round, with its original step id',
  )
})

test('the outbox is written atomically and the temporary file never survives', async (t) => {
  const path = await outboxPath(t)
  const { ctx } = fakeCtx()
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: path })
  await host.pump(fakeClient([step('6'.repeat(32), 'archive', { sessions: [] })]))
  const dir = path.slice(0, path.lastIndexOf('\\'))
  const { readdir } = await import('node:fs/promises')
  const files = await readdir(dir)
  assert.deepEqual(files, ['fp-outbox.json'], 'no temporary file is left behind')
})
