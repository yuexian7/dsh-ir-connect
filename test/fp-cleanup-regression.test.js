import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deleteFingerprintSession } from "../lib/fp-cleanup.js"
import { FingerprintHost } from "../lib/fp.js"

// DSH 0.4.0 把永久删除收进 workspaceRegistry.deleteSession：注册表先经
// workspace/session-stop 停掉成员、再取写入预留，最后由持久化后端自己移除
// 产物。DIC 不再按路径删目录，但仍必须证明归属、释放自己持有的那个句柄，
// 并确认注册表和持久化都真的丢掉了这个会话。
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dic-cleanup-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessionId = "session-11111111-1111-4111-8111-111111111111"
  const dir = join(root, sessionId), file = join(dir, "session.v4.jsonl.zstd")
  await mkdir(dir); await writeFile(file, "mock session data")
  await writeFile(join(dir, "session.lock"), "")
  const foreign = join(root, "user-session"); await mkdir(foreign); await writeFile(join(foreign, "data"), "preserve")
  let live = true, persisted = true, reminders = true, read = false
  const calls = []
  const header = { id: sessionId, cwd: root }
  const sessionStatus = { async mark(id, action) { assert.equal(id, sessionId); assert.equal(action.type, "read"); calls.push("read"); read = true } }
  const handle = { agent: { id: sessionId, session: { header }, async whenIdle() { calls.push("idle") } }, async dispose() { calls.push("dispose"); live = false } }
  const registry = {
    async archiveSession(id, request) { assert.equal(id, sessionId); assert.equal(request.stopActivity, true); calls.push("stop"); if (!options.keepReminder) reminders = false },
    async unarchiveSession() { calls.push("unarchive") },
    // The shipped JSONL backend renames the directory to a deletion residue and drops it.
    async deleteSession(id) {
      assert.equal(id, sessionId); calls.push("delete")
      if (!options.deletedRoot) return []
      if (!options.keepData) { persisted = false; await rm(dir, { recursive: true, force: true }) }
      return [sessionId]
    },
  }
  if (options.noDelete) delete registry.deleteSession
  const persistence = {
    capabilities: () => ({ delete: options.backend !== "sqlite" }),
    async list() { return options.child ? [{ header: { parentSession: sessionId, origin: options.child } }] : [] },
    async stat() { return persisted ? { header, location: { kind: options.backend || "jsonl", path: file } } : undefined },
  }
  const ctx = { agents: { get: () => live ? handle.agent : null }, sessions: { get: () => live ? {} : null, list: () => [] }, async waterfall(name, request) { assert.equal(name, "workspace/session-activity"); assert.equal(request.sessionId, sessionId); calls.push("activity"); return reminders || !read ? [{ kind: "schedule" }] : [] }, get(name) { return name === "workspaceRegistry" ? registry : name === "sessionPersistence" ? persistence : name === "sessionStatus" ? sessionStatus : undefined } }
  const owned = { sessionId, handle, workspace: { async detachSession(id) { assert.equal(id, sessionId); calls.push("detach") } } }
  return { root, dir, foreign, calls, ctx, owned, options }
}

test("deletion stops reminders, disposes the exact handle, then hands the artifact to the registry", async t => {
  const f = await fixture(t, { deletedRoot: true })
  const receipt = await deleteFingerprintSession(f.ctx, f.owned)
  assert.equal(receipt.deleted, true)
  assert.deepEqual(receipt.removed, [f.owned.sessionId])
  await assert.rejects(access(f.dir))
  await access(f.foreign)
  // DIC 自己不再碰磁盘：删除只发生在 registry.deleteSession 内部。
  assert.deepEqual(f.calls, ["stop", "idle", "read", "activity", "dispose", "delete"])
})
test("refuse to cascade deletion into a side conversation or subagent, or remove a foreign artifact", async t => {
  for (const child of ["side", "subagent"]) {
    const f = await fixture(t, { deletedRoot: true, child })
    await assert.rejects(deleteFingerprintSession(f.ctx, f.owned), /cleanup-dependent-session/)
    assert.equal(f.calls.includes("delete"), false)
    await access(f.dir)
  }
  const f = await fixture(t, { deletedRoot: true })
  const notes = join(f.dir, "user-notes.txt")
  await writeFile(notes, "preserve")
  await assert.rejects(deleteFingerprintSession(f.ctx, f.owned), /cleanup-foreign-artifact/)
  await access(notes)
})
test("remaining reminder prevents disposal and deletion", async t => {
  const f = await fixture(t, { keepReminder: true, deletedRoot: true })
  await assert.rejects(deleteFingerprintSession(f.ctx, f.owned), /activity-remains/)
  await access(f.dir)
  assert.deepEqual(f.calls, ["stop", "idle", "read", "activity"])
})
test("a backend or host without native deletion refuses without touching the session", async t => {
  const g = await fixture(t, { backend: "sqlite", deletedRoot: true })
  await assert.rejects(deleteFingerprintSession(g.ctx, g.owned), /backend-unsupported/)
  assert.deepEqual(g.calls, [])
  await access(g.dir)
  const h = await fixture(t, { noDelete: true })
  await assert.rejects(deleteFingerprintSession(h.ctx, h.owned), /cleanup-delete-unsupported/)
  assert.deepEqual(h.calls, [])
  await access(h.dir)
})
test("a registry that does not report the deleted root leaves the receipt unsatisfied", async t => {
  const f = await fixture(t, { deletedRoot: false })
  await assert.rejects(deleteFingerprintSession(f.ctx, f.owned), /cleanup-delete-incomplete/)
  await access(f.dir)
})
test("a backend that keeps the stored session after deletion is reported, not assumed", async t => {
  const f = await fixture(t, { deletedRoot: true, keepData: true })
  await assert.rejects(deleteFingerprintSession(f.ctx, f.owned), /cleanup-data-remains/)
  await access(f.dir)
})
test("unowned session IDs from an archive step are never used to clean user sessions", async () => {
  const host = new FingerprintHost({ agents: { get() {} } })
  const result = await host.runArchive({ jobId: "unknown", sessions: ["user-session"] })
  assert.equal(result.ok, false); assert.deepEqual(result.deleted, [])
  await host.dispose()
})

test("owned creation reads the directory from the workspace environment, not workspace.path", async () => {
  let mounted = 0, disposed = 0
  const handles = new Map(), directory = "C:/default"
  const workspace = { id: "ws", defaultEnvironmentId: "env-1", async attachSession() {} }
  const registry = { get() { return workspace }, environments: { mainDirectory(id) { assert.equal(id, "env-1"); return directory } } }
  const ctx = { agents: { get: id => handles.get(id)?.agent, async create(request) {
    assert.equal(request.meta.agentPreset, "chat"); assert.equal(request.meta.cwd, directory)
    let selected = request.agentOptions
    const id = request.sessionId
    await request.setup("scoped", { id })
    handles.set(id, { agent: { id, session: { id, header: { id, cwd: directory } }, model: { select(v) { selected = v } }, async whenIdle() {} }, async dispose() { disposed++ } })
    return handles.get(id)
  } }, get(name) { return name === "agentPresets" ? { async resolve() { return { id: "chat" } }, async mount() { mounted++ } } : name === "workspaceRegistry" ? registry : name === "workspaceController" ? { async initializeDefault() { return { workspace: { workspaceId: "ws" } } } } : undefined } }
  ctx.sessionController = { rename: async () => {} }
  const host = new FingerprintHost(ctx, { sdk: {} })
  const result = await host.openSessions({ jobId: "j", model: { provider: "p", model: "m" } })
  assert.equal(result.sessions.length, 3); assert.equal(new Set(result.sessions).size, 3); assert.equal(mounted, 3)
  for (const id of result.sessions) assert.equal(host.ownedSessions.get(id).handle.agent.id, id)
  await host.dispose(); assert.equal(disposed, 0)
})

test("a workspace without an environment directory fails before creating a session", async () => {
  let created = 0
  const workspace = { id: "ws", defaultEnvironmentId: "env-1", async attachSession() {} }
  const ctx = { agents: { get() {}, async create() { created++; throw new Error("must not create") } }, get(name) {
    if (name === "agentPresets") return { async resolve() { return { id: "chat" } }, async mount() {} }
    if (name === "workspaceRegistry") return { get() { return workspace }, list() { return [workspace] }, environments: { mainDirectory() { return undefined } } }
    return undefined } }
  const host = new FingerprintHost(ctx, { sdk: {} })
  await assert.rejects(host.openSessions({ jobId: "j", model: { provider: "p", model: "m" } }), /主目录/)
  assert.equal(created, 0)
  await host.dispose()
})
