import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMagpieHeaders, observeMagpieResponses, magpieOrigin } from '../lib/magpie-observe.js'

const header = (map) => (name) => map[name.toLowerCase()] ?? null

test('reads the provider and served leaf model from Magpie response headers', () => {
  assert.deepEqual(parseMagpieHeaders(header({ 'x-magpie-model': 'loomy/deepseek-v4.1-flash-1214', 'x-magpie-provider': 'loomy' })), { provider: 'loomy', model: 'deepseek-v4.1-flash-1214' })
  assert.deepEqual(parseMagpieHeaders(header({ 'x-magpie-model': 'deepseek-v4.1-flash-1214', 'x-magpie-provider': 'loomy' })), { provider: 'loomy', model: 'deepseek-v4.1-flash-1214' })
  assert.deepEqual(parseMagpieHeaders(header({ 'x-magpie-model': 'loomy/deepseek-v4.1-flash-1214' })), { provider: 'loomy', model: 'deepseek-v4.1-flash-1214' })
})

test('rejects missing, oversized or route-group values', () => {
  assert.equal(parseMagpieHeaders(header({})), null)
  assert.equal(parseMagpieHeaders(header({ 'x-magpie-model': 'group/general', 'x-magpie-provider': 'magpie' })), null)
  assert.equal(parseMagpieHeaders(header({ 'x-magpie-model': 'x'.repeat(301), 'x-magpie-provider': 'p' })), null)
  assert.equal(parseMagpieHeaders(header({ 'x-magpie-model': 'p/m', 'x-magpie-provider': 'p'.repeat(101) })), null)
  assert.equal(parseMagpieHeaders(() => { throw new Error('bad') }), null)
})

test('observes only responses carrying Magpie headers and never consumes the body', async (t) => {
  const original = globalThis.fetch
  let reply = { 'content-type': 'application/json', 'x-magpie-model': 'loomy/deepseek-v4.1-flash-1214', 'x-magpie-provider': 'loomy' }
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { headers: reply })
  const seen = []
  const dispose = observeMagpieResponses((url, headers) => seen.push([url, headers.get('x-magpie-model'), headers.get('x-magpie-provider')]))
  t.after(() => { dispose(); globalThis.fetch = original })
  const response = await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.deepEqual(seen, [['http://127.0.0.1:3425/v1/chat/completions', 'loomy/deepseek-v4.1-flash-1214', 'loomy']])
  reply = { 'content-type': 'application/json' }
  const other = await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', { method: 'POST' })
  assert.equal(other.status, 200)
  assert.equal(seen.length, 1)
})

test('disposing restores the wrapped fetch and stops observing', async () => {
  const original = globalThis.fetch
  const fake = async () => new Response('{}', { headers: { 'x-magpie-model': 'p/m' } })
  globalThis.fetch = fake
  const seen = []
  const dispose = observeMagpieResponses(() => seen.push(1))
  assert.notEqual(globalThis.fetch, fake)
  await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions')
  dispose()
  assert.equal(globalThis.fetch, fake)
  await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions')
  assert.equal(seen.length, 1)
  globalThis.fetch = original
})

test('extracts origins only for absolute URLs', () => {
  assert.equal(magpieOrigin('http://127.0.0.1:3425/v1/chat/completions'), 'http://127.0.0.1:3425')
  assert.equal(magpieOrigin('not a url'), '')
  assert.equal(magpieOrigin(undefined), '')
})
