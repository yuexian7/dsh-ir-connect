/** Host-only loopback IR client. No prompt, headers or reply body is sent here. */
// Runtime status, heartbeat and tests all report the shipped manifest version.
import manifest from '../package.json' with { type: 'json' }
export const VERSION = manifest.version
import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { isBridgeToken, normalizeBaseUrl } from './protocol.js'

/** Read only a bounded regular file; IR's token path is not arbitrary input. */
async function readSmall(path) {
  const handle = await open(path, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 8192) throw new Error('bridge-info-invalid')
    const buffer = Buffer.alloc(8193)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > 8192) throw new Error('bridge-info-invalid')
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally { await handle.close() }
}

export async function discoverBridge(workspace, options = {}) {
  // Explicit info selection is authoritative: never fall back after its failure.
  let raw
  let infoPath
  if (typeof options.infoFile === 'string' && options.infoFile.trim()) {
    infoPath = resolve(options.infoFile.trim())
    raw = await readSmall(infoPath)
  } else {
    if (typeof workspace === 'string' && workspace.trim()) {
      infoPath = join(resolve(workspace), '.ir-bridge-info.json')
      try { raw = await readSmall(infoPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    if (raw === undefined) {
      infoPath = join(options.homeDir ?? homedir(), '.config', 'magpie', 'ir-bridge.json')
      raw = await readSmall(infoPath)
    }
  }
  const info = JSON.parse(raw)
  const url = normalizeBaseUrl(info.url)
  if (info.v !== 1 || !url || new URL(url).protocol !== 'http:' || new URL(url).hostname !== '127.0.0.1'
    || new URL(url).pathname !== '/' || !new URL(url).port) throw new Error('bridge-info-invalid')
  const token = info.token
  if (!isBridgeToken(token)) throw new Error('bridge-token-invalid')
  return { url, token, pid: info.pid, providerBaseURL: url + '/v1', infoPath }
}

/** Responses are bounded; malformed replies produce codes, not echoed text. */
export class BridgeClient {
  constructor(connection, options = {}) {
    this.connection = connection
    this.fetch = options.fetch ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? 4000
    this.lifetime = options.signal
    this.challenge = ''
    this.configRevision = ''
  }
  async call(path, body, signal, timeoutMs = this.timeoutMs) {
    const receiptPrefix = '/v1/receipt?requestId='
    const controlPrefix = '/v1/fp/control?jobId='
    const namePrefix = '/v1/provider-name?provider='
    const known = path === '/v1/health' || path === '/v1/config' || path === '/v1/defer' || path === '/v1/heartbeat' || path === '/v1/test'
      || path === '/v1/fp/poll' || path === '/v1/fp/result' || path === '/v1/fp/catalog'
      || (path.startsWith(namePrefix) && /^[A-Za-z0-9._%+-]{1,300}$/.test(path.slice(namePrefix.length)))
      || (path.startsWith(receiptPrefix) && /^[a-f0-9]{32}$/.test(path.slice(receiptPrefix.length)))
      || (path.startsWith(controlPrefix) && /^[a-f0-9]{32}$/.test(path.slice(controlPrefix.length)))
    if (!known) throw new Error('bridge-route-invalid')
    const signals = [AbortSignal.timeout(timeoutMs), this.lifetime, signal].filter(Boolean)
    const response = await this.fetch(this.connection.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + this.connection.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.any(signals),
    })
    if (!response.ok) { await response.body?.cancel(); throw new Error('bridge-http-' + response.status) }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('bridge-empty-response')
    let size = 0; const parts = []
    try {
      while (true) {
        const item = await reader.read()
        if (item.done) break
        size += item.value.byteLength
        if (size > 65536) throw new Error('bridge-response-too-large')
        parts.push(item.value)
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    let value
    try { value = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { throw new Error('bridge-invalid-json') }
    if (value?.ok !== true) throw new Error('bridge-refused')
    return value
  }
  health() { return this.call('/v1/health') }
  async config() { const value = await this.call('/v1/config'); this.configRevision = typeof value?.revision === 'string' ? value.revision : ''; return value }
  async heartbeat() { const value = await this.call('/v1/heartbeat', { peer: 'dsh-ir-connect', version: VERSION, ...(this.challenge ? { echo: this.challenge } : {}), ...(this.configRevision ? { configAck: this.configRevision } : {}) }); this.challenge = typeof value.challenge === 'string' ? value.challenge : ''; return value }
  async test() { const value = await this.call('/v1/test', { peer: 'dsh-ir-connect', version: VERSION, ...(this.challenge ? { echo: this.challenge } : {}) }); this.challenge = typeof value.challenge === 'string' ? value.challenge : ''; return value }
  receipt(id, signal) { return this.call('/v1/receipt?requestId=' + id, undefined, signal) }
  defer(receipt, signal) {
    const { requestId, sessionId, provider, model, source } = receipt
    // Do not retransmit IR reason text: it may contain upstream body content.
    return this.call('/v1/defer', { requestId, sessionId, provider, model, source }, signal)
  }
  fpPoll() { return this.call('/v1/fp/poll', { peer: 'dsh-ir-connect', version: VERSION }) }
  fpResult(result) { return this.call('/v1/fp/result', { peer: 'dsh-ir-connect', version: VERSION, ...result }, undefined, this.fpTimeoutMs ?? 60000) }
  fpProgress(result) { return this.call('/v1/fp/result', { peer: 'dsh-ir-connect', version: VERSION, ...result }) }
  fpCatalog(catalog) { return this.call('/v1/fp/catalog', { peer: 'dsh-ir-connect', version: VERSION, catalog }) }
  fpControl(jobId) { return this.call('/v1/fp/control?jobId=' + jobId) }
  async providerName(provider) {
    const id = String(provider || '')
    if (!id || id.length > 100) return ''
    const value = await this.call('/v1/provider-name?provider=' + encodeURIComponent(id))
    return typeof value?.name === 'string' ? value.name.slice(0, 100) : ''
  }
}

/** Checks are exact; a green connectivity lamp is never authorization. */
export function validateReceipt(envelope, expected, now) {
  const r = envelope?.receipt
  if (envelope?.ok !== true || r?.requestId !== expected.requestId || r.sessionId !== expected.sessionId) return { ok: false, code: 'receipt-identity-mismatch' }
  if (r.terminal !== true || r.eligible !== true || !['message', 'content'].includes(r.source)) return { ok: false, code: 'receipt-not-eligible' }
  if (typeof r.provider !== 'string' || !r.provider || r.provider.length > 200 || typeof r.model !== 'string' || !r.model || r.model.length > 200) return { ok: false, code: 'receipt-target-missing' }
  if (!Number.isFinite(r.expiresAt) || r.expiresAt <= now) return { ok: false, code: 'receipt-expired' }
  if (typeof r.reason !== 'string' || r.reason.length > 200 || !Number.isInteger(r.status) || r.status < 100 || r.status > 599) return { ok: false, code: 'receipt-invalid' }
  return { ok: true, receipt: r }
}
export function validateAck(ack, receipt, now) {
  if (ack?.ok !== true || ack.applied !== true || ack.requestId !== receipt.requestId || ack.sessionId !== receipt.sessionId
    || ack.provider !== receipt.provider || ack.model !== receipt.model) return { ok: false, code: 'defer-not-proven' }
  if (typeof ack.revision !== 'string' || !ack.revision || !Number.isFinite(ack.until) || ack.until <= now) return { ok: false, code: 'defer-expired' }
  return { ok: true }
}
