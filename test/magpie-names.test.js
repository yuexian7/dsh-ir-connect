import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMagpieNames, providerDisplayName } from '../lib/magpie-names.js'

test('provider display names come from Magpie configuration, not a hardcoded map', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-names-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'plugin-providers.json'), JSON.stringify([{ id: 'loomy', name: 'Loomy（讯飞）' }, { id: 'minimax', name: 'MiniMax' }]))
  await writeFile(join(dir, 'providers.json'), JSON.stringify({ providers: [{ id: 'builtin', name: '内置供应商' }, { id: 'unknown' }] }))
  const names = createMagpieNames({ dirs: [dir] })
  assert.equal(await names.nameOf('loomy'), 'Loomy（讯飞）')
  assert.equal(await names.nameOf('minimax-plugin'), 'MiniMax')
  assert.equal(await names.nameOf('builtin'), '内置供应商')
  assert.equal(await names.nameOf('unknown'), '')
  assert.equal(await names.nameOf('nobody'), '')
  assert.equal(providerDisplayName('loomy', { providers: [] }, [{ id: 'loomy', name: 'Loomy（讯飞）' }]), 'Loomy（讯飞）')
})

test('a missing Magpie configuration is not an error', async () => {
  const names = createMagpieNames({ dirs: [join(tmpdir(), 'magpie-names-missing-' + process.pid)] })
  assert.equal(await names.nameOf('loomy'), '')
})
