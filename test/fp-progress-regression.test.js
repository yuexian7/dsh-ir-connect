import test from "node:test"
import assert from "node:assert/strict"
import { FingerprintHost } from "../lib/fp.js"
test("each completed slot reports before slow peers, and progress failure cannot discard final results", async () => {
  const host = new FingerprintHost({ agents: { get: id => ({ id }) } })
  host.jobs.set("job", { id: "job", sessions: ["a", "b", "c"], slots: [], round: 0 })
  const pending = new Map()
  host.ask = agent => new Promise(resolve => pending.set(agent.id, resolve))
  const progress = []
  const work = host.runAsk({ id: "step", jobId: "job", round: 1, slots: [0,1,2].map(slot => ({ slot, prompt: "q" + slot })) }, { async fpProgress(value) { progress.push(value); if (value.result.slot === 1) throw new Error("disconnected") } })
  pending.get("b")({ ok: true, text: "B", ms: 1 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(progress.length, 1)
  assert.equal(progress[0].partial, true)
  assert.equal(progress[0].result.slot, 1)
  pending.get("a")({ ok: true, text: "A", ms: 2 })
  pending.get("c")({ ok: false, error: "cancelled", cancelled: true, ms: 3 })
  const final = await work
  assert.equal(final.ok, true)
  assert.equal(final.results.length, 3)
  assert.equal(final.results[1].text, "B")
  assert.equal(final.results[2].cancelled, true)
  assert.equal(progress.length, 3)
  await host.dispose()
})
