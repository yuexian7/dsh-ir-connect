/**
 * Permanently delete one fingerprint Session that this DIC instance owns.
 *
 * 0.4.0 moved permanent deletion behind `workspaceRegistry.deleteSession`:
 * the registry stops the members through `workspace/session-stop`, takes each
 * member's write reservation, and lets session persistence remove its own
 * artifact (the JSONL backend renames the directory to a deletion residue
 * before dropping it). DIC no longer deletes files by path, so it cannot reach
 * a folder the backend does not own; it still proves ownership, stops its own
 * activity, releases the exact handle it holds so the reservation can be
 * taken, and verifies that both the registry and persistence dropped it.
 */
import { lstat, readdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"

const LOG_NAME = /^session(?:[.]v[0-9]+)?[.]jsonl(?:[.]zstd)?$/

export async function deleteFingerprintSession(ctx, owned) {
  const { sessionId, handle } = owned
  if (!handle || handle.agent?.id !== sessionId || !/^session-[a-f0-9-]{36}$/.test(sessionId)) throw new Error("cleanup-ownership-unproven")
  const registry = ctx.get?.("workspaceRegistry") ?? ctx.workspaceRegistry
  const persistence = ctx.get?.("sessionPersistence") ?? ctx.sessionPersistence
  if (!registry || !persistence) throw new Error("cleanup-services-unavailable")
  if (typeof registry.deleteSession !== "function") throw new Error("cleanup-delete-unsupported")
  if (typeof persistence.stat !== "function") throw new Error("cleanup-services-unavailable")
  // The stored header proves this exact live handle still owns the Session we are about to delete.
  const snapshot = await persistence.stat(sessionId)
  if (snapshot?.header?.id !== sessionId || snapshot.header.cwd !== handle.agent.session.header.cwd) throw new Error("cleanup-header-mismatch")
  if (snapshot.location?.kind !== "jsonl" || typeof snapshot.location.path !== "string" || !snapshot.location.path) throw new Error("cleanup-backend-unsupported")
  const file = snapshot.location.path, directory = dirname(file)
  if (!isAbsolute(file) || basename(directory) !== sessionId || !LOG_NAME.test(basename(file))) throw new Error("cleanup-location-invalid")
  if (persistence.capabilities?.().delete !== true) throw new Error("cleanup-backend-unsupported")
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
  // Release the write lease this instance holds; deleteSession reserves the same Session and refuses a live writer.
  await handle.dispose() // closes writer, unregisters Agent and Session; never dispose a borrowed Agent
  if (ctx.agents.get(sessionId) || ctx.sessions?.get(sessionId)) throw new Error("cleanup-live-session-remains")
  // The JSONL backend removes the entire directory, including the kernel lease file.
  if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) throw new Error("cleanup-directory-invalid")
  for (const name of await readdir(directory)) {
    const entry = await lstat(join(directory, name))
    if (!entry.isFile() || (name !== "session.lock" && !LOG_NAME.test(name))) throw new Error("cleanup-foreign-artifact")
  }
  // DSH cascades to subagents and side conversations. Never request that cascade for an IR test.
  const child = ({ header }) => header.parentSession === sessionId && (header.origin === "side" || header.origin === "subagent")
  if ((await persistence.list()).some(child) || ctx.sessions?.list().some(child)) throw new Error("cleanup-dependent-session")
  const after = await persistence.stat(sessionId)
  if (after?.header?.id !== sessionId || after.location?.path !== file) throw new Error("cleanup-location-changed")
  const removed = await registry.deleteSession(sessionId)
  if (!Array.isArray(removed) || !removed.includes(sessionId)) throw new Error("cleanup-delete-incomplete")
  if (await persistence.stat(sessionId) !== undefined) throw new Error("cleanup-data-remains")
  return { sessionId, deleted: true, activityCleared: true, removed: [...removed] }
}
