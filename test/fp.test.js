import test from 'node:test'
import assert from 'node:assert/strict'
import { FingerprintHost } from '../lib/fp.js'

function fakeHost() {
  const handlers = new Map()
  const agents = new Map()
  const sessions = new Map()
  const archived = []
  const controller = {
    async create(request) {
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { request, model: null, title: '' })
      const agent = { id, status: 'idle', session: { id }, inbox: [], cancelled: null, followup(message) { agent.inbox.push(message) } }
      agents.set(id, agent)
      return { sessionId: id, agentPreset: 'chat' }
    },
    async selectModel(request) { sessions.get(request.sessionId).model = request; return { selected: request } },
    async rename(request) { sessions.get(request.sessionId).title = request.title; return { title: request.title, seq: 1 } },
  }
  const registry = { list: () => [{ id: 'ws-default', path: '/default' }], get: (id) => id === 'ws-default' ? { id: 'ws-default', path: '/default' } : undefined, async archiveSession(id) { archived.push(id) } }
  const ctx = {
    on(name, fn) { const list = handlers.get(name) || []; list.push(fn); handlers.set(name, list); return () => {} },
    agents: { get: (id) => agents.get(id) },
    get(name) {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return registry
      if (name === 'workspaceController') return { async initializeDefault() { return { workspace: { workspaceId: 'ws-default' } } } }
      return undefined
    },
    llm: { listProviders: () => [{ id: 'magpie', name: 'Magpie' }], listModels: async () => [{ id: 'group/ir-all', name: 'IR 全能' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'high', name: 'high' }], defaultEffort: 'high' } }) },
  }
  const emit = (name, ...args) => { for (const fn of handlers.get(name) || []) fn(...args) }
  const host = new FingerprintHost(ctx, { sdk: { createUserMessage: ({ content, source }) => ({ content, source }) }, timeoutMs: 500 })
  return { host, agents, sessions, archived, emit }
}

function step(id, kind, extra) { return { id, kind, jobId: 'a'.repeat(32), ...extra } }

test('pump opens three chat sessions in the default workspace and reports each reply separately', async () => {
  const { host, agents, sessions, archived, emit } = fakeHost()
  const queue = [
    step('1'.repeat(32), 'open', { model: { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能', reasoningEffort: 'high' } }),
    step('2'.repeat(32), 'ask', { round: 1, slots: [{ slot: 0, prompt: 'q1' }, { slot: 1, prompt: 'q2' }, { slot: 2, prompt: 'q3' }] }),
    step('3'.repeat(32), 'ask', { round: 2, slots: [{ slot: 0, prompt: 'r2q1' }, { slot: 1, prompt: 'r2q2' }, { slot: 2, prompt: 'r2q3' }] }),
    step('4'.repeat(32), 'archive', { sessions: ['session-1', 'session-2', 'session-3'] }),
  ]
  const reported = []
  const client = {
    async fpPoll() { return { ok: true, step: queue.shift() ?? null } },
    async fpResult(result) { reported.push(result); return { ok: true } },
    async fpCatalog(catalog) { client.catalog = catalog; return { ok: true } },
    async fpControl() { return { ok: true, cancel: false } },
  }
  // Answer each prompt asynchronously, after the host has started waiting for it.
  const origCreate = agents;
  const watcher = setInterval(() => {
    for (const agent of origCreate.values()) {
      if (!agent.inbox.length) continue
      const message = agent.inbox.shift()
      const prompt = message.content[0].text
      queueMicrotask(() => {
        emit('session/event', { id: agent.id }, { type: 'turn/start', data: { turn: 1 } })
        emit('session/event', { id: agent.id }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'answer:' + prompt }] } } })
        emit('session/event', { id: agent.id }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      })
    }
  }, 5)
  try { await host.pump(client) } finally { clearInterval(watcher) }
  assert.equal(sessions.size, 3)
  for (const session of sessions.values()) {
    assert.equal(session.request.agentPreset, 'chat')
    assert.equal(session.request.workspaceId, 'ws-default')
    assert.deepEqual({ provider: session.model.provider, model: session.model.model, reasoningEffort: session.model.reasoningEffort }, { provider: 'magpie', model: 'group/ir-all', reasoningEffort: 'high' })
  }
  const open = reported.find(r => r.kind === 'open')
  assert.equal(open.ok, true)
  assert.deepEqual(open.sessions, ['session-1', 'session-2', 'session-3'])
  const asks = reported.filter(r => r.kind === 'ask')
  assert.equal(asks.length, 2)
  assert.deepEqual(asks[0].results.map(r => r.text), ['answer:q1', 'answer:q2', 'answer:q3'])
  assert.deepEqual(asks[1].results.map(r => r.text), ['answer:r2q1', 'answer:r2q2', 'answer:r2q3'])
  for (const result of asks.flatMap(a => a.results)) { assert.equal(result.ok, true); assert.equal(result.prompt, undefined) }
  assert.deepEqual(archived, ['session-1', 'session-2', 'session-3'])
  assert.equal(reported.at(-1).kind, 'archive')
  assert.equal(client.catalog.providers[0].models[0].efforts.length, 2)
})

test('a failed model turn is reported with its reason instead of text', async () => {
  const { host, agents, sessions, emit } = fakeHost()
  const queue = [
    step('1'.repeat(32), 'open', { model: { provider: 'magpie', model: 'm' } }),
    step('2'.repeat(32), 'ask', { round: 1, slots: [{ slot: 0, prompt: 'q1' }, { slot: 1, prompt: 'q2' }, { slot: 2, prompt: 'q3' }] }),
    step('3'.repeat(32), 'archive', { sessions: ['session-1', 'session-2', 'session-3'] }),
  ]
  const reported = []
  const client = {
    async fpPoll() { return { ok: true, step: queue.shift() ?? null } },
    async fpResult(result) { reported.push(result); return { ok: true } },
    async fpCatalog() { return { ok: true } },
    async fpControl() { return { ok: true, cancel: false } },
  }
  const watcher = setInterval(() => {
    for (const agent of agents.values()) {
      if (!agent.inbox.length) continue
      const message = agent.inbox.shift()
      const prompt = message.content[0].text
      queueMicrotask(() => {
        emit('session/event', { id: agent.id }, { type: 'turn/start', data: { turn: 1 } })
        if (prompt === 'q2') emit('session/event', { id: agent.id }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'upstream 503' } } } })
        else {
          emit('session/event', { id: agent.id }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '42' }] } } })
          emit('session/event', { id: agent.id }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
        }
      })
    }
  }, 5)
  try { await host.pump(client) } finally { clearInterval(watcher) }
  const ask = reported.find(r => r.kind === 'ask')
  const failed = ask.results.find(r => r.slot === 1)
  assert.equal(failed.ok, false)
  assert.match(failed.error, /503/)
  assert.equal(failed.text, '')
  assert.equal(ask.results.find(r => r.slot === 0).ok, true)
  assert.equal(sessions.size, 3)
})
