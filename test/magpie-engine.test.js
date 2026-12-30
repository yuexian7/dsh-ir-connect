import test from 'node:test'
import assert from 'node:assert/strict'
import { harness } from './helpers/harness.js'

const headers = {
  'content-type': 'application/json',
  'x-magpie-model': 'loomy/deepseek-v4.1-flash-1214',
  'x-magpie-provider': 'loomy',
}

test('a direct Magpie response records the actual served provider/model for that session', async (t) => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { headers })
  const h = harness({ magpieNames: { nameOf: async () => 'Loomy（讯飞）' } })
  t.after(() => { h.engine.dispose(); globalThis.fetch = original })
  const slot = h.engine.state(h.agent('s-1'))
  await h.engine.calls.run({ slot, provider: 'magpie', model: 'group/general' }, async () => {
    // DSH calls Magpie directly at 3425; the response carries Magpie's own served leaf.
    const response = await fetch('http://127.0.0.1:3425/v1/chat/completions', { method: 'POST' })
    assert.equal(response.status, 200)
  })
  for (let i = 0; i < 100 && !h.engine.actualModel('s-1')?.providerName; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual({ ...h.engine.actualModel('s-1'), at: 0 }, { sessionId: 's-1', provider: 'loomy', providerName: 'Loomy（讯飞）', model: 'deepseek-v4.1-flash-1214', at: 0 })
})

test('an older IR snapshot never overwrites the observed reply and link loss keeps it', async (t) => {
  const h = harness({ magpieNames: { nameOf: async () => 'X' } })
  t.after(() => h.engine.dispose())
  h.engine.recordActualModel('s-1', { provider: 'loomy', model: 'served' }, 'response')
  const observed = h.engine.actualModel('s-1')
  h.engine.absorbActualModels([{ sessionId: 's-1', provider: 'group', model: 'older', at: observed.at - 1000 }])
  assert.equal(h.engine.actualModel('s-1').model, 'served')
  h.engine.resetLink()
  assert.equal(h.engine.actualModel('s-1').model, 'served')
  h.engine.absorbActualModels([{ sessionId: 's-2', provider: 'google', providerName: 'Google', model: 'gemini', at: observed.at + 1000 }])
  assert.equal(h.engine.actualModel('s-2').model, 'gemini')
  h.engine.resetLink()
  assert.equal(h.engine.actualModel('s-2'), null)
})
