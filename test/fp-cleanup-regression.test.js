import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deleteFingerprintSession } from "../lib/fp-cleanup.js"
import { FingerprintHost } from "../lib/fp.js"

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dic-cleanup-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessionId = "session-11111111-1111-4111-8111-111111111111"
  const dir = join(root, sessionId), file = join(dir, "session.v4.jsonl.zstd")
  await mkdir(dir); await writeFile(file, "mock session data")
  const foreign = join(root, "user-session"); await mkdir(foreign); await writeFile(join(foreign, "data"), "preserve")
  let live = true, reminders = true
  let read = false
  const calls = []
  const header = { id: sessionId, cwd: root }
  const sessionStatus = { async mark(id, action) { assert.equal(id, sessionId); assert.equal(action.type, "read"); calls.push("read"); read = true } }
  const handle = { agent: { id: sessionId, session: { header }, async whenIdle() { calls.push("idle") } }, async dispose() { calls.push("dispose"); live = false } }
  const registry = { async archiveSession(id, request) { assert.equal(id, sessionId); assert.equal(request.stopActivity, true); calls.push("stop"); if (!options.keepReminder) reminders = false }, async unarchiveSession() { calls.push("unarchive") } }
  const ctx = { agents: { get: () => live ? handle.agent : null }, sessions: { get: () => live ? {} : null }, async waterfall(name, request) { assert.equal(name, "workspace/session-activity"); assert.equal(request.sessionId, sessionId); calls.push("activity"); return reminders || !read ? [{ kind: "schedule" }] : [] }, get(name) { return name === "workspaceRegistry" ? registry : name === "sessionPersistence" ? { async stat() { return { header, location: { kind: options.backend || "jsonl", path: file } } } } : name === "sessionStatus" ? sessionStatus : undefined } }
  const owned = { sessionId, handle, workspace: { async detachSession(id) { assert.equal(id, sessionId); calls.push("detach") } } }
  return { root, dir, foreign, calls, ctx, owned }
}

test("delete only DIC-owned JSONL data after reminders stop, idle and exact handle disposal", async t => {
  const f = await fixture(t)
  assert.equal((await deleteFingerprintSession(f.ctx, f.owned)).deleted, true)
  await assert.rejects(access(f.dir))
  await access(f.foreign)
  assert.deepEqual(f.calls, ["stop", "idle", "read", "activity", "dispose", "detach", "unarchive"])
})
test("remaining reminder prevents physical deletion and handle disposal", async t => {
  const f = await fixture(t, { keepReminder: true })
  await assert.rejects(deleteFingerprintSession(f.ctx, f.owned), /activity-remains/)
  await access(f.dir); assert.equal(f.calls.includes("dispose"), false)
})
test("foreign artifact or unsupported backend fails closed", async t => {
  const f = await fixture(t)
  await writeFile(join(f.dir, "user-notes.txt"), "preserve")
  await assert.rejects(deleteFingerprintSession(f.ctx, f.owned), /foreign-artifact/)
  await access(f.dir)
  const g = await fixture(t, { backend: "sqlite" })
  await assert.rejects(deleteFingerprintSession(g.ctx, g.owned), /backend-unsupported/)
  assert.deepEqual(g.calls, [])
})
test("unowned session IDs from an archive step are never used to clean user sessions", async () => {
  const host = new FingerprintHost({ agents: { get() {} } })
  const result = await host.runArchive({ jobId: "unknown", sessions: ["user-session"] })
  assert.equal(result.ok, false); assert.deepEqual(result.deleted, [])
  await host.dispose()
})

test("owned creation keeps exact handles and applies chat composition", async () => {
  let mounted = 0, disposed = 0
  const handles = new Map(), workspace = { id: "ws", path: "C:/default", async attachSession() {} }
  const ctx = { agents: { get: id => handles.get(id)?.agent, async create(request) {
    assert.equal(request.meta.agentPreset, "chat"); assert.equal(request.meta.cwd, workspace.path)
    let selected = request.agentOptions
    const id = request.sessionId
    await request.setup("scoped", { id })
    handles.set(id, { agent: { id, session: { id, header: { id, cwd: workspace.path } }, model: { select(v) { selected = v } }, async whenIdle() {} }, async dispose() { disposed++ } })
    return handles.get(id)
  } }, async get() { return workspace }, get(name) { return name === "agentPresets" ? { async resolve() { return { id: "chat" } }, async mount() { mounted++ } } : name === "workspaceRegistry" ? { get() { return workspace } } : name === "workspaceController" ? { async initializeDefault() { return { workspace: { workspaceId: "ws" } } } } : undefined } }
  ctx.sessionController = { rename: async () => {} }
  const host = new FingerprintHost(ctx, { sdk: {} })
  const result = await host.openSessions({ jobId: "j", model: { provider: "p", model: "m" } })
  assert.equal(result.sessions.length, 3); assert.equal(new Set(result.sessions).size, 3); assert.equal(mounted, 3)
  for (const id of result.sessions) assert.equal(host.ownedSessions.get(id).handle.agent.id, id)
  await host.dispose(); assert.equal(disposed, 0)
})
