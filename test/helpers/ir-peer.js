import { BridgeClient } from '../../lib/bridge.js'

/** A deterministic in-memory IR v1 peer. No socket, actual auth file or session. */
export function irPeer(h) {
  let now = 1700000000000, seq = 0, proofAt = 0, link = null, last = ''
  const pending = new Map(), verified = new Set(), paths = []
  let dropTestEcho = false, omitShared = false, replayNext = false, lastExplicit = null
  const issue = from => {
    const id = (++seq).toString(16).padStart(32,'0'); pending.set(id, now + 20000)
    if (from) link = { id, from, at:now, verifiedAt:0, phase:'testing' }
    return id
  }
  const sweep = () => { for (const [id, until] of pending) if (now >= until) { pending.delete(id); if (link?.id === id && link.phase === 'testing') link.phase = 'expired' } }
  const fetch = async (url, init) => {
    const path = new URL(url).pathname; paths.push(path); sweep()
    const body = init.body && JSON.parse(init.body)
    const result = payload => new Response(JSON.stringify({ok:true,...payload}))
    if (path === '/v1/config') return result({config:{protocol:1}})
    if (path === '/v1/health') return result({protocol:1,name:'magpie-ir-bridge', proofAt, roundtrip:now-proofAt < 15000, acknowledgedChallenge:last, verifiedChallenges:[...verified],
      ...omitShared ? {} : { linkTest:link && {...link, internal:'DO NOT EXPOSE'} } })
    if (path !== '/v1/heartbeat' && path !== '/v1/test') throw new Error('unexpected path')
    if (body.echo && pending.has(body.echo) && !(dropTestEcho && link?.id === body.echo)) {
      pending.delete(body.echo); verified.add(body.echo); last = body.echo; proofAt = now
      if (link?.id === body.echo) { link.phase = 'verified'; link.verifiedAt = now }
    }
    let challenge
    if (path === '/v1/test') { challenge = replayNext ? lastExplicit : issue('dsh-ir-connect'); lastExplicit = challenge }
    else challenge = pending.keys().next().value || issue(null)
    return result({protocol:1,at:now,challenge})
  }
  h.engine.now = () => now
  h.engine.clientFactory = info => new BridgeClient(info,{fetch})
  return { paths, startIr:()=>issue('magpie-ir'), advance(ms){ now += ms }, current:()=>now,
    drop(value){dropTestEcho=value}, legacy(){omitShared=true}, replay(){replayNext=true} }
}
