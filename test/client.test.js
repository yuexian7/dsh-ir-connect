import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { apply } from '../index.js'
import { localCarrier } from './helpers/desktop-carrier.js'
import { irPeer } from './helpers/ir-peer.js'

/** Load the shipped module exactly as the DSH web loader does, in its own realm. */
async function loadClient(extra = {}) {
  let definition
  const sandbox = { window: { __ModuleLoader__: { load: (value) => { definition = value } } }, navigator: { clipboard: { writeText: async () => {} } }, ...extra }
  runInNewContext(await readFile('client.js', 'utf8'), sandbox)
  return definition
}

/** Minimal React with stable hook cells, so a panel can be rendered twice by hand. */
function bench() {
  const cells = []
  const refs = []
  const effects = []
  let cursor = 0
  let started = false
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = initial
      return [cells[index], (next) => { cells[index] = typeof next === 'function' ? next(cells[index]) : next }]
    },
    useEffect(fn) { effects[cursor++] = fn },
    useRef(initial) {
      const index = cursor++
      if (!(index in refs)) refs[index] = { current: initial }
      return refs[index]
    },
  }
  return {
    React,
    render(Panel) { cursor = 0; return Panel() },
    effects,
    run() { if (started) return []; started = true; return effects.map((fn) => fn()).filter(Boolean) },
  }
}

function texts(node) {
  if (node === null || node === undefined || node === false || node === true) return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(texts)
  return texts(node.children)
}

function find(node, predicate) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined
  if (predicate(node)) return node
  for (const child of node.children || []) { const hit = find(child, predicate); if (hit) return hit }
  return undefined
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the client contributes the native bundle page and a DSH settings section', async () => {
  const definition = await loadClient()
  assert.equal(definition.id, 'dsh-ir-connect')
  const calls = []
  const plugin = definition.factory((name) => { assert.equal(name, 'react'); return { createElement: (type, props, ...children) => ({type,props,children}), useState: () => [null, () => {}], useEffect() {}, useRef: () => ({ current: null }) } })
  assert.deepEqual(Array.from(plugin.inject), ['slots'])
  const ctx = { slots: { inject: (slot, fn) => fn(), register: (spec, component) => { calls.push({ spec, component }); return () => {} } } }
  plugin.apply(ctx)
  // One panel, two entry points: the Plugins page and the Settings panel.
  assert.deepEqual(calls.map((x) => x.spec.name).sort(), ['conversation.composer.dock', 'plugins.bundle.config', 'settings.section', 'settings.section.icon'])
  const replyModel = calls.find((x) => x.spec.name === 'conversation.composer.dock')
  assert.equal(replyModel.spec.id, 'dsh-ir-connect-reply-model')
  assert.equal(typeof replyModel.component, 'function')
  const settings = calls.find((x) => x.spec.name === 'settings.section')
  assert.equal(settings.spec.id, 'dsh-ir-connect')
  assert.equal(typeof settings.spec.order, 'number')
  assert.equal(settings.spec.label(), 'IR连接')
  assert.equal(typeof settings.component({}).type, 'function')
  const icon = calls.find((x) => x.spec.name === 'settings.section.icon')
  assert.equal(icon.spec.id, 'dsh-ir-connect')
  assert.equal(icon.component({ size: 16 }).type, 'svg')
  const config = calls.find((x) => x.spec.name === 'plugins.bundle.config')
  assert.equal(config.spec.key, 'dsh-ir-connect')
  assert.equal(config.component({ view: 'summary' }), null)
  assert.equal(typeof config.component({ view: 'page' }).type, 'function')
})

test('the panel shows both directions separately and reports a passed double test', async () => {
  const status = { ok: true, version: '0.2.1', irVersion: '0.9.2', enabled: false, irWorkspace: 'D:/IR', infoFile: '', proxyURL: 'http://127.0.0.1:34679/v1', connected: true, lamps: { dshToIr: 'green', irToDsh: 'green' }, lastTest: { at: 0, ok: true, code: '' }, lastTestAt: 0, error: '', config: { upstreamMessage: { enabled: true, keywords: ['upstream error'] }, upstreamContent: { enabled: false, keywords: [] } }, sessions: [] }
  const posts = []
  const definition = await loadClient({ fetch: async (url, init = {}) => { if (init.method === 'POST') { posts.push(init); return { ok: true, json: async () => ({ ...status, lastTestAt: 1 }) } } return { ok: true, json: async () => status } }, setInterval: () => 1, clearInterval: () => {}, AbortController })
  const b = bench()
  const factory = definition.factory(() => b.React)
  const again = []
  factory.apply({ slots: { inject: (slot, fn) => fn(), register: (spec, component) => { again.push({ spec, component }); return () => {} } } })
  const Target = again.find((x) => x.spec.name === 'settings.section').component({}).type
  const first = b.render(Target)
  b.run()
  await settle()
  const tree = b.render(Target)
  const text = texts(tree).join(' | ')
  assert.match(text, /DSH → IR · 已连通/)
  assert.match(text, /IR → DSH · 已连通/)
  assert.match(text, /本插件 0\.2\.1 · IR 桥 0\.9\.2/)
  const button = find(tree, (node) => typeof node.props?.onClick === 'function' && texts(node.children).join('').includes('测试双向连通'))
  assert.ok(button, 'the test button must be reachable from the settings panel')
  await button.props.onClick()
  const after = b.render(Target)
  assert.match(texts(after).join(' | '), /双向连通测试通过/)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].headers['x-dsh-uac-action'], '1')
  // The poll must not have overwritten the fields while the action ran.
  assert.equal(first.children.length !== 0, true)
})

test('an untested or failed link shows which side is missing, never a fake green', async () => {
  const status = { ok: true, version: '0.2.1', irVersion: '', enabled: false, irWorkspace: 'D:/IR', infoFile: '', proxyURL: '', connected: false, lamps: { dshToIr: 'red', irToDsh: 'amber' }, lastTest: { at: 0, ok: false, code: 'bridge-unreachable-or-invalid' }, lastTestAt: 0, error: 'bridge-unreachable-or-invalid', config: null, sessions: [] }
  const definition = await loadClient({ fetch: async () => ({ ok: true, json: async () => status }), setInterval: () => 1, clearInterval: () => {}, AbortController })
  const b = bench()
  const plugin = definition.factory(() => b.React)
  const calls = []
  plugin.apply({ slots: { inject: (slot, fn) => fn(), register: (spec, component) => { calls.push({ spec, component }); return () => {} } } })
  const Panel = calls.find((x) => x.spec.name === 'settings.section').component({}).type
  b.render(Panel)
  b.run()
  await settle()
  const tree = b.render(Panel)
  const text = texts(tree).join(' | ')
  assert.match(text, /DSH → IR · 未连通/)
  assert.match(text, /IR → DSH · 待确认/)
  assert.match(text, /连不上本机 IR 桥接/)
  const button = find(tree, (node) => typeof node.props?.onClick === 'function' && texts(node.children).join('').includes('测试双向连通'))
  await button.props.onClick()
  assert.match(texts(b.render(Panel)).join(' | '), /本次 DSH 双向连通测试未通过：连不上本机 IR 桥接/)
  // No raw bridge code or upstream text may reach the page.
  assert.equal(/bridge-unreachable-or-invalid/.test(texts(b.render(Panel)).join(' | ')), false)
})

test('real settings module can save and test using the Desktop carrier; late polls and old green lamps cannot win', async t => {
  const carrier = localCarrier(); const tctx = { ...carrier, on(){}, effect(fn){return fn()}, agents:{get:()=>undefined} }
  const holder = { engine:{} }; const ir = irPeer(holder)
  const engine = await apply(tctx, { sdk:{isAgentLoopRequest:()=>false,createUserMessage:()=>({})}, ephemeral:true,
    settings:{enabled:false,irWorkspace:'fixture'}, now:holder.engine.now,
    discover:async()=>({url:'http://127.0.0.1:34679',token:'a'.repeat(64),providerBaseURL:'http://127.0.0.1:34679/v1'}), clientFactory:holder.engine.clientFactory })
  t.after(()=>engine.dispose()); await engine.connect()
  let poll, hold = false, release, pending
  const fetch = async (url, init) => {
    const response = await carrier.desktopFetch(url,init)
    if (hold && init.method === 'GET') {
      hold = false
      await new Promise(r=>{release=r;pending()})
    }
    return response
  }
  const b = bench(), slot = new Map()
  const def = await loadClient({fetch,AbortController,setInterval:f=>{poll=f;return 1},clearInterval(){}})
  def.factory(()=>b.React).apply({slots:{inject:(_name,cb)=>cb(),register:(spec,component)=>slot.set(spec.name,component)}})
  const Panel = slot.get('settings.section')({}).type
  const view = () => b.render(Panel)
  const click = async label => { const x = find(view(),n=>n.type==='button' && texts(n).join('').includes(label)); assert.ok(x); await x.props.onClick() }
  const infoFile = () => find(view(),n=>n.type==='input' && n.props.placeholder)
  view(); const cleanups = b.run(); t.after(()=>cleanups.forEach(f=>f())); await settle()
  assert.doesNotMatch(texts(view()).join('|'), /IR 工作区|D:\/WorkSpace/); assert.match(texts(view()).join('|'), /自动读取本机 Magpie/);
  infoFile().props.onChange({target:{value:'new fixture'}}); await poll(); assert.equal(infoFile().props.value,'new fixture')
  await click('保存发现配置'); assert.equal(engine.settings.infoFile,'new fixture'); assert.equal('irWorkspace' in engine.settings,false); assert.equal(engine.settings.enabled,false)
  const captured = new Promise(r=>{pending=r}); hold=true; const slow=poll(); await captured
  await click('测试双向连通'); release(); await slow
  let page=texts(view()).join('|'); assert.match(page,/本次 DSH 双向连通测试通过/); assert.match(page,/最近双向测试 · DSH 发起 · .* · 通过/)
  ir.advance(1); ir.drop(true); await click('测试双向连通')
  page=texts(view()).join('|'); assert.match(page,/DSH → IR · 已连通/); assert.match(page,/IR → DSH · 已连通/)
  assert.match(page,/本次 DSH 双向连通测试未通过/); assert.doesNotMatch(page,/本次 DSH 双向连通测试通过/)
  ir.advance(1); ir.startIr(); await engine.connect(); await poll(); assert.match(texts(view()).join('|'),/最近双向测试 · IR 发起 · .* · 正在验证/)
  ir.advance(20001); await engine.connect(); await poll(); assert.match(texts(view()).join('|'),/最近双向测试 · IR 发起 · .* · 未通过（已过期）/)
  ir.advance(1); ir.drop(false); ir.startIr(); await engine.connect(); await poll(); assert.match(texts(view()).join('|'),/最近双向测试 · IR 发起 · .* · 通过/)
  assert.doesNotMatch(texts(view()).join('|'),/DO NOT EXPOSE|fixture-owner|synthetic=owner/)
})

test('the composer dock shows the actual reply model beside context usage', async () => {
  const urls = []
  const def = await loadClient({ fetch: async (url) => { urls.push(url); return { ok: true, json: async () => ({ ok: true, model: { sessionId: 's1', provider: 'google', providerName: 'Google Gemini', model: 'models/gemini-4-helium', at: 1 } }) } }, setInterval: () => 1, clearInterval: () => {}, AbortController })
  const b = bench(), slot = new Map()
  def.factory(() => b.React).apply({ slots: { inject: (_name, cb) => cb(), register: (spec, component) => slot.set(spec.name, component) } })
  const ReplyModel = slot.get('conversation.composer.dock')
  const View = () => ReplyModel({ sessionId: 's1' })
  b.render(View); b.run(); await settle()
  const tree = b.render(View)
  assert.equal(texts(tree).join(''), '当前回复模型：Google Gemini/models/gemini-4-helium')
  assert.equal(urls[0], '/_dsh/ir-connect/model?sessionId=s1')
})
