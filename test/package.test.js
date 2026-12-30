import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

const pkg = JSON.parse(await readFile('package.json', 'utf8'))

test('the package is a native DSH bundle at 0.7.3 with no runtime dependencies', () => {
  assert.equal(pkg.name, 'dsh-ir-connect')
  assert.equal(pkg.version, '0.7.3')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.bundle.listedByDefault, false)
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'), true)
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  // DSH supplies the Host SDK. Installing a second copy changes the loop-request
  // WeakSet identity and makes every upgrade rebuild the whole profile tree.
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    assert.equal(pkg[field], undefined, field + ' must stay empty: the Host provides these packages')
  }
  for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-error', '@deepseek-ai/dsh-llm']) {
    assert.ok(pkg.devDependencies[name], 'development test dependency missing: ' + name)
  }
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(pkg.scripts?.[hook], undefined, 'install lifecycle hook must not run: ' + hook)
  }
})

test('runtime modules import only Node builtins and local files', async () => {
  const files = ['index.js', 'client.js', ...(await readdir('lib')).filter(name => name.endsWith('.js')).map(name => 'lib/' + name)]
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    const specs = [
      ...source.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?from\s+)?['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map(match => match[1])
    for (const spec of specs) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('.'), file + ' has a runtime package import: ' + spec)
    }
  }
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
