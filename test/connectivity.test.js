import test from 'node:test'
import assert from 'node:assert/strict'
import { harness } from './helpers/harness.js'
import { irPeer } from './helpers/ir-peer.js'
import { BridgeClient, VERSION } from '../lib/bridge.js'
import manifest from '../package.json' with { type: 'json' }

function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
function peer(h) {
  let proofAt = 0; let ack = ''
  h.client.health = async () => ({ ok:true, protocol:1, name:'magpie-ir-bridge', version:'0.9.2', roundtrip:proofAt > 0, proofAt, acknowledgedChallenge:ack })
  h.client.test = async () => { h.client.calls.push('test'); return { ok:true,protocol:1,challenge:'c'.repeat(32) } }
  return { prove(at) { proofAt = at; ack = 'c'.repeat(32) } }
}

test('explicit test waits for a polling handshake but still performs its own test and post-echo health', async () => {
  const h = harness(); const p = peer(h); const gate = deferred(); const entered = deferred()
  let count = 0
  h.client.heartbeat = async () => { count++; if (count === 1) { entered.resolve(); await gate.promise } if (count === 3) p.prove(Date.now()); return { ok:true,protocol:1 } }
  const poll = h.engine.connect(); await entered.promise
  const action = h.engine.connect(true); gate.resolve()
  await Promise.all([poll, action])
  assert.equal(h.client.calls.filter(x => x === 'test').length, 1)
  assert.equal(count, 3)
  assert.deepEqual(h.engine.status().lamps, {dshToIr:'green',irToDsh:'green'})
  assert.equal(h.engine.status().lastTest.ok, true)
  assert.equal(h.sent.length, 0)
  await h.engine.dispose()
})

test('IR-side proof is adopted by polling; old proof and failed roundtrip never produce eternal green', async () => {
  const h = harness(); const p = peer(h); let now = 1000000; h.engine.now = () => now
  await h.engine.connect()
  assert.equal(h.engine.status().lamps.irToDsh, 'red')
  p.prove(now); await h.engine.connect()
  assert.deepEqual(h.engine.status().lamps, {dshToIr:'green',irToDsh:'green'})
  now += 120001; await h.engine.connect()
  assert.equal(h.engine.status().lamps.irToDsh, 'red')
  assert.equal(h.sent.length, 0)
  await h.engine.dispose()
})

test('a transient failed poll retains proof display but never grants fresh continuation authority', async () => {
  const h = harness(); const p = peer(h); let now = 1000000; h.engine.now = () => now
  p.prove(now); await h.engine.connect()
  h.client.heartbeat = async () => { throw new Error('secret upstream text') }
  now += 4000; await h.engine.connect(true)
  assert.deepEqual(h.engine.status().lamps, {dshToIr:'green',irToDsh:'green'})
  assert.equal(h.engine.status().lastTest.ok, false)
  assert.equal(h.engine.status().lastTest.code, 'bridge-unreachable-or-invalid')
  now += 15000
  assert.equal(h.engine.status().lamps.dshToIr, 'red')
  assert.equal(h.engine.facts(h.engine.state(h.agent('s-1'))).ir.healthy, false)
  assert.equal(JSON.stringify(h.engine.status()).includes('secret upstream text'), false)
  await h.engine.dispose()
})

test('status, heartbeat and explicit test report the shipped manifest version', async () => {
  assert.equal(VERSION, manifest.version)
  const bodies = []
  const client = new BridgeClient({url:'http://127.0.0.1:1',token:'a'.repeat(64)}, {fetch:async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ok:true,protocol:1,challenge:'c1'})) }})
  await client.heartbeat(); await client.test()
  assert.deepEqual(bodies.map(b => b.version), [manifest.version,manifest.version])
  const h = harness(); assert.equal(h.engine.status().version,manifest.version)
  await h.engine.dispose()
})

test('both explicit initiators share one public outcome; regular heartbeats do not replace it', async () => {
  const h = harness(), peer = irPeer(h)
  assert.equal(await h.engine.connect(true),true)
  const dsh = h.engine.status(); assert.equal(dsh.lastTest.ok,true)
  assert.deepEqual(dsh.linkTest,{from:'dsh-ir-connect',phase:'verified',at:peer.current(),verifiedAt:peer.current()})
  peer.advance(4000); await h.engine.connect(); assert.deepEqual(h.engine.status().linkTest,dsh.linkTest)
  peer.advance(4000); const irNonce = peer.startIr(); await h.engine.connect()
  const status = h.engine.status()
  assert.deepEqual(status.linkTest,{from:'magpie-ir',phase:'verified',at:peer.current(),verifiedAt:peer.current()})
  assert.deepEqual(status.lamps,{dshToIr:'green',irToDsh:'green'})
  assert.equal(JSON.stringify(status).includes(irNonce),false); assert.equal(JSON.stringify(status).includes('DO NOT EXPOSE'),false)
  assert.equal(h.sent.length,0); await h.engine.dispose()
})

test('old proof or replayed challenge cannot make a new DSH test pass; IR expiry is visible too', async () => {
  const h = harness(), peer = irPeer(h)
  assert.equal(await h.engine.connect(true),true)
  peer.advance(1); peer.drop(true)
  assert.equal(await h.engine.connect(true),false)
  assert.deepEqual(h.engine.status().lamps,{dshToIr:'green',irToDsh:'green'})
  assert.equal(h.engine.status().lastTest.code,'roundtrip-unconfirmed'); assert.equal(h.engine.status().linkTest.phase,'testing')
  peer.advance(20001); await h.engine.connect(); assert.equal(h.engine.status().linkTest.phase,'expired')
  peer.advance(1); peer.startIr(); await h.engine.connect(); assert.equal(h.engine.status().linkTest.phase,'testing')
  peer.advance(20001); await h.engine.connect(); assert.equal(h.engine.status().linkTest.phase,'expired')
  peer.drop(false); assert.equal(await h.engine.connect(true),true)
  peer.replay(); assert.equal(await h.engine.connect(true),false)
  assert.equal(h.engine.status().lastTest.ok,false); assert.equal(h.sent.length,0); await h.engine.dispose()
})

test('a legacy IR with challenge receipts but no shared linkTest still supports an exact DSH test', async () => {
  const h = harness(), peer = irPeer(h); peer.legacy(); assert.equal(await h.engine.connect(true),true)
  assert.equal(h.engine.status().lastTest.ok,true); assert.equal(h.engine.status().linkTest,null)
  await h.engine.dispose()
})


test('malformed/future link metadata is not published and cannot prove a reverse path', async () => {
  const h = harness(); let now = 1500000; h.engine.now = () => now
  const raw = {ok:true,protocol:1,name:'magpie-ir-bridge',connected:true,roundtrip:true,proofAt:now+1}
  for (const linkTest of [{from:'untrusted detail',phase:'verified',at:now,verifiedAt:now},
    {from:'magpie-ir',phase:'bad payload',at:now,verifiedAt:0}, {from:'magpie-ir',phase:'verified',at:now,verifiedAt:now-1},
    {from:'magpie-ir',phase:'verified',at:now+1,verifiedAt:now+1}]) {
    h.client.health = async () => ({...raw,linkTest}); await h.engine.connect()
    assert.equal(h.engine.status().linkTest,null); assert.equal(h.engine.status().lamps.irToDsh,'red')
  }
  now -= 1; assert.equal(h.engine.status().lamps.dshToIr,'red'); await h.engine.dispose()
})
