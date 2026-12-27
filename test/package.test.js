import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

const pkg = JSON.parse(await readFile('package.json', 'utf8'))

test('the package is a native DSH bundle at 0.7.0', () => {
  assert.equal(pkg.name, 'dsh-ir-connect')
  assert.equal(pkg.version, '0.7.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.bundle.listedByDefault, false)
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'), true)
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  assert.equal(pkg.dependencies['@deepseek-ai/dsh-llm'], '0.4.0-rc.1')
  assert.ok(pkg.dependencies['@deepseek-ai/cordis'] && pkg.dependencies['@deepseek-ai/dsh-error'], 'SDK 的必需 peer 也要能随包解析')
  assert.equal(pkg.peerDependencies, undefined, 'SDK 必须由运行时 dependencies 安装，不能只声明 peer')
})

test('every shipped file exists and the patch names this plugin', async () => {
  for (const path of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'README.md', 'docs/PROTOCOL.md']) {
    await assert.doesNotReject(stat(path), path)
  }
  const patch = await readFile('cordis.patch.yml', 'utf8')
  assert.match(patch, /id: ir-connect/)
  assert.match(patch, /name: 'dsh-ir-connect'/)
})

test('the plugin exports the native Cordis surface', async () => {
  const module = await import('../index.js')
  assert.equal(module.name, 'ir-connect')
  assert.deepEqual(module.inject, ['agents', 'llm', 'webServer', 'connection', 'connection:authentication'])
  assert.equal(typeof module.apply, 'function')
})

test('the build gate parses every shipped module', () => {
  const result = spawnSync(process.execPath, ['scripts/build.mjs'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})
