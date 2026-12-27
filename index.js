/** Native DSH/Cordis plugin entry; never installs or edits DSH/IR configuration. */
import { isAbsolute, join } from 'node:path'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { ContinueEngine } from './lib/engine.js'
import { FingerprintHost } from './lib/fp.js'
import { defaultOutboxPath } from './lib/outbox.js'

export const name = 'ir-connect'
export const inject = ['agents', 'llm', 'webServer', 'connection', 'connection:authentication']
const API = '/_dsh/ir-connect'
const stateDir = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'ir-connect')
// IR publishes discovery beside Magpie configuration; no source workspace is needed.
const defaults = () => ({ enabled: false, infoFile: '' })

// Loop request identity lives in a module-local WeakSet. A profile dependency
// of the same version is still a different instance from the Host SDK.
async function loadSdk() {
  const dir = process.env.DSH_INSTALL_DIR
  if (dir && isAbsolute(dir) && existsSync(join(dir, 'package.json'))) {
    const host = createRequire(join(dir, 'package.json'))
    if (host('./package.json').name === '@deepseek-ai/dsh') {
      return import(pathToFileURL(host.resolve('@deepseek-ai/dsh-llm')).href)
    }
  }
  return import('@deepseek-ai/dsh-llm')
}

/** Dependency can be injected by offline tests; real mounts use the actual SDK. */
export async function apply(ctx, config = {}) {
  const sdk = config.sdk ?? await loadSdk()
  if (typeof sdk.isAgentLoopRequest !== 'function' || typeof sdk.createUserMessage !== 'function') throw new Error('DSH SDK 缺少 isAgentLoopRequest / createUserMessage，请使用受支持的 DSH 版本')
  let settings = defaults()
  if (!config.ephemeral) {
    try { const stored = JSON.parse(await readFile(join(stateDir(), 'settings.json'), 'utf8')); settings = { ...settings, enabled: stored.enabled === true, ...(typeof stored.infoFile === 'string' ? { infoFile: stored.infoFile } : {}) } } catch {}
  }
  // 结果投递箱落盘：插件重载/重启后，桥接服务崩溃期间没送出去的结果仍然能补发。
  // ephemeral（离线测试与临时实例）不落盘，避免污染真实状态目录。
  const outboxPath = config.fp?.outboxPath ?? (config.ephemeral ? null : defaultOutboxPath())
  const fp = new FingerprintHost(ctx, { sdk, ...(config.fp ?? {}), outboxPath, disabled: config.fingerprint === false })
  const engine = new ContinueEngine(ctx, { ...config, sdk, fp, settings: { ...settings, ...config.settings } })
  const owned = []
  ctx.effect(() => () => engine.dispose(), 'ir-connect:lifecycle')
  engine.start()
  const send = (res, status, value) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify(value))
  }
  // Desktop rejects non-app Origins itself, then strips Origin and forwards its own
  // signed Host session. Never trust an absent Origin alone: use DSH admission for
  // both carriers, with the same local socket, authority and authenticated-owner boundary.
  // Desktop owns a distinct authenticated Peer, not Connection.browserPeer.
  const rejection = (req, mutate) => {
    try {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return 403
      const expected = new URL(ctx.webServer.getOrigin())
      if (req.headers.host !== expected.host || (req.headers.origin !== undefined && req.headers.origin !== expected.origin)) return 403
      if (Object.keys(req.headers).some(key => /^(?:forwarded$|via$|x-forwarded-|x-real-ip$)/i.test(key))) return 403
      const site = req.headers['sec-fetch-site']
      if (site === 'cross-site') return 403
      const admission = ctx.connection.admit(req)
      if (!admission.peer) return admission.rejection === 401 ? 401 : 403
      if (admission.peer.principal.kind !== 'owner' || typeof admission.peer.id !== 'string') return 403
      if (mutate && (req.headers['x-dsh-uac-action'] !== '1' || String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json')) return 403
      return 0
    } catch { return 403 }
  }
  const register = (path, handler) => owned.push(ctx.webServer.register({ kind: 'exact', path: API + path, handler }))
  register('/status', (req, res) => {
    const denied = rejection(req, false)
    if (denied) return send(res, denied, { ok: false, error: 'not-admitted' })
    if (req.method !== 'GET') return send(res, 405, { ok: false })
    return send(res, 200, { ok: true, ...engine.status() })
  })
  let mutating = false
  register('/action', async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    const denied = rejection(req, true)
    if (denied) return send(res, denied, { ok: false, error: 'not-admitted' })
    if (mutating) return send(res, 409, { ok:false, error:'action-in-progress' })
    mutating = true
    try {
      let size = 0; const chunks = []
      for await (const chunk of req) { size += chunk.length; if (size > 4096) throw new Error('body-limit'); chunks.push(chunk) }
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (body.action === 'test') {
        const settings = engine.settings
        const verified = await engine.connect(true); const status = engine.status()
        if (engine.closed || engine.settings !== settings || status.lastTest?.ok !== verified) return send(res, 409, { ok:false, error:'test-interrupted' })
        return send(res, 200, { ok:true, ...status })
      }
      if (body.action !== 'settings' || typeof body.enabled !== 'boolean') throw new Error('invalid-settings')
      if (body.infoFile !== undefined && (typeof body.infoFile !== 'string' || body.infoFile.length > 1500)) throw new Error('invalid-settings')
      // Changes invalidate every pending handshake before persistence is attempted.
      for (const slot of engine.sessions.values()) { slot.state.revision++; slot.resume = null }
      const next = { enabled: body.enabled, infoFile: (body.infoFile ?? engine.settings.infoFile ?? '').trim() }
      if (!config.ephemeral) {
        await mkdir(stateDir(), { recursive: true })
        const path = join(stateDir(), 'settings.json'); const temp = path + '.' + process.pid + '.tmp'
        await writeFile(temp, JSON.stringify(next), { mode: 0o600 }); await rename(temp, path)
      }
      if (engine.settings.infoFile !== next.infoFile) engine.resetLink()
      engine.settings = next
      await engine.connect()
      return send(res, 200, { ok: true, ...engine.status() })
    } catch { return send(res, 400, { ok: false, error: 'operation-rejected' }) }
    finally { mutating = false }
  })
  ctx.effect(() => () => { for (const off of owned) off() }, 'ir-connect:routes')
  // Cordis validates the resolved value of apply() as an effect. A plain object
  // is not a valid effect, so real mounts must resolve to undefined; only the
  // ephemeral test harness asks for the engine handle.
  if (config.ephemeral) return engine
}
