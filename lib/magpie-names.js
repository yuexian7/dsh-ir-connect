/** Provider display names from Magpie's own configuration. Never a hardcoded map. */
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

const TTL = 60_000
const MAX_FILE = 8 * 1024 * 1024

async function boundedJson(file) {
  let handle
  try {
    handle = await open(file, 'r')
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_FILE) return null
    const buffer = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > MAX_FILE) return null
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))
  } catch { return null }
  finally { await handle?.close().catch(() => {}) }
}

// Same derivation as IR's provider-names: plugin provider name first, then the
// builtin-providers name, then the raw id.
export function providerDisplayName(id, providersJson, pluginProviders) {
  const pid = String(id || '')
  if (!pid) return ''
  const list = Array.isArray(pluginProviders) ? pluginProviders : []
  const exact = list.find((p) => String(p?.id) === pid)
  if (exact?.name) return String(exact.name).slice(0, 100)
  const base = pid.replace(/-plugin$/, '')
  if (base !== pid) {
    const modern = list.find((p) => String(p?.id) === base)
    if (modern?.name) return String(modern.name).slice(0, 100)
  }
  const builtin = (Array.isArray(providersJson?.providers) ? providersJson.providers : [])
    .find((p) => String(p?.id) === pid || String(p?.id) === base)
  return builtin?.name ? String(builtin.name).slice(0, 100) : pid
}

export function createMagpieNames(options = {}) {
  let map = new Map()
  let loadedAt = 0
  let loading = null
  let docs = null
  const dirs = options.dirs ?? [process.env.MAGPIE_CONFIG_DIR, join(options.homeDir ?? homedir(), '.config', 'magpie')].filter(Boolean)
  async function load() {
    for (const dir of dirs) {
      const [pluginProviders, providersJson] = await Promise.all([
        boundedJson(join(dir, 'plugin-providers.json')),
        boundedJson(join(dir, 'providers.json')),
      ])
      if (!pluginProviders && !providersJson) continue
      const pluginList = Array.isArray(pluginProviders) ? pluginProviders : (pluginProviders?.providers || [])
      docs = { pluginList, providersJson: providersJson ?? {} }
      const next = new Map()
      for (const p of (Array.isArray(providersJson?.providers) ? providersJson.providers : [])) {
        const id = String(p?.id || '')
        if (!id) continue
        const name = providerDisplayName(id, providersJson, pluginList)
        if (name && name !== id) next.set(id, name)
      }
      for (const p of pluginList) {
        const id = String(p?.id || '')
        const name = String(p?.name || '').slice(0, 100)
        if (id && name) next.set(id, name)
      }
      map = next
      return
    }
  }
  async function refresh() {
    if (loadedAt && Date.now() - loadedAt < TTL) return
    loadedAt = Date.now()
    if (!loading) loading = load().finally(() => { loading = null })
    return loading
  }
  async function nameOf(id) {
    const pid = String(id || '')
    if (!pid) return ''
    await refresh()
    const direct = map.get(pid)
    if (direct) return direct
    if (docs) {
      const derived = providerDisplayName(pid, docs.providersJson, docs.pluginList)
      if (derived && derived !== pid) return derived
    }
    return ''
  }
  return { refresh, nameOf }
}
