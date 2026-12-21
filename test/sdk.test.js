import test from 'node:test'
import assert from 'node:assert/strict'
import { localCarrier } from './helpers/desktop-carrier.js'
import { isAgentLoopRequest, markAgentLoopRequest, createUserMessage } from '@deepseek-ai/dsh-llm'
import { apply } from '../index.js'

test('the real SDK exposes the two capabilities the plugin relies on', () => {
  const plain = { provider: 'magpie', model: 'auto', sessionId: 's-1', messages: [], tools: [] }
  assert.equal(isAgentLoopRequest(plain), false)
  assert.equal(isAgentLoopRequest(markAgentLoopRequest(plain)), true)
  const message = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'ir-connect' } })
  assert.equal(message.role, 'user')
  assert.equal(Object.isFrozen(message), true)
  assert.match(message.id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(message.content, [{ type: 'text', text: '继续' }])
})

test('the host plugin mounts with the real SDK module and sends nothing while disabled', async () => {
  const routes = new Map()
  const ctx = {
    on: () => () => {},
    effect: (fn) => { const off = fn(); return () => typeof off === 'function' && off() },
    agents: { get: () => undefined },
    ...localCarrier(routes),
  }
  const engine = await apply(ctx, { ephemeral: true, discover: async () => { throw new Error('offline-test') }, settings: { enabled: false } })
  assert.equal(engine.settings.enabled, false)
  assert.equal(engine.sent, undefined)
  assert.equal(routes.size, 2)
  await engine.dispose()
})
