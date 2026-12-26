import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeClient, discoverBridge, validateReceipt, validateAck } from '../lib/bridge.js'

const TOKEN = 'd'.repeat(64)
const RID = 'e'.repeat(32)

/** A real loopback HTTP server speaking the agreed IR bridge API. */
async function bridgeServer(handler) {
  const server = createServer((req, res) => {
    let size = 0; const chunks = []
    req.on('data', (chunk) => { size += chunk.length; chunks.push(chunk) })
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
      const answer = handler({ method: req.method, url: req.url, headers: req.headers, body })
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
      res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: 'http://127.0.0.1:' + port, close: () => new Promise((resolve) => server.close(resolve)) }
}

async function workspace(url, token = TOKEN) {
  const dir = await mkdtemp(join(tmpdir(), 'uac-'))
  await writeFile(join(dir, '.ir-bridge-info.json'), JSON.stringify({ v: 1, url, token, pid: 1, version: '0.9.0' }))
  return dir
}

test('discovery reads only a bounded local info file and derives the provider base URL', async () => {
  const dir = await workspace('http://127.0.0.1:34679')
  const found = await discoverBridge(dir)
  assert.equal(found.providerBaseURL, 'http://127.0.0.1:34679/v1')
  assert.equal(found.token, TOKEN)
})

test('discovery refuses a non-loopback or malformed info file', async () => {
  await assert.rejects(discoverBridge(await workspace('http://10.0.0.5:34679')), /bridge-info-invalid/)
  await assert.rejects(discoverBridge(await workspace('http://127.0.0.1:34679', 'short')), /bridge-token-invalid/)
  await assert.rejects(discoverBridge(await workspace('http://127.0.0.1:34679/v1')), /bridge-info-invalid/)
  await assert.rejects(discoverBridge(join(tmpdir(), 'does-not-exist-uac'), { homeDir: join(tmpdir(),'also-missing-uac') }), /ENOENT/)
})

test('home fallback is used only if workspace info is absent; explicit selection is authoritative', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'uac-home-'))
  const dir = join(homeDir, '.config', 'magpie')
  await mkdir(dir, { recursive: true })
  const infoFile = join(dir, 'ir-bridge.json')
  await writeFile(infoFile, JSON.stringify({ v: 1, url: 'http://127.0.0.1:34679', token: TOKEN }))
  assert.equal((await discoverBridge(undefined, { homeDir })).infoPath, infoFile)
  const missing = join(homeDir, 'missing')
  assert.equal((await discoverBridge(missing, { homeDir })).providerBaseURL, 'http://127.0.0.1:34679/v1')
  assert.equal((await discoverBridge(missing, { infoFile })).token, TOKEN)
  await assert.rejects(discoverBridge(missing, { homeDir, infoFile: join(homeDir, 'missing.json') }), /ENOENT/)
  const badWorkspace = await workspace('http://remote.example:1234')
  await assert.rejects(discoverBridge(badWorkspace, { homeDir }), /bridge-info-invalid/)
})

test('every call carries the bearer and never a prompt', async () => {
  const seen = []
  const server = await bridgeServer((req) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: req.body })
    if (req.url === '/v1/health') return { body: { ok: true, name: 'magpie-ir-bridge', protocol: 1 } }
    if (req.url === '/v1/config') return { body: { ok: true, config: { protocol: 1 } } }
    if (req.url.startsWith('/v1/receipt')) return { body: { ok: true, receipt: null } }
    if (req.url === '/v1/defer') return { body: { ok: true, applied: false } }
    return { body: { ok: true, protocol: 1, challenge: 'c1' } }
  })
  try {
    const client = new BridgeClient(await discoverBridge(await workspace(server.url)))
    await client.heartbeat(); await client.health(); await client.config(); await client.receipt(RID)
    await client.defer({ requestId: RID, sessionId: 's-1', provider: 'magpie', model: 'auto', source: 'message', reason: 'status:502', status: 502 })
    assert.equal(seen.length, 5)
    for (const call of seen) assert.equal(call.auth, 'Bearer ' + TOKEN)
    assert.equal(JSON.stringify(seen.map((call) => call.body)).includes('messages'), false)
    const defer = seen.at(-1).body
    assert.deepEqual(Object.keys(defer).sort(), ['model', 'provider', 'requestId', 'sessionId', 'source'])
  } finally { await server.close() }
})

test('a challenge is echoed on the next heartbeat', async () => {
  const bodies = []
  const server = await bridgeServer((req) => {
    bodies.push(req.body)
    return { body: { ok: true, protocol: 1, challenge: bodies.length === 1 ? 'ch-1' : '' } }
  })
  try {
    const client = new BridgeClient(await discoverBridge(await workspace(server.url)))
    await client.heartbeat(); await client.heartbeat(); await client.heartbeat()
    assert.equal(bodies[0].echo, undefined)
    assert.equal(bodies[1].echo, 'ch-1')
    assert.equal(bodies[2].echo, undefined)
    assert.equal(bodies[0].peer, 'dsh-ir-connect')
  } finally { await server.close() }
})

test('the config revision is acknowledged on the next heartbeat', async () => {
  const bodies = []
  const server = await bridgeServer((req) => {
    bodies.push(req.body)
    if (req.url === '/v1/config') return { body: { ok: true, config: { protocol: 1 }, revision: 'rev-1' } }
    return { body: { ok: true, protocol: 1, challenge: '' } }
  })
  try {
    const client = new BridgeClient(await discoverBridge(await workspace(server.url)))
    await client.heartbeat()
    assert.equal(bodies[0].configAck, undefined)
    await client.config()
    await client.heartbeat()
    assert.equal(bodies.at(-1).configAck, 'rev-1')
  } finally { await server.close() }
})

test('refusals, timeouts, bad JSON and oversized bodies become codes, not echoed text', async () => {
  const server = await bridgeServer((req) => {
    if (req.url === '/v1/health') return { status: 401, body: { ok: false, error: 'unauthorized' } }
    if (req.url === '/v1/config') return { body: '{not json' }
    return { body: { ok: true, padding: 'x'.repeat(70000) } }
  })
  try {
    const client = new BridgeClient(await discoverBridge(await workspace(server.url)), { timeoutMs: 2000 })
    await assert.rejects(client.health(), /bridge-http-401/)
    await assert.rejects(client.config(), /bridge-invalid-json/)
    await assert.rejects(client.heartbeat(), /bridge-response-too-large/)
  } finally { await server.close() }
})

test('an unresponsive bridge times out instead of hanging the turn', async () => {
  const server = createServer(() => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const client = new BridgeClient(await discoverBridge(await workspace('http://127.0.0.1:' + server.address().port)), { timeoutMs: 150 })
    await assert.rejects(client.health())
  } finally { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)) }
})

test('receipt validation is exact about identity, terminality, eligibility, target and expiry', () => {
  const now = Date.now()
  const receipt = { requestId: RID, sessionId: 's-1', source: 'message', eligible: true, terminal: true, provider: 'magpie', model: 'auto', reason: 'status:502', status: 502, expiresAt: now + 60000 }
  const expected = { requestId: RID, sessionId: 's-1' }
  assert.equal(validateReceipt({ ok: true, receipt }, expected, now).ok, true)
  assert.equal(validateReceipt({ ok: true, receipt: { ...receipt, requestId: 'f'.repeat(32) } }, expected, now).code, 'receipt-identity-mismatch')
  assert.equal(validateReceipt({ ok: true, receipt: { ...receipt, sessionId: 's-2' } }, expected, now).code, 'receipt-identity-mismatch')
  assert.equal(validateReceipt({ ok: true, receipt: { ...receipt, terminal: false } }, expected, now).code, 'receipt-not-eligible')
  assert.equal(validateReceipt({ ok: true, receipt: { ...receipt, eligible: false } }, expected, now).code, 'receipt-not-eligible')
  assert.equal(validateReceipt({ ok: true, receipt: { ...receipt, model: '' } }, expected, now).code, 'receipt-target-missing')
  assert.equal(validateReceipt({ ok: true, receipt: { ...receipt, expiresAt: now - 1 } }, expected, now).code, 'receipt-expired')
  assert.equal(validateReceipt({ ok: true, receipt: { ...receipt, status: 0 } }, expected, now).code, 'receipt-invalid')
  assert.equal(validateReceipt({ ok: true, receipt: null }, expected, now).code, 'receipt-identity-mismatch')
})

test('a defer acknowledgement must echo the exact target and carry a live revision', () => {
  const now = Date.now()
  const receipt = { requestId: RID, sessionId: 's-1', provider: 'magpie', model: 'auto' }
  const ack = { ok: true, applied: true, requestId: RID, sessionId: 's-1', provider: 'magpie', model: 'auto', revision: 'r1', until: now + 1000 }
  assert.equal(validateAck(ack, receipt, now).ok, true)
  assert.equal(validateAck({ ...ack, applied: false }, receipt, now).code, 'defer-not-proven')
  assert.equal(validateAck({ ...ack, requestId: 'f'.repeat(32) }, receipt, now).code, 'defer-not-proven')
  assert.equal(validateAck({ ...ack, model: 'other' }, receipt, now).code, 'defer-not-proven')
  assert.equal(validateAck({ ...ack, revision: '' }, receipt, now).code, 'defer-expired')
  assert.equal(validateAck({ ...ack, until: now - 1 }, receipt, now).code, 'defer-expired')
})
