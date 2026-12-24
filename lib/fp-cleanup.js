// Out-of-band JSONL maintenance, restricted to exact DIC-owned handle identities.
import { lstat, readdir, realpath, rm } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"

export async function deleteFingerprintSession(ctx, owned) {
  const { sessionId, handle, workspace } = owned
  if (!handle || handle.agent?.id !== sessionId || !/^session-[a-f0-9-]{36}$/.test(sessionId)) throw new Error("cleanup-ownership-unproven")
  const registry = ctx.get?.("workspaceRegistry") ?? ctx.workspaceRegistry
  const persistence = ctx.get?.("sessionPersistence") ?? ctx.sessionPersistence
  if (!registry || !persistence) throw new Error("cleanup-services-unavailable")
  // Capture backend-resolved location while this exact live writer still exists.
  const snapshot = await persistence.stat(sessionId)
  if (snapshot?.header?.id !== sessionId || snapshot.header.cwd !== handle.agent.session.header.cwd) throw new Error("cleanup-header-mismatch")
  if (snapshot.location?.kind !== "jsonl" || !isAbsolute(snapshot.location.path)) throw new Error("cleanup-backend-unsupported")
  const file = snapshot.location.path, directory = dirname(file)
  if (basename(directory) !== sessionId || !/^session(?:[.]v[0-9]+)?[.]jsonl(?:[.]zstd)?$/.test(basename(file))) throw new Error("cleanup-location-invalid")
  await registry.archiveSession(sessionId, { stopActivity: true })
  await handle.agent.whenIdle()
  // Completion-unread is a separate in-memory reminder ledger, not session activity.
  const status = ctx.get?.("sessionStatus") ?? ctx.sessionStatus
  if (status && typeof status.mark === "function") {
    await status.mark(sessionId, { type: "read", throughTurn: Number.MAX_SAFE_INTEGER })
  }
  if (typeof ctx.waterfall !== "function") throw new Error("cleanup-activity-check-unavailable")
  const activity = await ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([]))
  if (activity.length) throw new Error("cleanup-activity-remains")
  await handle.dispose() // closes writer, unregisters Agent and Session; never dispose a borrowed Agent
  if (ctx.agents.get(sessionId) || ctx.sessions?.get(sessionId)) throw new Error("cleanup-live-session-remains")
  // Never follow a symlink/junction, delete a parent/project folder, or touch a foreign artifact.
  if (!(await lstat(directory)).isDirectory() || (await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory) throw new Error("cleanup-directory-invalid")
  for (const name of await readdir(directory)) {
    const entry = await lstat(join(directory, name))
    if (!entry.isFile() || entry.isSymbolicLink() || !/^session(?:[.]v[0-9]+)?[.]jsonl(?:[.]zstd)?$/.test(name)) throw new Error("cleanup-foreign-artifact")
  }
  const after = await persistence.stat(sessionId)
  if (after?.header?.id !== sessionId || after.location?.path !== file) throw new Error("cleanup-location-changed")
  await rm(directory, { recursive: true, force: false })
  if (workspace?.detachSession) await workspace.detachSession(sessionId)
  await registry.unarchiveSession(sessionId)
  return { sessionId, deleted: true, activityCleared: true }
}
