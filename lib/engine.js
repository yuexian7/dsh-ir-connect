/** Native event adapter. Only an exact live Agent + IR ACK can wake a follow-up. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { newRequestId, bridgeHeaders, normalizeBaseUrl, HEADERS } from './protocol.js'
import { BridgeClient, discoverBridge, validateReceipt, validateAck, VERSION } from './bridge.js'
import { compilePatterns } from './match.js'
import { createSessionState, observeEvent, observeRequest, observeRequestError, evaluateContinue, markContinued, markDecision, describeState, pruneRequests, DEFAULT_LIMITS } from './state.js'
import { parseMagpieHeaders, observeMagpieResponses, ensureMagpieObserver, magpieOrigin } from './magpie-observe.js'
import { createMagpieNames } from './magpie-names.js'

function assertBridgeHealth(value) {
  if (value?.protocol !== 1 || value.name !== 'magpie-ir-bridge') throw new Error('bridge-identity-mismatch')
}
function acknowledges(health, challenge) {
  return health.acknowledgedChallenge === challenge || (Array.isArray(health.verifiedChallenges) && health.verifiedChallenges.includes(challenge))
}
function timestamp(value, now) { return Number.isSafeInteger(value) && value > 0 && value <= now ? value : 0 }
function publicLinkTest(value, now) {
  if (!value || !['magpie-ir', 'dsh-ir-connect'].includes(value.from) || !['testing', 'verified', 'expired'].includes(value.phase)) return null
  const at = timestamp(value.at, now); const verifiedAt = timestamp(value.verifiedAt, now)
  if (!at || (value.phase === 'verified' && verifiedAt < at)) return null
  return { from:value.from, phase:value.phase, at, verifiedAt:value.phase === 'verified' ? verifiedAt : 0 }
}

function isMagpieProvider(value) { return /^magpie(?:-|$)/i.test(String(value || '')) }

export class ContinueEngine {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.now = options.now ?? Date.now
    this.sdk = options.sdk
    this.fp = options.fp ?? null
    this.discover = options.discover ?? discoverBridge
    this.clientFactory = options.clientFactory ?? ((info) => new BridgeClient(info, { signal: this.abort.signal }))
    this.abort = new AbortController()
    this.calls = new AsyncLocalStorage()
    this.sessions = new Map()
    // Ignore legacy irWorkspace values: an installed IR, not a checkout, owns the bridge.
    this.settings = { enabled: options.settings?.enabled === true, infoFile: options.settings?.infoFile ?? '' }
    this.config = null
    this.connection = null
    this.client = null
    this.health = null
    this.lastSeen = 0
    this.lastFailure = 'not-tested'
    this.roundtrip = false
    this.proofAt = 0
    this.irVersion = ''
    this.upstreamBaseURL = ''
    this.lastRouting = null
    this.actualModels = new Map()
    this.actualSource = new Map()
    this.nameCache = new Map()
    this.namePending = new Set()
    this.pendingDispatch = []
    this.magpieNames = options.magpieNames ?? createMagpieNames()
    this.stopObserve = null
    this.observe = (url, headers) => this.observeResponse(url, headers)
    this.lastTest = null
    this.lastTestAt = 0
    this.pending = new Set()
    this.closed = false
  }
  state(agent) {
    // Fingerprint test sessions belong to the IR-requested test, never to continuation.
    if (this.fp?.owns?.(agent.id)) return undefined
    let slot = this.sessions.get(agent.id)
    if (slot && slot.agent !== agent) { slot.state.alive = false; this.sessions.delete(agent.id); slot = null }
    if (!slot) {
      if (this.sessions.size >= DEFAULT_LIMITS.maxSessions) {
        for (const [id, old] of this.sessions) if (!old.state.inFlight && old.state.status === 'idle') { old.state.alive = false; this.sessions.delete(id); break }
        if (this.sessions.size >= DEFAULT_LIMITS.maxSessions) return undefined
      }
      slot = { agent, state: createSessionState(agent.id, this.now()), resume: null, claimed: null }
      slot.state.status = agent.status
      this.sessions.set(agent.id, slot)
    }
    return slot
  }
  current(slot) {
    return !this.closed && !this.abort.signal.aborted && slot.state.alive && this.sessions.get(slot.agent.id) === slot
      && this.ctx.agents.get(slot.agent.id) === slot.agent && slot.agent.session.id === slot.state.sessionId
  }
  launch(job) {
    this.pending.add(job)
    job.catch(() => {}).finally(() => this.pending.delete(job))
    return job
  }
  connect(test = false) {
    if (this.closed) return Promise.resolve(false)
    // Coalesce identical checks. A click that meets a poll, or a change of discovery
    // settings, must wait and perform a new exchange on the selected bridge.
    if (this.checking) {
      if (!test && this.checkSettings === this.settings) return this.checking
      return this.checking.then(() => this.connect(test))
    }
    this.checkSettings = this.settings; this.testing = test
    const check = this.checkLink(this.settings, test).finally(() => { if(this.checking===check)this.checking = null })
    this.checking = check
    return check
  }
  resetLink() {
    this.client = null; this.connection = null; this.config = null; this.health = null; this.upstreamBaseURL = ''
    this.lastRouting = null
    this.clearIrModels()
    this.pendingDispatch = []
    this.proofAt = 0; this.roundtrip = false; this.lastSeen = 0; this.irVersion = ''
    this.linkTest = null; this.lastTest = null; this.lastTestAt = 0; this.lastFailure = 'not-tested'
  }
  async checkLink(settings, test) {
    const current = () => !this.closed && this.settings === settings
    try {
      const connection = await this.discover(undefined, { infoFile: settings.infoFile })
      if (!current()) return false
      if (this.connection?.url !== connection.url || this.connection?.token !== connection.token) {
        this.resetLink()
        this.connection = connection; this.client = this.clientFactory(connection)
        for (const slot of this.sessions.values()) { slot.state.revision++; slot.resume = null }
      }
      const client = this.client
      const heartbeat = await client.heartbeat()
      if (heartbeat.protocol !== 1) throw new Error('protocol-mismatch')
      const config = await client.config()
      if (config.config?.protocol !== 1) throw new Error('protocol-mismatch')
      let health = await client.health()
      assertBridgeHealth(health)
      let confirmed = false
      if (test) {
        if (!current()) return false
        const issued = await client.test()
        if (issued.protocol !== 1) throw new Error('protocol-mismatch')
        const challenge = issued.challenge
        const fresh = typeof challenge === 'string' && challenge.length > 0 && challenge.length <= 128 && !acknowledges(health, challenge)
        // BridgeClient.heartbeat echoes its last issued challenge; only the exact
        // challenge in the subsequent health response proves *this* action.
        const echo = await client.heartbeat()
        if (echo.protocol !== 1) throw new Error('protocol-mismatch')
        health = await client.health(); assertBridgeHealth(health)
        confirmed = fresh && acknowledges(health, challenge)
      } else if (health.linkTest?.from === 'magpie-ir' && health.linkTest.phase === 'testing' && heartbeat.challenge) {
        // Echo an IR-initiated test as soon as the polling heartbeat carries it,
        // instead of requiring the user to wait another polling period.
        if (!current()) return false
        if ((await client.heartbeat()).protocol !== 1) throw new Error('protocol-mismatch')
        health = await client.health(); assertBridgeHealth(health)
      }
      if (!current()) return false
      const now = this.now()
      this.config = config.config; this.health = health; this.lastSeen = now; this.lastFailure = ''
      this.upstreamBaseURL = typeof health.upstreamURL === 'string' ? normalizeBaseUrl(health.upstreamURL) : ''
      this.irVersion = typeof health.version === 'string' ? health.version.slice(0, 32) : ''
      this.absorbActualModels(health.actualModels)
      const proof = health.proofAt ?? health.testVerifiedAt ?? health.verifiedAt
      this.proofAt = timestamp(proof, now)
      this.roundtrip = proof === undefined && health.roundtrip === true
      this.linkTest = publicLinkTest(health.linkTest, now)
      // Drain IR's fingerprint steps in the background; the heartbeat timer stays alive.
      if (this.fp && !test) this.launch(this.fp.pump(client))
      if (test) {
        this.lastTestAt = now
        this.lastTest = { at:now, ok:confirmed, code:confirmed ? '' : 'roundtrip-unconfirmed' }
      }
      return !test || confirmed
    } catch (error) {
      if (!current()) return false
      const known = ['protocol-mismatch', 'bridge-identity-mismatch', 'bridge-http-401', 'bridge-http-403', 'bridge-token-invalid', 'bridge-info-invalid']
      const code = known.includes(error?.message) ? error.message : error?.code === 'ENOENT' ? 'ENOENT' : 'bridge-unreachable-or-invalid'
      // A historical lamp is display-only. Immediately revoke continuation authority.
      this.health = null; this.config = null; this.roundtrip = false; this.lastFailure = code
      this.clearIrModels()
      if (test) { this.lastTestAt = this.now(); this.lastTest = { at:this.lastTestAt, ok:false, code } }
      return false
    }
  }
  // IR 回执里的 provider/model 是 Magpie 每次真实尝试前的叶模型；按会话缓存供界面显示。
  absorbActualModels(list) {
    if (!Array.isArray(list)) return
    for (const item of list.slice(0, 64)) {
      const sid = item?.sessionId
      const provider = typeof item?.provider === 'string' ? item.provider.slice(0, 100) : ''
      const model = typeof item?.model === 'string' ? item.model.slice(0, 200) : ''
      if (typeof sid !== 'string' || !sid || sid.length > 128 || !provider || !model) continue
      const providerName = typeof item?.providerName === 'string' ? item.providerName.slice(0, 100) : ''
      const at = Number.isFinite(item?.at) ? item.at : 0
      const existing = this.actualModels.get(sid)
      // A response header observed by DIC describes the reply that just finished;
      // an older or equal IR snapshot must never overwrite it.
      if (existing && existing.at >= at) continue
      this.setActualModel(sid, { sessionId: sid, provider, providerName: providerName || existing?.providerName || '', model, at }, 'ir')
    }
  }
  setActualModel(sessionId, entry, source) {
    this.actualModels.delete(sessionId)
    this.actualModels.set(sessionId, entry)
    this.actualSource.set(sessionId, source)
    while (this.actualModels.size > 256) {
      const oldest = this.actualModels.keys().next().value
      this.actualModels.delete(oldest)
      this.actualSource.delete(oldest)
    }
  }
  clearIrModels() {
    for (const [sessionId, source] of [...this.actualSource]) {
      if (source !== 'ir') continue
      this.actualModels.delete(sessionId)
      this.actualSource.delete(sessionId)
    }
  }
  // Magpie 自己的响应头 X-Magpie-Provider / X-Magpie-Model 给出实际路由到的供应商与叶模型；
  // DSH 0.4 不允许插件改请求地址，因此直连 Magpie 时也必须从响应里读取，不能只靠 IR 回执。
  observeResponse(url, headers) {
    if (this.closed || this.settings.enabled !== true) return
    const parsed = parseMagpieHeaders((name) => headers.get(name))
    if (!parsed) return
    const sessionId = this.responseSession(url)
    if (!sessionId) return
    this.recordActualModel(sessionId, parsed, 'response')
  }
  responseSession(url) {
    const store = this.calls.getStore()
    if (store?.slot && this.current(store.slot)) return store.slot.agent.id
    // Runtime lost the async context: accept only a single pending agent-loop
    // dispatch for this Magpie origin; ambiguity is skipped, never guessed.
    const origin = magpieOrigin(url)
    if (!origin) return null
    const at = this.now()
    this.pendingDispatch = this.pendingDispatch.filter(p => at - p.at <= 15000)
    const matches = this.pendingDispatch.filter(p => p.origin === origin)
    return matches.length === 1 ? matches[0].sessionId : null
  }
  recordActualModel(sessionId, actual, source = 'response') {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) return
    const provider = typeof actual?.provider === 'string' ? actual.provider.slice(0, 100) : ''
    const model = typeof actual?.model === 'string' ? actual.model.slice(0, 200) : ''
    if (!provider || !model) return
    const cached = this.nameCache.get(provider)
    const known = cached && this.now() - cached.at < 60000
    this.setActualModel(sessionId, { sessionId, provider, providerName: known ? cached.name : '', model, at: this.now() }, source)
    if (!known) this.launch(this.resolveProviderName(provider))
  }
  async resolveProviderName(provider) {
    if (!provider || this.namePending.has(provider)) return
    this.namePending.add(provider)
    try {
      let name = ''
      if (this.client && this.reachable() && typeof this.client.providerName === 'function') {
        try { name = await this.client.providerName(provider) || '' } catch {}
      }
      if (!name) { try { name = await this.magpieNames.nameOf(provider) || '' } catch {} }
      this.nameCache.set(provider, { name, at: this.now() })
      if (!name) return
      for (const entry of this.actualModels.values()) if (entry.provider === provider && !entry.providerName) entry.providerName = name
    } finally { this.namePending.delete(provider) }
  }
  actualModel(sessionId) {
    return typeof sessionId === 'string' && sessionId ? (this.actualModels.get(sessionId) ?? null) : null
  }
  reachable() { const age = this.now() - this.lastSeen; return this.lastSeen > 0 && age >= 0 && age < 15000 }
  wire() {
    const on = (name, fn) => this.ctx.on(name, fn)
    on('agent/created', ({ agent }) => { this.state(agent) })
    on('agent/disposed', ({ agent }) => {
      const slot = this.sessions.get(agent.id)
      if (slot?.agent === agent) { slot.state.alive = false; slot.state.revision++; this.sessions.delete(agent.id) }
    })
    on('agent/status', ({ agent, status }) => {
      const slot = this.state(agent); if (!slot) return
      slot.state.status = status
      if (status === 'idle') this.launch(this.tryContinue(slot))
    })
    on('session/event', (session, event) => {
      const agent = this.ctx.agents.get(session.id)
      if (!agent || agent.session !== session) return
      const slot = this.state(agent); if (!slot) return
      observeEvent(slot.state, event, this.now())
      if (event.type === 'turn/start') {
        slot.claimed = null
        if (slot.resume && event.data.turn !== slot.resume.turn) slot.resume = null
        const cut = event.data.turn - 64
        for (const set of [slot.state.toolTurns, slot.state.toolErrorTurns, slot.state.continuedTurns]) for (const turn of set) if (turn < cut) set.delete(turn)
      }
      if (event.type === 'user/message' && !slot.state.ownMessageIds.has(event.data.id) && event.data.source?.kind === 'user') {
        slot.state.consecutive = 0; slot.resume = null
      }
      if (event.type === 'model/selection') slot.resume = null
    })
    on('agent/inbox/inserted', ({ agent, message }) => {
      const slot = this.state(agent); if (!slot) return
      if (!slot.state.ownMessageIds.has(message.id)) { slot.state.revision++; slot.resume = null }
    })
    on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const slot = this.state(agent); if (!slot) return
      slot.claimed = message.id
      if (slot.resume && (slot.resume.messageId !== message.id || slot.resume.turn !== turn)) slot.resume = null
    })
    on('agent/assistant-stream', ({ agent, frame }) => {
      const slot = this.state(agent); if (!slot) return
      if (frame.type === 'start') slot.state.activeAttempt = { id: frame.attemptId, turn: frame.turn, step: frame.step, revision: frame.revision }
      if (frame.type === 'end' && frame.attemptId === slot.state.activeAttempt?.id) {
        const id = frame.attemptId
        const request = [...slot.state.requests].reverse().find(r => r.attemptId === id)
        if (request) request.settlement = frame.outcome.kind
        slot.state.activeAttempt = null
      }
    })
    on('agent/request-finish', ({ agent, turn, step, config, reason }, next) => {
      if (reason.kind !== 'error' && reason.kind !== 'aborted') return next()
      const slot = this.state(agent)
      if (slot) observeRequestError(slot.state, { turn, step, provider: config.provider, failure: reason.failure, at: this.now() })
      return next()
    })
    on('llm/stream', (options, next) => {
      // WeakSet identity is the SDK's real loop marker; sessionId alone is not enough.
      if (!this.sdk.isAgentLoopRequest(options) || options.purpose !== undefined || !options.sessionId) return next()
      const agent = this.ctx.agents.get(options.sessionId)
      const slot = agent && this.state(agent)
      if (!slot || !this.current(slot)) return next()
      const scope = { slot, provider: options.provider, model: options.model, signal: options.signal }
      const local = this.calls
      // Async iterators are lazy. Bind creation AND every next/return/throw,
      // not just next() creation, so concurrent credential awaits cannot cross.
      return { [Symbol.asyncIterator]: () => {
        const iterator = local.run(scope, () => next()[Symbol.asyncIterator]())
        return {
          next: (...args) => local.run(scope, () => iterator.next(...args)),
          return: (...args) => local.run(scope, () => iterator.return ? iterator.return(...args) : Promise.resolve({ done: true })),
          throw: (...args) => local.run(scope, () => iterator.throw ? iterator.throw(...args) : Promise.reject(args[0])),
        }
      } }
    })
    on('llm-pi-ai/request-headers', (request, headers, next) => {
      if (this.settings.enabled === true) ensureMagpieObserver(this.observe)
      const scope = this.calls.getStore()
      const slot = scope?.slot
      const attempt = slot?.state.activeAttempt
      const bridgeBase = this.connection ? normalizeBaseUrl(this.connection.providerBaseURL) : ''
      const bridgeOrigin = this.connection ? (() => { try { return new URL(this.connection.providerBaseURL).origin } catch { return '' } })() : ''
      // DSH 0.4 freezes both the stream input and the final pi-ai route. Only headers are writable.
      const targetBase = normalizeBaseUrl(request.baseURL)
      // Remember an agent-loop dispatch for this Magpie origin so a response
      // header can still be attributed if the async context is lost.
      if (this.settings.enabled === true && slot && this.current(slot) && request.purpose === undefined
        && request.sessionId === slot.agent.id && request.provider === scope.provider) {
        const origin = magpieOrigin(request.baseURL)
        if (origin) {
          const at = this.now()
          this.pendingDispatch = this.pendingDispatch.filter(p => at - p.at <= 15000)
          if (!this.pendingDispatch.some(p => p.origin === origin && p.sessionId === slot.agent.id)) this.pendingDispatch.push({ origin, sessionId: slot.agent.id, at })
        }
      }
      if (this.settings.enabled === true && this.connection && this.config && this.now() - this.lastSeen < 15000
        && slot && this.current(slot) && !scope.signal?.aborted && request.purpose === undefined
        && request.sessionId === slot.agent.id && request.provider === scope.provider && request.model === scope.model
        && attempt && attempt.turn === slot.state.openTurn) {
        if (targetBase !== bridgeBase && targetBase !== bridgeOrigin) {
          if (isMagpieProvider(request.provider) && this.upstreamBaseURL) {
            try {
              if (new URL(targetBase).origin === new URL(this.upstreamBaseURL).origin) this.lastRouting = 'direct'
            } catch {}
          }
          return next()
        }
        if (isMagpieProvider(request.provider)) this.lastRouting = 'bridge'
        const requestId = newRequestId()
        const privateHeaders = bridgeHeaders({ requestId, sessionId: slot.agent.id, token: this.connection.token })
        for (const [key, value] of Object.entries(privateHeaders)) headers.set(key, value)
        observeRequest(slot.state, { requestId, turn: attempt.turn, step: attempt.step, provider: request.provider, model: request.model, baseURL: request.baseURL, at: this.now() })
        const issued = slot.state.requests.at(-1); issued.attemptId = attempt.id; issued.settlement = null
        const resume = slot.resume
        if (resume && slot.claimed === resume.messageId && attempt.turn === resume.turn && resume.provider === request.provider && resume.model === request.model) {
          headers.set(HEADERS.resumeId, resume.requestId)
          slot.resume = null // one inference call only, never a future normal message
        }
      }
      return next()
    })
    this.stopObserve = observeMagpieResponses(this.observe)
  }
  facts(slot) {
    const config = this.config
    const messagePatterns = compilePatterns(config?.upstreamMessage?.keywords).patterns
    const contentPatterns = compilePatterns(config?.upstreamContent?.keywords).patterns
    return {
      now: this.now(), enabled: this.settings.enabled === true, limits: this.settings.limits,
      ir: { healthy: Boolean(config) && this.now() - this.lastSeen < 15000, ...config },
      messagePatterns, contentPatterns, agentIdle: slot.agent.status === 'idle' && slot.state.status === 'idle',
      sessionAlive: this.current(slot),
    }
  }
  async tryContinue(slot) {
    const state = slot.state
    pruneRequests(state, this.now())
    const decision = evaluateContinue(state, this.facts(slot))
    markDecision(state, { ...decision, at: this.now() })
    if (decision.action !== 'continue') return false
    const issued = state.requests.find(r => r.requestId === decision.requestId)
    if (!issued || issued.settlement !== 'committed') { state.lastDecision.code = 'attempt-uncommitted'; return false }
    if (slot.agent.inbox.nextTurn.length || slot.agent.inbox.nextStep.length) { state.lastDecision.code = 'pending-input'; return false }
    const revision = state.revision
    const client = this.client
    const unchanged = (signal) => this.current(slot) && !signal?.aborted && this.client === client && state.revision === revision
      && this.settings.enabled === true && slot.agent.status === 'idle'
      && slot.agent.inbox.nextTurn.length === 0 && slot.agent.inbox.nextStep.length === 0
    state.inFlight = true
    try {
      await slot.agent.runMaintenance(async (signal) => {
        if (!unchanged(signal)) throw new Error('changed')
        const envelope = await client.receipt(decision.requestId, signal)
        const proof = validateReceipt(envelope, { requestId: decision.requestId, sessionId: slot.agent.id }, this.now())
        if (!proof.ok) throw new Error(proof.code)
        const receipt = proof.receipt
        // Completed ordinary text may never use an error-message receipt.
        if (state.lastTurnEnd.reason.kind === 'completed' && receipt.source !== 'content') throw new Error('normal-completion')
        if (receipt.source !== decision.source) throw new Error('receipt-source-mismatch')
        const currentConfig = await client.config()
        if (!unchanged(signal) || currentConfig.config?.protocol !== 1) throw new Error('changed')
        const guard = receipt.source === 'content' ? currentConfig.config.upstreamContent : currentConfig.config.upstreamMessage
        if (guard?.enabled !== true) throw new Error('guard-disabled')
        const ack = await client.defer(receipt, signal)
        const applied = validateAck(ack, receipt, this.now())
        if (!applied.ok) throw new Error(applied.code)
        if (!unchanged(signal)) throw new Error('changed')
        // Exact current route must still be the request's original alias/group.
        const choice = slot.agent.model.current()
        if (!choice || choice.provider !== issued.provider || choice.model !== issued.model) throw new Error('model-changed')
        const message = this.sdk.createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'ir-connect' } })
        state.ownMessageIds.add(message.id)
        while (state.ownMessageIds.size > 64) state.ownMessageIds.delete(state.ownMessageIds.values().next().value)
        slot.resume = { messageId: message.id, requestId: receipt.requestId, turn: decision.turn + 1, provider: issued.provider, model: issued.model }
        // Consume before any reentrant observer can dispatch a second continuation.
        markContinued(state, { turn: decision.turn, messageId: message.id, at: this.now() })
        state.lastDecision = { action: 'continue', code: 'ir-confirmed', at: this.now(), requestId: decision.requestId }
        slot.agent.followup(message)
      })
      return true
    } catch (error) {
      slot.resume = null
      const known = ['receipt-identity-mismatch','receipt-not-eligible','receipt-target-missing','receipt-expired','receipt-invalid','defer-not-proven','defer-expired','receipt-source-mismatch','normal-completion','changed','guard-disabled','model-changed']
      state.lastDecision = { action: 'skip', code: known.includes(error?.message) ? error.message : 'handshake-failed', at: this.now(), requestId: decision.requestId }
      return false
    } finally { state.inFlight = false }
  }
  status() {
    const now = this.now()
    const linked = this.reachable()
    // IR 的 proofAt 只在它真的收到本机 echo 时推进；超过 2 分钟就不再算数。
    // 老 IR 没有 proofAt 时退回 roundtrip，并要求本次握手仍然新鲜。
    const proved = this.proofAt > 0 ? now >= this.proofAt && now - this.proofAt < 120000 : this.roundtrip === true && linked
    const untried = this.lastFailure === 'not-tested'
    return {
      version: VERSION,
      enabled: this.settings.enabled === true, infoFile: this.settings.infoFile ?? '',
      proxyURL: this.connection?.providerBaseURL ?? '',
      bridgeURL: this.connection?.url ?? '',
      irVersion: this.irVersion,
      connected: linked,
      routing: this.lastRouting,
      // 三态灯：绿=眼下有证据，黄=还没测过，红=测了不通。两侧各自计时，互不冒充。
      lamps: { dshToIr: linked ? 'green' : untried ? 'amber' : 'red',
        irToDsh: proved ? 'green' : untried ? 'amber' : 'red' },
      proofAt: this.proofAt || 0,
      linkTest: this.linkTest ?? null,
      lastTest: this.lastTest ?? null,
      lastTestAt: this.lastTestAt ?? 0,
      warning: '只会转发本机 Magpie；不会自动修改 DSH 模型配置。连通灯不等于本次模型已置后。',
      config: this.config, error: this.lastFailure,
      fingerprint: this.fp?.status?.() ?? null,
      sessions: [...this.sessions.values()].map(s => describeState(s.state)),
    }
  }
  async dispose() {
    this.closed = true; this.abort.abort('plugin-disposed')
    await this.fp?.dispose?.()
    for (const slot of this.sessions.values()) { slot.state.alive = false; slot.state.revision++; slot.resume = null }
    clearInterval(this.timer)
    await Promise.allSettled([...this.pending, this.checking].filter(Boolean))
    try { this.stopObserve?.() } catch {}
    this.calls.disable()
  }
  start() {
    this.wire()
    this.launch(this.connect())
    this.timer = setInterval(() => this.launch(this.connect()), 4000)
    this.timer.unref?.()
  }
}
