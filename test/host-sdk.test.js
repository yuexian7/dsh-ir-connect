import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadHostSdk } from '../lib/host-sdk.js'

async function fixtureHost() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-host-sdk-'))
  const host = join(root, 'dsh')
  const sdk = join(host, 'node_modules', '@deepseek-ai', 'dsh-llm')
  await mkdir(sdk, { recursive: true })
  await writeFile(join(host, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.1', type: 'module' }))
  await writeFile(join(sdk, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', version: 'fixture', type: 'module', exports: './index.js' }))
  await writeFile(join(sdk, 'index.js'), 'export const fixture = "host-sdk"\n')
  return { root, host, sdk }
}

test('the SDK is resolved from the Host package, never from a plugin dependency', async () => {
  const { host } = await fixtureHost()
  const loaded = await loadHostSdk({ DSH_INSTALL_DIR: host }, [])
  assert.equal(loaded.fixture, 'host-sdk')
})

test('a non-Host anchor is refused instead of loading an arbitrary SDK copy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-host-wrong-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'not-dsh' }))
  await assert.rejects(() => loadHostSdk({ DSH_INSTALL_DIR: root }, []), /DSH 宿主/)
})

test('the Host is also found from a host runtime argv path when the env anchor is absent', async () => {
  const { host } = await fixtureHost()
  const entry = join(host, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
  await mkdir(join(entry, '..'), { recursive: true })
  await writeFile(entry, '')
  const loaded = await loadHostSdk({}, [process.execPath, entry])
  assert.equal(loaded.fixture, 'host-sdk')
})
