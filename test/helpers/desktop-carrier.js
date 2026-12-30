/** Test-only contract of DSH Desktop 0.2.2-rc.5 forwardWebRequest and Host admission.
 * No listeners, real desktop, cookie store, login, or network. Only the admitting
 * fixture knows the synthetic credential; no credential is ever part of plugin data.
 */
export function localCarrier(routes = new Map()) {
  const origin = 'http://127.0.0.1:58875'
  const host = new URL(origin).host
  const browserPeer = { id:'fixture-browser', principal:{kind:'owner'} };const desktopPeer={id:'fixture-desktop-owner',principal:{kind:'owner'}}
  const connection = { browserPeer, admit(req) {
    if (req.headers.cookie === 'synthetic=owner') return { peer:desktopPeer }
    if (req.headers.cookie === 'synthetic=other') return { peer:{id:'other', principal:{kind:'guest'}} }
    return { rejection:401 }
  } }
  const webServer = { getOrigin:() => origin, register(route) { routes.set(route.path,route.handler); return () => routes.delete(route.path) } }
  async function http(path, {method='GET', headers={}, body, remoteAddress='127.0.0.1'} = {}) {
    const route = routes.get(new URL(path,'http://127.0.0.1').pathname); if (!route) return new Response(null,{status:404})
    const req = { method, url:path, socket:{remoteAddress}, headers:{host,...headers}, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(body) } }
    let status = 0, outgoing, text
    await route(req,{writeHead(code, h) { status = code; outgoing = h }, end(value) { text = value }})
    return new Response(text,{status,headers:outgoing})
  }
  // Equivalent to the main-process path and identity transform, including rejection
  // before forwarding. Renderer-supplied cookie/authority provenance cannot survive.
  function desktopFetch(input, init = {}) {
    const source = new URL(input,'dsh-app://app/')
    const h = new Headers(init.headers); const origin = h.get('origin')
    if (source.protocol !== 'dsh-app:' || source.hostname !== 'app' || (origin !== null && origin !== 'dsh-app://app')) return Promise.resolve(new Response(null,{status:403}))
    for (const name of ['host','cookie','origin','sec-fetch-site']) h.delete(name)
    h.set('cookie','synthetic=owner')
    return http(source.pathname + source.search,{...init,headers:Object.fromEntries(h)})
  }
  return { routes, origin, webServer, connection, http, desktopFetch }
}
