/** Observes Magpie's own response headers so the actual routed provider/model is known
 *  even when DSH calls Magpie directly (DSH 0.4 keeps provider URLs read-only). */
const MODEL_HEADER = 'x-magpie-model'
const PROVIDER_HEADER = 'x-magpie-provider'

/** @param {(name: string) => string | null | undefined} get */
export function parseMagpieHeaders(get) {
  let modelRaw = '', providerRaw = ''
  try {
    modelRaw = String(get(MODEL_HEADER) ?? '').trim()
    providerRaw = String(get(PROVIDER_HEADER) ?? '').trim()
  } catch { return null }
  if (!modelRaw || modelRaw.length > 300 || providerRaw.length > 100) return null
  // Magpie may report a route-group alias while routing; never call that a model.
  if (modelRaw.startsWith('group/')) return null
  let provider = providerRaw
  let model = modelRaw
  const slash = modelRaw.indexOf('/')
  if (slash > 0) {
    if (!provider) provider = modelRaw.slice(0, slash)
    model = modelRaw.slice(slash + 1)
  }
  // Never report a route group alias as the served model.
  if (!provider || !model || model.startsWith('group/') || model.length > 200 || provider.length > 100) return null
  if (/[\u0000-\u001f]/.test(provider + model)) return null
  return { provider, model }
}

let active = null
let original = null
let wrapper = null

function urlOf(input) {
  if (typeof input === 'string') return input
  try {
    if (input instanceof URL) return input.href
    if (typeof input?.url === 'string') return input.url
  } catch {}
  return ''
}

function install(observer) {
  if (typeof globalThis.fetch !== 'function') return
  active = observer
  if (wrapper && globalThis.fetch === wrapper) return
  const located = globalThis.fetch
  original = located
  wrapper = function fetch(input, init) {
    const result = located.apply(this, arguments)
    if (!result || typeof result.then !== 'function') return result
    return result.then((response) => {
      try {
        const observer = active
        const headers = response?.headers
        if (observer && headers && typeof headers.get === 'function' && headers.get(MODEL_HEADER) != null) {
          observer(urlOf(input), headers)
        }
      } catch {}
      return response
    })
  }
  globalThis.fetch = wrapper
}

/** Install/replace the single passive observer; returns a disposer. Never consumes a body. */
export function observeMagpieResponses(observer) {
  install(observer)
  return () => {
    if (active !== observer) return
    active = null
    if (wrapper && globalThis.fetch === wrapper && original) {
      globalThis.fetch = original
      wrapper = null
      original = null
    }
  }
}

/** Re-assert the observer if another plugin replaced global fetch after startup. */
export function ensureMagpieObserver(observer) {
  install(observer)
}

export function magpieOrigin(url) {
  try { return new URL(url).origin } catch { return '' }
}
