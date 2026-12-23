import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 端到端：真实的 IR 桥接服务 + 真实的 DIC 指纹 host。
// 覆盖「桥接服务被杀 → IR 用同一 token 重启 → DIC 补发积压结果 → 测试接着往下走」。
// 不连模型、不发付费请求：只有 open 步骤会真的建会话，其余由假的执行器代替。

function findIrRepo() {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    process.env.IR_REPO,
    resolve(here, '..', '..', 'IR'),
    resolve(here, '..', '..', 'magpie插件', 'IR'),
    'D:/WorkSpace/magpie插件/IR',
    'D:/WorkSpace/IR',
  ].filter(Boolean)
  for (const dir of candidates) if (existsSync(join(dir, 'lib', 'bridge-service.mjs'))) return dir
  return null
}

const irRepo = findIrRepo()
const createBridgeService = irRepo
  ? (await import(pathToFileURL(join(irRepo, 'lib', 'bridge-service.mjs')).href)).createBridgeService
  : null
const { FingerprintHost } = await import('../lib/fp.js')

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
    sessions, archived,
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

test('a bridge restart does not lose the fingerprint job and the DIC backlog is accepted after the restart', async (t) => {
  if (!createBridgeService) return t.skip('IR checkout not found (set IR_REPO)')
  const dir = await mkdtemp(join(tmpdir(), 'dic-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const detector = { analyze: () => ({ decision: 'scored', used_outputs: 1, results: [{ model: 'fixture', display_name: 'Fixture', score: 1, probability: 1 }] }) }
  const makeService = () => createBridgeService({ pluginDir: dir, port: 0, version: 'test', detectorLoader: async () => ({ detector, builtAt: 1 }) })

  const outboxPath = join(dir, 'fp-outbox.json')
  const { ctx, sessions } = fakeCtx()
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: () => ({}) }, outboxPath })

  let service = makeService()
  let info = await service.start()
  const post = async (path, body) => {
    const res = await fetch(info.url + path, { method: 'POST', headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return res.json()
  }
  const get = async (path) => {
    const res = await fetch(info.url + path, { headers: { authorization: 'Bearer ' + info.token } })
    return res.json()
  }

  try {
    const started = await post('/v1/fp/start', { token: 42, model: { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能', reasoningEffort: 'high' }, rounds: 1 })
    assert.equal(started.ok, true)

    // DIC 领到 open 步骤并执行（开三个会话），但结果**发不出去**：桥接在这一刻被杀。
    const open = (await post('/v1/fp/poll', { peer: 'dsh-ir-connect' })).step
    assert.equal(open.kind, 'open')
    // 结果发不出去时 runStep 会把错误抛出来（pump 捕获它并记进 lastError），
    // 但结果已经落盘，不会丢。
    await assert.rejects(() => host.runStep(open, {
      async fpResult() { throw new Error('bridge-http-503') },
    }), /bridge-http-503/)
    assert.equal(sessions.size, 3, 'the side effect happened once')
    assert.equal(host.outbox.pending().length, 1, 'the undelivered result is queued')

    // 桥接被杀。IR 用同一份插件目录、同一份 token 重启它。
    const tokenBefore = info.token
    await service.stop()
    service = makeService()
    info = await service.start()
    assert.equal(info.token, tokenBefore, 'the restarted bridge keeps the same token')

    // IR 恢复了任务，step.id 保持不变。
    const resumed = (await post('/v1/fp/poll', { peer: 'dsh-ir-connect' })).step
    assert.equal(resumed.id, open.id, 'the step id survives the bridge restart')
    assert.equal(resumed.kind, 'open')

    // DIC 重连：先补发积压的 open 结果，再领取新步骤。
    const order = []
    const client = {
      async fpPoll() { order.push('poll'); return { ok: true, step: null } },
      // 真的把结果送回 IR（IR 按 stepId 去重，重发是幂等的）。
      async fpResult(result) {
        order.push('result:' + result.kind)
        const res = await fetch(info.url + '/v1/fp/result', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' },
          body: JSON.stringify({ peer: 'dsh-ir-connect', ...result }),
        })
        return res.json()
      },
      async fpCatalog() { return { ok: true } },
      async fpControl() { return { ok: true, cancel: false } },
    }
    await host.pump(client)
    assert.deepEqual(order.slice(0, 2), ['result:open', 'poll'], 'the backlog is flushed before polling')

    // IR 接受了补发的结果，任务推进到下一轮。
    const status = await get('/v1/fp/status?token=42')
    assert.equal(status.job.stage, 'ask', 'IR accepted the re-sent open result')
    assert.deepEqual(status.job.sessions, ['session-1', 'session-2', 'session-3'])
    assert.equal(host.outbox.pending().length, 0)
  } finally { await service.stop() }
})
