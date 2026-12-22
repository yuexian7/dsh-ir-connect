import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The cross test needs the IR checkout next door. After moving the DIC repo the
// relative location may change, so look in a few known spots and let IR_REPO override.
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
import { FingerprintHost } from '../lib/fp.js'

// The real IR bridge service and the real DIC fingerprint host, wired through
// the loopback HTTP endpoints. No DSH, no model request, no network.
function serviceHarness() {
  const calls = []
  const detector = { analyze: (outputs) => ({ decision: 'scored', used_outputs: outputs.length, results: [{ model: 'fixture', display_name: 'Fixture', score: 1, probability: 1 }] }) }
  const service = createBridgeService({ pluginDir: process.cwd(), port: 0, version: 'test', detectorLoader: async () => ({ detector, builtAt: 1 }) })
  return { service, calls }
}

test('the IR bridge drives a DIC fingerprint job from open to archive', async (t) => {
  if (!createBridgeService) return t.skip('IR checkout not found (set IR_REPO)')
  const { service } = serviceHarness()
  const info = await service.start()
  const token = info.token
  const post = async (path, body) => {
    const res = await fetch(info.url + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return res.json()
  }
  const get = async (path) => {
    const res = await fetch(info.url + path, { headers: { authorization: 'Bearer ' + token } })
    return res.json()
  }
  try {
    const started = await post('/v1/fp/start', { token: 42, model: { provider: 'magpie', model: 'group/ir-all', label: 'IR 全能', reasoningEffort: 'high' }, rounds: 1 })
    assert.equal(started.ok, true)
    assert.equal(started.job.phase, 'running')

    // DIC polls for a step and executes it.
    const step = (await post('/v1/fp/poll', { peer: 'dsh-ir-connect' })).step
    assert.equal(step.kind, 'open')
    assert.equal(step.model.reasoningEffort, 'high')
    await post('/v1/fp/result', { peer: 'dsh-ir-connect', kind: 'open', stepId: step.id, jobId: step.jobId, ok: true, sessions: ['s1', 's2', 's3'] })

    const ask = (await post('/v1/fp/poll', { peer: 'dsh-ir-connect' })).step
    assert.equal(ask.kind, 'ask')
    assert.equal(ask.slots.length, 3)
    assert.ok(ask.slots.every(s => typeof s.prompt === 'string' && s.prompt.length > 0))
    await post('/v1/fp/result', { peer: 'dsh-ir-connect', kind: 'ask', stepId: ask.id, jobId: ask.jobId, ok: true, results: [
      { slot: 0, ok: true, text: '1 2 3', ms: 5 }, { slot: 1, ok: true, text: '4 5', ms: 6 }, { slot: 2, ok: false, error: 'boom', ms: 7 },
    ] })

    const archive = (await post('/v1/fp/poll', { peer: 'dsh-ir-connect' })).step
    assert.equal(archive.kind, 'archive')
    assert.deepEqual(archive.sessions, ['s1', 's2', 's3'])
    await post('/v1/fp/result', { peer: 'dsh-ir-connect', kind: 'archive', stepId: archive.id, jobId: archive.jobId, ok: true, archived: ['s1', 's2', 's3'], failed: [] })

    const status = await get('/v1/fp/status?token=42')
    assert.equal(status.job.phase, 'done')
    assert.equal(status.job.archive.state, 'done')
    // The prompt and the answer never share a field.
    const row = status.job.dialogue.find(r => r.round === 1 && r.slot === 0)
    assert.ok(row.prompt)
    assert.equal(typeof row.answer, 'string')
    assert.equal(row.answer, '1 2 3')
    const failed = status.job.dialogue.find(r => r.round === 1 && r.slot === 2)
    assert.equal(failed.ok, false)
    assert.match(failed.error, /boom/)
    assert.equal(failed.answer, '', 'a failed sample keeps no answer text')
  } finally { await service.stop() }
})

test('an unknown peer cannot poll or report a fingerprint step', async (t) => {
  if (!createBridgeService) return t.skip('IR checkout not found (set IR_REPO)')
  const { service } = serviceHarness()
  const info = await service.start()
  const post = async (path, body) => {
    const res = await fetch(info.url + path, { method: 'POST', headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  try {
    const poll = await post('/v1/fp/poll', { peer: 'someone-else' })
    assert.equal(poll.status, 400)
    const report = await post('/v1/fp/result', { peer: 'someone-else', kind: 'open', stepId: 'a'.repeat(32), jobId: 'b'.repeat(32), ok: true })
    assert.equal(report.status, 400)
  } finally { await service.stop() }
})
