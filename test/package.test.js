import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

const pkg = JSON.parse(await readFile('package.json', 'utf8'))

test('the package is a native DSH bundle at 0.3.1', () => {
  assert.equal(pkg.name, 'dsh-upstream-auto-continue')
  assert.equal(pkg.version, '0.3.1')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.bundle.listedByDefault, false)
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'), true)
  assert.equal(pkg.dependencies, undefined)
})

test('every shipped file exists and the patch names this plugin', async () => {
  for (const path of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'README.md', 'docs/PROTOCOL.md']) {
    await assert.doesNotReject(stat(path), path)
  }
  const patch = await readFile('cordis.patch.yml', 'utf8')
  assert.match(patch, /id: upstream-auto-continue/)
  assert.match(patch, /name: 'dsh-upstream-auto-continue'/)
})

test('the plugin exports the native Cordis surface', async () => {
  const module = await import('../index.js')
  assert.equal(module.name, 'upstream-auto-continue')
  assert.deepEqual(module.inject, ['agents', 'llm', 'webServer', 'connection', 'connection.authentication'])
  assert.equal(typeof module.apply, 'function')
})

test('the build gate parses every shipped module', () => {
  const result = spawnSync(process.execPath, ['scripts/build.mjs'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})
