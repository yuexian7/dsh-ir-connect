import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { localCarrier } from './helpers/desktop-carrier.js'

const BASE = '/_dsh/ir-connect'
const sdk = { isAgentLoopRequest:()=>false, createUserMessage:()=>({id:'offline'}) }
const mutation = { 'content-type':'application/json', 'x-dsh-uac-action':'1' }
async function mount(t) {
  const carrier = localCarrier()
  const ctx = { agents:{get:()=>undefined}, ...carrier, on() {}, effect(fn) { return fn() } }
  const engine = await apply(ctx, {sdk, ephemeral:true, discover:async()=>{throw new Error('offline')}})
  await engine.connect(); t.after(()=>engine.dispose())
  return { ...carrier, engine }
}

test('Desktop-equivalent forwarder reaches status, settings and test on the current Host SDK shape', async t => {
  const h = await mount(t)
  assert.deepEqual([...h.routes.keys()].sort(),[BASE+'/action', BASE+'/model', BASE+'/status'])
  assert.equal((await h.http('/ir-connect/status')).status,404)
  const status = await h.desktopFetch('.'+BASE+'/status'); assert.equal(status.status,200)
  assert.equal((await status.json()).enabled,false)
  const posted = body => h.desktopFetch('.'+BASE+'/action',{method:'POST',headers:{origin:'dsh-app://app',...mutation},body:JSON.stringify(body)})
  const saved = await posted({action:'settings',enabled:false,infoFile:'D:/fixture/ir-bridge.json'}); assert.equal(saved.status,200)
  const settings = await saved.json(); assert.equal(settings.infoFile,'D:/fixture/ir-bridge.json'); assert.equal('irWorkspace' in settings,false)
  const checked = await posted({action:'test'}); assert.equal(checked.status,200)
  const value = await checked.json(); assert.equal(value.lastTest.ok,false); assert.equal(value.enabled,false)
  assert.doesNotMatch(JSON.stringify(value),/synthetic=|challenge|authorization/i)
})

test('only an admitted local browser owner may read or act, including through the desktop shell', async t => {
  const h = await mount(t); const path = BASE+'/status'; const owner = {cookie:'synthetic=owner'}
  assert.equal((await h.http(path)).status,401)
  assert.equal((await h.http(path,{headers:{cookie:'synthetic=other'}})).status,403)
  assert.equal((await h.http(path,{remoteAddress:'192.0.2.1',headers:owner})).status,403)
  for (const bad of [{host:'example.invalid'}, {origin:'null'}, {origin:'https://example.invalid'}, {'sec-fetch-site':'cross-site'}, {forwarded:'fixture'}]) {
    assert.equal((await h.http(path,{headers:{...owner,...bad}})).status,403)
  }
  assert.equal((await h.desktopFetch('.'+path,{headers:{origin:'https://example.invalid'}})).status,403)
  assert.equal((await h.http(path,{headers:{...owner,origin:h.origin}})).status,200)
  h.connection.admit = () => { throw new Error('fixture unavailable') }; assert.equal((await h.desktopFetch('.'+path)).status,403)
})

test('a settings mutation additionally requires the explicit header and JSON, with bounded input', async t => {
  const h = await mount(t); const path = BASE+'/action'; const body = JSON.stringify({action:'settings',enabled:false,irWorkspace:'D:/fixture'})
  assert.equal((await h.http(path,{method:'POST',headers:mutation,body})).status,401)
  for (const headers of [{'content-type':'application/json'}, {'x-dsh-uac-action':'1'}, {...mutation,'content-type':'application/jsonx'}]) {
    assert.equal((await h.desktopFetch('.'+path,{method:'POST',headers,body})).status,403)
  }
  assert.equal((await h.desktopFetch('.'+path,{method:'POST',headers:mutation,body:' '.repeat(4097)})).status,400)
  assert.equal((await h.http(path,{method:'POST',headers:{origin:h.origin,cookie:'synthetic=owner',...mutation},body})).status,200)
})

test('concurrent settings and test actions cannot replace the in-flight action result', async t => {
  const h = await mount(t); let release, notify
  const entered = new Promise(r => { notify = r })
  h.engine.discover = async () => { await new Promise(r => { release = r; notify() }); throw new Error('offline') }
  const action = x => h.desktopFetch('.'+BASE+'/action',{method:'POST',headers:mutation,body:JSON.stringify(x)})
  const inFlight = action({action:'test'}); await entered
  const concurrent = await action({action:'settings',enabled:true,irWorkspace:'elsewhere'})
  assert.equal(concurrent.status,409); assert.equal(h.engine.settings.enabled,false)
  release(); const result = await inFlight; assert.equal(result.status,200); assert.equal((await result.json()).lastTest.ok,false)
})

test("declares authentication dependency required by real Cordis admission", async()=>{
 const {inject}=await import("../index.js");assert.ok(inject.includes("connection:authentication"));
});

test('the model route exposes only the actual routed model confirmed by IR health', async t => {
  const h = await mount(t)
  const route = BASE + '/model?sessionId=s1'
  assert.equal((await h.http(BASE + '/model')).status, 401)
  const before = await h.desktopFetch('.' + route); assert.equal(before.status, 200)
  assert.equal((await before.json()).model, null)
  h.engine.absorbActualModels([
    { sessionId: 's1', provider: 'google', providerName: 'Google Gemini', model: 'models/gemini-4-helium', at: 1 },
    { sessionId: '', provider: 'x', model: 'y', at: 1 },
    { sessionId: 's2', provider: '', model: 'y', at: 1 },
  ])
  const after = await (await h.desktopFetch('.' + route)).json()
  assert.deepEqual(after.model, { sessionId: 's1', provider: 'google', providerName: 'Google Gemini', model: 'models/gemini-4-helium', at: 1 })
  assert.equal((await (await h.desktopFetch('.' + BASE + '/model?sessionId=s2')).json()).model, null)
  assert.equal((await (await h.desktopFetch('.' + BASE + '/model')).json()).model, null)
})
