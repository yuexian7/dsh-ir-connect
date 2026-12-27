/**
 * Locate the SDK instance that belongs to the running DSH Host.
 *
 * The loop-request marker is a module-local WeakSet. Resolving a second copy of
 * @deepseek-ai/dsh-llm from the profile (or from a plugin-level node_modules)
 * creates a different WeakSet, so loop requests look unmarked. The Host package
 * is the only trustworthy anchor, and the address comes from DSH_INSTALL_DIR.
 *
 * Kept free of package imports on purpose: the published bundle must install as
 * a single tarball with no dependency tree, and must never add the SDK to the
 * profile.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const HOST_PACKAGE = '@deepseek-ai/dsh'
const SDK_PACKAGE = '@deepseek-ai/dsh-llm'

function manifestName(directory) {
  try {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    return typeof manifest?.name === 'string' ? manifest.name : ''
  } catch { return '' }
}

function addCandidate(list, value) {
  if (typeof value !== 'string' || !isAbsolute(value)) return
  try {
    list.push(statSync(value).isDirectory() ? value : dirname(value))
  } catch {}
}

/** Host package directories from the documented env anchor and host runtime argv. */
function hostAnchors(env, argv) {
  const starts = []
  addCandidate(starts, env.DSH_INSTALL_DIR)
  for (const arg of (Array.isArray(argv) ? argv.slice(1) : [])) addCandidate(starts, arg)
  const anchors = []
  for (const start of starts) {
    let directory = start
    // The installed Host package can sit at the anchor or inside its node_modules.
    for (let depth = 0; depth < 10; depth += 1) {
      if (manifestName(directory) === HOST_PACKAGE) anchors.push(directory)
      const nested = join(directory, 'node_modules', '@deepseek-ai', 'dsh')
      if (existsSync(join(nested, 'package.json')) && manifestName(nested) === HOST_PACKAGE) anchors.push(nested)
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  }
  return [...new Set(anchors)]
}

/** @returns {Promise<object>} The exact SDK module instance owned by the Host process. */
export async function loadHostSdk(env = process.env, argv = process.argv) {
  for (const anchor of hostAnchors(env, argv)) {
    try {
      const fromHost = createRequire(join(anchor, 'package.json'))
      const located = fromHost.resolve(SDK_PACKAGE)
      return await import(pathToFileURL(located).href)
    } catch {}
  }
  throw new Error('IR连接需要 DSH 宿主提供的 @deepseek-ai/dsh-llm；请确认插件在 DSH 0.4+ 内加载，而不是作为独立 Node 包运行')
}
