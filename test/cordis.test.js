import test from 'node:test'
import assert from 'node:assert/strict'
import { localCarrier } from './helpers/desktop-carrier.js'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.js'

const sdk = {
  isAgentLoopRequest: () => false,
  createUserMessage: () => ({ id: 'm', role: 'user', content: [], source: { kind: 'user' } }),
}

test('a real Cordis host accepts the plugin apply() result', async (t) => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'uac-cordis-'))
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })

  const routes = new Map()
  const root = new Context()
  root.provide('agents', { get: () => undefined })
  root.provide('llm', {})
  const { webServer, connection } = localCarrier(routes)
  root.provide('webServer', webServer)
  root.provide('connection', connection)
  root.provide('connection:authentication', {})

  const fiber = root.plugin(plugin, { sdk, discover: async () => { throw new Error('offline-test') }, settings: { enabled: false } })
  await fiber
  // FiberState.ACTIVE: await fiber rethrows any startup error, including "Invalid effect".
  assert.equal(fiber.state, 2)
  assert.deepEqual([...routes.keys()].sort(), ['/_dsh/ir-connect/action', '/_dsh/ir-connect/model', '/_dsh/ir-connect/status'])
  await fiber.dispose()
})
