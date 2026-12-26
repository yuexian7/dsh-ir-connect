import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContinueEngine } from '../lib/engine.js'
import { FingerprintHost } from '../lib/fp.js'

// 引擎侧的重连：桥接断开期间 pump 不跑；恢复后 pump 先补发积压结果，再领取新步骤。
// 全部离线：不连模型、不发网络请求。

async function outboxPath(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dic-reconnect-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'fp-outbox.json')
}

/** 能建会话、归档会话的最小上下文。 */
function fakeCtx() {
  const agents = new Map()
  const sessions = new Map()
  const archived = []
  const controller = {
    async create() {
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { id })
      agents.set(id, { id, status: 'idle', session: { id }, inbox: [], followup() {} })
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
    archived,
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

/** 引擎 + 真实指纹 host 的组合，client 是可控的假桥接。 */
function setup(t, options = {}) {
  const { ctx, archived } = fakeCtx()
  const calls = []
  const steps = [...(options.steps ?? [])]
  let bridgeUp = options.bridgeUp !== false
  let failResult = options.failResult === true
  const client = {
    calls,
    async health() { if (!bridgeUp) throw new Error('bridge-http-503'); return { ok: true, name: 'magpie-ir-bridge', protocol: 1, version: '0.9.3', connected: true } },
    async config() { if (!bridgeUp) throw new Error('bridge-http-503'); return { ok: true, config: { protocol: 1, upstreamMessage: { enabled: false }, upstreamContent: { enabled: false } } } },
    async heartbeat() { if (!bridgeUp) throw new Error('bridge-http-503'); return { ok: true, protocol: 1, challenge: '' } },
    async test() { return { ok: true, protocol: 1 } },
    async fpPoll() { calls.push('poll'); if (!bridgeUp) throw new Error('bridge-http-503'); return { ok: true, step: steps.shift() ?? null } },
    async fpResult(result) {
      calls.push('result:' + result.kind + ':' + result.stepId)
      if (!bridgeUp || failResult) { failResult = false; throw new Error('bridge-http-503') }
      return { ok: true }
    },
    async fpCatalog() { calls.push('catalog'); return { ok: true } },
    async fpControl() { return { ok: true, cancel: false } },
  }
  const fp = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath: options.outboxPath ?? null })
  const engine = new ContinueEngine(ctx, {
    sdk: { isAgentLoopRequest: () => false, createUserMessage: () => ({}) },
    fp,
    settings: { enabled: true, infoFile: '' },
    discover: async () => ({ url: 'http://127.0.0.1:34679', token: 'a'.repeat(64), providerBaseURL: 'http://127.0.0.1:34679/v1' }),
    clientFactory: () => client,
  })
  t.after(() => engine.dispose())
  return { engine, fp, client, calls, archived, setBridge(up) { bridgeUp = up }, failOnce() { failResult = true } }
}

const JOB = 'a'.repeat(32)
async function waitFor(fn, ms = 1500) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (fn()) return true; await new Promise(resolve => setTimeout(resolve, 10)) }
  return fn()
}

test('the pump only runs while the bridge is reachable, and the backlog is flushed first after a reconnect', async (t) => {
  const path = await outboxPath(t)
  const h = setup(t, { outboxPath: path, steps: [{ id: '1'.repeat(32), kind: 'archive', jobId: JOB, sessions: ['session-1'] }], failResult: true })

  // 第一次：桥接可达但结果发不出去（模拟桥接在提交瞬间挂了）。
  await h.engine.connect()
  assert.ok(await waitFor(() => h.calls.includes('result:archive:' + '1'.repeat(32))), 'the result was attempted')
  assert.equal(h.fp.outbox.pending().length, 1, 'the undelivered result stays in the outbox')

  // 桥接断开：pump 完全不跑。
  h.calls.length = 0
  h.setBridge(false)
  await h.engine.connect()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(h.calls, [], 'no poll and no result while the bridge is down')

  // 桥接恢复：先补发积压结果，再领取新步骤。
  h.setBridge(true)
  await h.engine.connect()
  await waitFor(() => h.calls.includes('poll') && h.fp.outbox.pending().length === 0)
  assert.equal(h.calls[0], 'result:archive:' + '1'.repeat(32), 'the backlog is flushed first')
  assert.ok(h.calls.indexOf('poll') > 0, 'the new step is taken afterwards')
  assert.equal(h.fp.outbox.pending().length, 0, 'the backlog is empty once IR has accepted it')
})

test('a bridge that stays down never loses the fingerprint state', async (t) => {
  const path = await outboxPath(t)
  const h = setup(t, { outboxPath: path, steps: [{ id: '2'.repeat(32), kind: 'archive', jobId: JOB, sessions: ['session-1'] }], failResult: true })
  h.fp.jobs.set(JOB, { id: JOB, sessions: ['session-1'] })
  await h.engine.connect()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.fp.outbox.pending().length, 1)

  h.setBridge(false)
  for (let i = 0; i < 3; i += 1) {
    await h.engine.connect()
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(h.fp.outbox.pending().length, 1, 'the result is still queued')
  assert.deepEqual(h.archived, ['session-1'], 'the side effect happened exactly once')
})
