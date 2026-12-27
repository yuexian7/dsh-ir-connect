/** Proves the shipped package installs without network or a dependency tree and loads through the Host SDK. */
import { mkdtemp, mkdir, writeFile, readFile, copyFile, constants, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { localCarrier } from '../test/helpers/desktop-carrier.js'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'

// Run npm through this Node binary: no shell, so arguments stay data on Windows.
const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
if (!existsSync(npmCli)) throw new Error('npm-cli.js not found beside the running node: ' + npmCli)
const run = (command, args, cwd, env = process.env) => {
  const result = command === 'npm'
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', env })
    : spawnSync(command, args, { cwd, encoding: 'utf8', env })
  if (result.status !== 0) throw new Error(command + ' ' + args.join(' ') + ' failed: ' + (result.stderr || result.stdout || result.error?.message))
  return result.stdout
}

const root = resolve('.')
const source = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const forbiddenFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']
const hasEntries = value => Array.isArray(value) ? value.length > 0 : value != null && typeof value === 'object' && Object.keys(value).length > 0
for (const field of forbiddenFields) {
  if (hasEntries(source[field])) throw new Error('published package must not declare ' + field + ': the Host supplies the SDK')
}

const staging = await mkdtemp(join(tmpdir(), 'uac-pack-'))
const packed = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', staging], root))
const files = packed[0].files.map(entry => entry.path)
for (const required of ['index.js', 'client.js', 'cordis.patch.yml', 'lib/engine.js', 'lib/bridge.js', 'lib/host-sdk.js', 'docs/PROTOCOL.md', 'README.md', 'locale/zh.json']) {
  if (!files.includes(required)) throw new Error('tarball is missing ' + required)
}
if (files.some(path => path.endsWith('.test.js') || path.startsWith('node_modules/') || path.startsWith('dist/') || path.includes('.ir-bridge'))) throw new Error('tarball contains development/private artifacts')
const tarball = join(staging, packed[0].filename)

const project = await mkdtemp(join(tmpdir(), 'uac-install-'))
await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'uac-install-check', private: true, type: 'module' }))
const emptyCache = join(project, '.npm-cache')
await mkdir(emptyCache, { recursive: true })
const offlineEnv = { ...process.env, npm_config_cache: emptyCache, npm_config_offline: 'true' }
try {
  run('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', '--legacy-peer-deps', tarball], project, offlineEnv)
} catch (error) {
  throw new Error('offline install failed: the package must install without a dependency tree or network: ' + error.message)
}
const offlineInstall = true

const installed = join(project, 'node_modules', 'dsh-ir-connect')
const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
if (manifest.version !== source.version || manifest.dsh.bundle.patch !== './cordis.patch.yml') throw new Error('installed manifest is wrong')
for (const field of forbiddenFields) {
  if (hasEntries(manifest[field])) throw new Error('installed package declares ' + field)
}
if (existsSync(join(installed, 'node_modules'))) throw new Error('installed package has a nested node_modules')
const installedEntries = (await readdir(join(project, 'node_modules'))).filter(name => name !== 'dsh-ir-connect' && !name.startsWith('.'))
if (installedEntries.length > 0) throw new Error('installing the plugin added external packages: ' + installedEntries.join(', '))

for (const path of files) {
  if (!(await readFile(join(installed, path))).equals(await readFile(join(root, path)))) throw new Error('installed payload differs: ' + path)
}
const bridge = await import(pathToFileURL(join(installed, 'lib', 'bridge.js')).href)
const engineModule = await import(pathToFileURL(join(installed, 'lib', 'engine.js')).href)
const hostSdkModule = await import(pathToFileURL(join(installed, 'lib', 'host-sdk.js')).href)
if (typeof bridge.BridgeClient !== 'function' || typeof bridge.discoverBridge !== 'function' || typeof engineModule.ContinueEngine !== 'function') throw new Error('installed integration exports missing')
if (typeof hostSdkModule.loadHostSdk !== 'function') throw new Error('installed Host SDK loader missing')

let clientDefinition
runInNewContext(await readFile(join(installed, 'client.js'), 'utf8'), { window: { __ModuleLoader__: { load: value => { clientDefinition = value } } } })
if (clientDefinition?.id !== 'dsh-ir-connect' || typeof clientDefinition.factory !== 'function') throw new Error('installed client module invalid')
const module = await import(pathToFileURL(join(installed, 'index.js')).href)
if (module.name !== 'ir-connect' || typeof module.apply !== 'function') throw new Error('installed entry does not export the Cordis plugin')

// A package-local copy is exactly what broke Host request identity. Prove the
// installed package resolves the SDK from a Host-shaped directory instead.
const fixtureHost = join(project, 'fixture-host')
const fixtureSdk = join(fixtureHost, 'node_modules', '@deepseek-ai', 'dsh-llm')
await mkdir(fixtureSdk, { recursive: true })
await writeFile(join(fixtureHost, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-fixture', type: 'module' }))
await writeFile(join(fixtureSdk, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', version: '0.4.0-fixture', type: 'module', exports: './index.js' }))
await writeFile(join(fixtureSdk, 'index.js'), "export const isAgentLoopRequest = () => false\nexport const createUserMessage = ({ content }) => ({ id: 'fixture', role: 'user', content })\n")
const fixture = await hostSdkModule.loadHostSdk({ DSH_INSTALL_DIR: fixtureHost }, [])
if (typeof fixture.isAgentLoopRequest !== 'function' || typeof fixture.createUserMessage !== 'function') throw new Error('installed package did not resolve the Host SDK from DSH_INSTALL_DIR')

const sdk = await import('@deepseek-ai/dsh-llm')
if (typeof sdk.isAgentLoopRequest !== 'function' || typeof sdk.markAgentLoopRequest !== 'function' || typeof sdk.createUserMessage !== 'function') throw new Error('the development SDK fixture is incomplete')
if (!sdk.isAgentLoopRequest(sdk.markAgentLoopRequest({})) || sdk.isAgentLoopRequest({})) { throw new Error('the real SDK loop-request marker is broken') }

const { Context } = await import('@deepseek-ai/cordis')
const routes = new Map()
const contextRoot = new Context()
contextRoot.provide('agents', { get: () => undefined })
contextRoot.provide('llm', {})
const carrier = localCarrier(routes)
contextRoot.provide('webServer', carrier.webServer)
contextRoot.provide('connection', carrier.connection)
contextRoot.provide('connection:authentication', {})
const previousHome = process.env.DSH_HOME
const previousInstallDir = process.env.DSH_INSTALL_DIR
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'uac-verify-home-'))
process.env.DSH_INSTALL_DIR = fixtureHost
let fiber
let registeredRoutes = []
try {
  // Mount the installed entry without config.sdk: it must find the Host SDK by itself.
  fiber = contextRoot.plugin(module, { discover: async () => { throw new Error('offline-check') }, settings: { enabled: false } })
  await fiber
  if (fiber.state !== 2) throw new Error('installed plugin is not ACTIVE') // FiberState.ACTIVE
  const base = './_dsh/ir-connect'
  const status = await carrier.desktopFetch(base + '/status')
  if (status.status !== 200 || (await status.json()).version !== manifest.version) throw new Error('installed Desktop status route did not answer')
  const action = body => carrier.desktopFetch(base + '/action', { method: 'POST', headers: { origin: 'dsh-app://app', 'content-type': 'application/json', 'x-dsh-uac-action': '1' }, body: JSON.stringify(body) })
  const saved = await action({ action: 'settings', enabled: false, infoFile: 'IR-fixture.json' })
  if (saved.status !== 200 || (await saved.json()).infoFile !== 'IR-fixture.json') throw new Error('installed settings action was not reachable')
  const tested = await action({ action: 'test' })
  if (tested.status !== 200 || (await tested.json()).lastTest?.ok !== false) throw new Error('installed test action did not return the offline failure')
  if ((await carrier.http('/_dsh/ir-connect/status')).status !== 401) throw new Error('unauthenticated direct read was not rejected')
  registeredRoutes = [...routes.keys()].sort()
} finally {
  if (fiber) await fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousInstallDir === undefined) delete process.env.DSH_INSTALL_DIR
  else process.env.DSH_INSTALL_DIR = previousInstallDir
}

const sha256 = createHash('sha256').update(await readFile(tarball)).digest('hex')
const report = {
  ok: true,
  tarball: packed[0].filename,
  sha256,
  bytes: packed[0].size,
  files: files.length,
  installed: true,
  offlineInstall,
  zeroRuntimeDependencies: true,
  hostSdkResolution: true,
  payloadMatchesSource: true,
  clientModule: true,
  integrationExports: true,
  routes: registeredRoutes,
  realSdk: true,
  realCordis: true,
  desktopEquivalent: true,
  unauthenticatedRefused: true,
}
if (process.argv.includes('--release')) {
  const selected = process.argv.find(arg => arg.startsWith('--release-dir='))?.slice('--release-dir='.length) ?? 'dist/' + manifest.version + '-desktop'
  const output = resolve(root, selected)
  if (output !== join(root, 'dist') && !output.startsWith(join(root, 'dist') + (process.platform === 'win32' ? '\\' : '/'))) throw new Error('release output must stay inside project dist')
  await mkdir(output, { recursive: true })
  const asset = join(output, packed[0].filename)
  // A release asset is immutable: never silently overwrite a prior build.
  await copyFile(tarball, asset, constants.COPYFILE_EXCL)
  await writeFile(asset + '.sha256', sha256 + '  ' + packed[0].filename + '\n', { flag: 'wx' })
  await writeFile(join(output, 'verification.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  report.asset = asset
}
console.log(JSON.stringify(report, null, 2))
