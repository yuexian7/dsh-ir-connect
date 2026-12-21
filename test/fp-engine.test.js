import test from 'node:test'
import assert from 'node:assert/strict'
import { harness } from './helpers/harness.js'

test('the engine pumps IR fingerprint steps after every heartbeat', async () => {
  const h = harness()
  const pumped = []
  h.engine.fp = {
    owns: () => false,
    status: () => ({ active: false }),
    pump: async (client) => { pumped.push(client); return undefined },
  }
  await h.engine.connect()
  assert.equal(pumped.length, 1)
  assert.ok(pumped[0], 'the pump receives the live bridge client')
  h.engine.dispose()
})

test('a fingerprint session is never continued as an upstream error', async () => {
  const h = harness()
  h.engine.fp = { owns: (id) => id === 's-fp', status: () => ({ active: false }), pump: async () => undefined }
  assert.equal(h.engine.state({ id: 's-fp' }), undefined)
  assert.ok(h.engine.state({ id: 's-1' }), 'other sessions keep their slot')
  h.engine.dispose()
})

