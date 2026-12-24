/** IR-initiated fingerprint test host: three chat sessions in the default workspace. */
// The IR plugin owns the challenge text and the reference bank; this module only
// carries the request model + reasoning effort into real DSH chat sessions and
// returns each reply separately from the prompt that produced it.
import { randomUUID } from 'node:crypto'
import { FpOutbox } from './outbox.js'
import { deleteFingerprintSession } from './fp-cleanup.js'

/** Sessions opened for one fingerprint job. */
export const FP_SESSIONS = 3
/** How long one reply may take before the session is interrupted. */
export const FP_REPLY_TIMEOUT_MS = 240_000
/** Upper bound on a challenge prompt forwarded from IR. */
const PROMPT_MAX = 8000
const TEXT_MAX = 24_000
const ERROR_MAX = 400
const STEP_MEMORY = 48

function textOf(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
}
function errorText(reason) {
  const error = reason?.error
  const raw = typeof error === 'string' ? error : error?.message || error?.code || reason?.kind || 'error'
  return String(raw).replace(/\b(?:Bearer\s+|sk-)[A-Za-z0-9._-]+/gi, '[hidden]').slice(0, ERROR_MAX)
}
function codeOf(error) {
  const message = String(error?.message || error || 'fingerprint-failed')
  return message.replace(/\b(?:Bearer\s+|sk-)[A-Za-z0-9._-]+/gi, '[hidden]').slice(0, 240)
}
/**
 * 判断一次发送失败是不是「桥接整体不可达」。
 *
 * 为什么区分：桥接不可达时后面的条目必然也发不出去，继续重试只是白等超时；
 * 而单条结果被拒（例如 IR 明确返回 ok !== true）属于这一条的问题，
 * 不应该把后面已经能发的结果一起堵住。
 */
function isTransportFailure(error) {
  const message = String(error?.message || '')
  if (/^bridge-http-/.test(message)) return true
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'].includes(error?.code)) return true
  if (error?.name === 'TypeError' && /fetch|network|socket/i.test(String(error?.cause?.code || error?.message || ''))) return true
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return true
  return false
}

export class FingerprintHost {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.sdk = options.sdk
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? FP_REPLY_TIMEOUT_MS
    this.catalogTtlMs = options.catalogTtlMs ?? 60_000
    this.jobs = new Map()
    this.ownedSessions = new Map()
    this.waiting = new Map()
    this.reported = new Map()
    this.pumping = false
    this.closed = false
    this.disabled = options.disabled === true
    this.catalog = null
    this.catalogAt = 0
    this.catalogSent = ''
    this.lastError = ''
    this.phase = ''
    // 结果投递箱：把「已执行完成、尚未被 IR 确认」的结果落盘。
    // 只有显式给出 outboxPath 时才写磁盘；默认是纯内存，避免测试或临时实例污染真实状态目录。
    this.outbox = options.outbox instanceof FpOutbox
      ? options.outbox
      : new FpOutbox({ path: options.outboxPath ?? null, now: options.now ?? Date.now })
    this.off = typeof ctx.on === 'function' ? ctx.on('session/event', (session, event) => this.onEvent(session, event)) : undefined
  }

  /** True for every session opened by a fingerprint job (excluded from continuation). */
  owns(sessionId) {
    for (const job of this.jobs.values()) if (job.sessions.includes(sessionId)) return true
    return false
  }

  status() {
    const jobs = [...this.jobs.values()].map(job => ({
      jobId: job.id, phase: job.phase, round: job.round, sessions: [...job.sessions],
      slots: job.slots.map(slot => ({ slot: slot.slot, round: slot.round, state: slot.state, ok: slot.state === 'done', ms: slot.ms ?? 0, error: slot.error ?? '', prompt: slot.prompt ?? '', text: slot.text ?? '' })),
    }))
    return { active: this.pumping || jobs.length > 0, phase: this.phase, jobs, lastError: this.lastError, catalogAt: this.catalogAt, outbox: this.outbox.stats() }
  }

  onEvent(session, event) {
    const waiter = this.waiting.get(session?.id)
    if (!waiter) return
    const data = event?.data ?? {}
    if (event.type === 'turn/start') {
      if (waiter.turn === null) waiter.turn = data.turn
      return
    }
    if (event.type === 'assistant/message') {
      if (waiter.turn !== null && data.turn !== waiter.turn) return
      const text = textOf(data.message)
      if (text.trim()) waiter.text = text
      return
    }
    if (event.type === 'turn/end') {
      if (waiter.turn !== null && data.turn !== waiter.turn) return
      const kind = data.reason?.kind ?? ''
      if (kind === 'completed') this.settle(waiter.sessionId, { ok: true, text: waiter.text })
      else this.settle(waiter.sessionId, { ok: false, error: errorText(data.reason) || kind || 'turn-failed', cancelled: kind === 'aborted' })
    }
  }

  /** Settle one pending reply exactly once. */
  settle(sessionId, result) {
    const waiter = this.waiting.get(sessionId)
    if (!waiter || waiter.done) return
    waiter.done = true
    clearTimeout(waiter.timer)
    this.waiting.delete(sessionId)
    waiter.resolve({ turn: waiter.turn, ms: Math.max(0, this.now() - waiter.at), ...result })
  }

  /** Send one prompt into an already created chat session and wait for its turn to end. */
  ask(agent, slot, prompt, jobId) {
    return new Promise((resolve) => {
      const sessionId = agent.id
      const message = this.sdk.createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })
      const waiter = { sessionId, jobId, slot, turn: null, text: '', at: this.now(), done: false, resolve, timer: null }
      waiter.timer = setTimeout(() => {
        this.settle(sessionId, { ok: false, error: '模型回复超时（' + Math.round(this.timeoutMs / 1000) + ' 秒）', cancelled: false })
        try { agent.cancel({ kind: 'user' }) } catch {}
      }, this.timeoutMs)
      waiter.timer.unref?.()
      this.waiting.set(sessionId, waiter)
      try { agent.followup(message) } catch (error) {
        this.settle(sessionId, { ok: false, error: codeOf(error) })
      }
    })
  }

  /** Interrupt every reply of one job (IR cancelled the test). */
  cancelJob(jobId) {
    for (const waiter of [...this.waiting.values()]) {
      if (waiter.jobId !== jobId) continue
      const agent = this.ctx.agents.get(waiter.sessionId)
      this.settle(waiter.sessionId, { ok: false, error: '已取消', cancelled: true })
      try { agent?.cancel?.({ kind: 'user' }) } catch {}
    }
  }

  async defaultWorkspace() {
    const registry = this.ctx.get?.('workspaceRegistry') ?? this.ctx.workspaceRegistry
    if (!registry) throw new Error('DSH 没有工作区服务')
    let workspace
    try {
      const controller = this.ctx.get?.('workspaceController')
      if (controller && typeof controller.initializeDefault === 'function') {
        const value = await controller.initializeDefault(AbortSignal.timeout(10_000))
        const id = value?.workspace?.workspaceId
        if (id) workspace = registry.get(id)
      }
    } catch {}
    if (!workspace) {
      try {
        const os = await import('node:os')
        const path = await import('node:path')
        workspace = await registry.initializeDefault(async () => path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace'))
      } catch {}
    }
    if (!workspace) {
      const list = registry.list()
      workspace = list.find(w => /(^|[\\/])default-workspace$/i.test(String(w.path || ''))) ?? list[0]
    }
    if (!workspace) throw new Error('找不到 DSH 默认工作区')
    return workspace
  }

  async openSessions(step) {
    // A new job replaces any earlier session triple still held here.
    for (const old of [...this.jobs.values()]) {
      for (const id of old.sessions) await this.cleanupSession(id)
      this.jobs.delete(old.id)
    }
    const controller = this.ctx.get?.('sessionController') ?? this.ctx.sessionController
    if (typeof this.ctx.agents.create !== 'function' && (!controller || typeof controller.create !== 'function')) throw new Error('DSH 没有会话服务')
    const workspace = await this.defaultWorkspace()
    const model = step.model || {}
    const provider = String(model.provider || '')
    const modelId = String(model.model || '')
    const effort = typeof model.reasoningEffort === 'string' && model.reasoningEffort ? model.reasoningEffort : undefined
    if (!provider || !modelId) throw new Error('请求缺少模型')
    const sessions = []
    for (let i = 0; i < FP_SESSIONS; i++) {
      let created
      if (typeof this.ctx.agents.create === 'function') {
        const presets = this.ctx.get?.('agentPresets')
        if (!presets) throw new Error('DSH 没有聊天预设服务')
        const preset = await presets.resolve('chat')
        const sessionId = 'session-' + randomUUID()
        const handle = await this.ctx.agents.create({ sessionId, agentOptions: { provider, model: modelId, ...(effort === undefined ? {} : { reasoningEffort: effort }) },
          meta: { cwd: workspace.path, agentPreset: preset.id }, setup: async (agentCtx) => { await presets.mount(agentCtx, preset.id) } })
        this.ownedSessions.set(sessionId, { sessionId, handle, workspace })
        try { await workspace.attachSession(sessionId) } catch (error) { await this.cleanupSession(sessionId); throw error }
        created = { sessionId }
      } else {
        // Memory-only compatibility harnesses; a real persistence deployment must own a handle.
        if (this.ctx.get?.('sessionPersistence') || this.ctx.sessionPersistence) throw new Error('DIC 无法持有会话清理权限')
        created = await controller.create({ workspaceId: workspace.id, agentPreset: 'chat' })
      }
      const sessionId = String(created.sessionId)
      sessions.push(sessionId)
      try {
        const owned = this.ownedSessions.get(sessionId)
        if (owned) owned.handle.agent.model.select({ provider, model: modelId, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
        else await controller.selectModel({ sessionId, provider, model: modelId, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
      } catch (error) {
        for (const id of sessions) { try { await this.cleanupSession(id) } catch {} }
        throw error
      }
      try { await controller.rename({ sessionId, title: 'IR指纹 ' + (i + 1) + '/3 · ' + (model.label || modelId) }) } catch {}
    }
    const job = { id: step.jobId, phase: 'opened', round: 0, sessions, slots: [], startedAt: this.now() }
    this.jobs.set(step.jobId, job)
    this.phase = 'running'
    return { ok: true, sessions: [...sessions] }
  }

  async archive(sessionId) {
    const registry = this.ctx.get?.('workspaceRegistry') ?? this.ctx.workspaceRegistry
    if (!registry) return
    await registry.archiveSession(sessionId, { stopActivity: true })
  }

  async cleanupSession(sessionId) {
    const owned = this.ownedSessions.get(sessionId)
    if (owned) {
      await deleteFingerprintSession(this.ctx, owned)
      this.ownedSessions.delete(sessionId)
      return true
    }
    if (this.ctx.get?.('sessionPersistence') || this.ctx.sessionPersistence) throw new Error('cleanup-ownership-unproven')
    await this.archive(sessionId)
    return false
  }

  async runAsk(step, client) {
    const job = this.jobs.get(step.jobId)
    const slots = Array.isArray(step.slots) ? step.slots : []
    if (!job) return { ok: false, error: 'DIC 没有这次测试的会话（可能已重启）', results: [] }
    job.round = Number(step.round) || job.round
    job.roundSlots = []
    job.phase = 'asking'
    const watch = setInterval(() => {
      if (typeof client.fpControl !== 'function') return
      client.fpControl(step.jobId).then(value => { if (value?.cancel) this.cancelJob(step.jobId) }).catch(() => {})
    }, 1500)
    watch.unref?.()
    try {
      const results = await Promise.all(slots.map(async (slot, index) => {
        const sessionId = job.sessions[Math.min(slot.slot ?? index, job.sessions.length - 1)]
        const agent = this.ctx.agents.get(sessionId)
        const prompt = String(slot.prompt ?? '').slice(0, PROMPT_MAX)
        const record = { slot: slot.slot ?? index, round: job.round, state: 'running', prompt, text: '', error: '', ms: 0, at: this.now() }
        job.roundSlots.push(record)
        const outcome = agent ? await this.ask(agent, slot, prompt, step.jobId) : { ok: false, error: '会话不存在', text: '', ms: 0 }
        record.state = outcome.ok ? 'done' : (outcome.cancelled ? 'cancelled' : 'failed'); record.text = String(outcome.text || '').slice(0, TEXT_MAX); record.error = outcome.ok ? '' : String(outcome.error || '').slice(0, ERROR_MAX); record.ms = outcome.ms
        job.slots.push(record)
        const result = { slot: slot.slot ?? index, sessionId, ok: outcome.ok === true, cancelled: outcome.cancelled === true, text: record.text, error: record.error, ms: outcome.ms }
        // Best-effort progress; the durable final round result remains authoritative.
        try { await client.fpProgress?.({ kind: 'ask', stepId: step.id, jobId: step.jobId, partial: true, result }) } catch {}
        return result
      }))
      return { ok: true, round: step.round, results }
    } finally { clearInterval(watch) }
  }

  async runArchive(step) {
    const job = this.jobs.get(step.jobId)
    if (!job) return { ok: false, archived: [], deleted: [], failed: [{ error: 'cleanup-job-ownership-unproven' }] }
    const sessions = job.sessions
    const archived = []
    const deleted = []
    const failed = []
    this.cancelJob(step.jobId)
    for (const sessionId of sessions) {
      try {
        if (await this.cleanupSession(sessionId)) deleted.push(sessionId)
        archived.push(sessionId) // legacy wire receipt; deleted distinguishes actual disk removal
      } catch (error) { failed.push({ sessionId, error: codeOf(error) }) }
    }
    if (!failed.length) this.jobs.delete(step.jobId)
    for (const key of [...this.reported.keys()]) if (!key.startsWith(step.jobId)) this.reported.delete(key)
    this.phase = ''
    return { ok: failed.length === 0, archived, deleted, failed }
  }

  async execute(step, client) {
    if (step.kind === 'open') return await this.openSessions(step)
    if (step.kind === 'ask') return await this.runAsk(step, client)
    if (step.kind === 'archive') return await this.runArchive(step)
    return { ok: false, error: 'unknown-step' }
  }

  async runStep(step, client) {
    const key = step.jobId + ':' + step.id
    // 读回投递箱（幂等加载，重启后这里就是恢复点）。
    await this.outbox.load()
    // 幂等的第一道闸：投递箱里已经有的结果说明这一步**已经执行过**，
    // 绝不能因为断线重连就再执行一次副作用（重开会话 / 重发问题 / 重复归档）。
    const entry = this.outbox.get(key)
    let result = entry?.result ?? this.reported.get(key)
    if (!result) {
      try { result = await this.execute(step, client) } catch (error) { result = { ok: false, error: codeOf(error) } }
      result = { ...result, kind: step.kind, stepId: step.id, jobId: step.jobId }
      // 先落盘再发送：顺序不能反。
      // 先发送的话，进程在「发送成功、还没记住」之间被杀，重连后 IR 会重发同一个 step.id，
      // DIC 会把副作用**再执行一遍**（再开 3 个会话、再问一遍），造成重复采样。
      // 先落盘则最坏情况只是重发结果——IR 按 stepId 去重，重发是允许的。
      await this.outbox.put({ key, jobId: step.jobId, stepId: step.id, kind: step.kind, result })
      this.reported.set(key, result)
      if (this.reported.size > STEP_MEMORY) this.reported.delete(this.reported.keys().next().value)
    }
    // IR 重新下发同一步（它自己的落盘可能落后）时，这条结果必须重新变成「待投递」，
    // 否则这次回报失败后就再也不会被补发。
    if (entry && entry.state === 'confirmed') await this.outbox.reopen(key)
    // 发送结果。发送失败（桥接不可达）时**不能**把结果丢掉：
    // 结果留在 outbox 里，等下一轮 pump 的 flushOutbox 补发。
    // 旧实现在这里就把 archive 结果从缓存里删掉，导致归档完成通知永久丢失。
    await client.fpResult(result)
    // 只有 IR 明确接收（fpResult 成功返回）之后，才把这条结果从「待投递」降级为「已确认」。
    // 顺序同样不能反：先删后发会在发送失败时永久丢结果。
    await this.outbox.confirm(key)
  }

  /**
   * 补发投递箱里尚未被 IR 确认的结果。
   *
   * 为什么在领取新步骤之前做：IR 侧的 broker 按 step.id 顺序推进，
   * 迟到的旧结果会被它当作「stale」忽略；补发必须排在领取新步骤前面，
   * 否则新一轮的步骤会先被领取，IR 的进度就乱序了。
   *
   * 失败处理：一条发不出去就停下来（桥接多半整体不可达），其余条目原样留在箱里，
   * 下一轮 pump 再补。补发是幂等的——IR 按 stepId 去重，重发同一条结果不会重复计分。
   *
   * @returns {number} 本轮成功补发的条数
   */
  async flushOutbox(client) {
    await this.outbox.load()
    const pending = this.outbox.pending()
    let sent = 0
    for (const entry of pending) {
      if (this.closed) break
      try {
        await client.fpResult(entry.result)
      } catch (error) {
        this.lastError = codeOf(error)
        // 桥接整体不可达：后面的条目也发不出去，本轮到此为止，等下一轮 pump 再补。
        if (isTransportFailure(error)) break
        // 单条被拒：留下这一条继续往下试，不让一条坏结果堵住后面已经能发的结果。
        continue
      }
      await this.outbox.confirm(entry.key)
      sent += 1
    }
    return sent
  }

  /** Publish the selectable DSH model catalog to IR (bounded). */
  async refreshCatalog(client) {
    if (this.catalog && this.now() - this.catalogAt < this.catalogTtlMs) {
      if (this.catalogSent !== this.catalogKey) { await client.fpCatalog(this.catalog); this.catalogSent = this.catalogKey }
      return
    }
    const llm = this.ctx.llm
    if (!llm || typeof llm.listProviders !== 'function') return
    const providers = []
    let total = 0
    for (const provider of (llm.listProviders() || []).slice(0, 20)) {
      let models = []
      try { models = await llm.listModels(provider.id) } catch { continue }
      const rows = []
      for (const model of (models || []).slice(0, 160)) {
        if (total >= 320) break
        total++
        let reasoning = null
        try { reasoning = (await llm.resolveModelInfo(provider.id, model.id))?.reasoning ?? null } catch {}
        rows.push({
          id: String(model.id), name: String(model.name || model.id),
          ...(reasoning ? { efforts: (reasoning.efforts || []).map(e => ({ id: String(e.id), name: String(e.name || e.id) })), ...(reasoning.defaultEffort ? { defaultEffort: String(reasoning.defaultEffort) } : {}) } : {}),
        })
      }
      if (rows.length) providers.push({ id: String(provider.id), name: String(provider.name || provider.id), models: rows })
    }
    this.catalog = { providers }
    this.catalogAt = this.now()
    this.catalogKey = JSON.stringify(this.catalog)
    this.catalogSent = this.catalogKey
    await client.fpCatalog(this.catalog)
  }

  /** One poll cycle: publish the catalog, then drain every pending IR step. */
  async pump(client) {
    if (this.pumping || this.closed || this.disabled) return
    this.pumping = true
    this.lastError = ''
    try {
      // 读回磁盘上的投递箱（插件重启后由这里恢复积压结果）。
      await this.outbox.load()
      // 补发优先于领取新步骤。
      // 注意 flushOutbox 不在下面的 64 次轮询配额里：补发和领取是两种不同的动作，
      // 补发失败时不能占用「领取新步骤」的名额，否则积压会把新步骤饿死。
      await this.flushOutbox(client)
      await this.refreshCatalog(client)
      for (let n = 0; n < 64 && !this.closed; n++) {
        const value = await client.fpPoll()
        const step = value?.step
        if (!step) break
        await this.runStep(step, client)
      }
    } catch (error) { this.lastError = codeOf(error) } finally { this.pumping = false }
  }

  async dispose() {
    this.closed = true
    for (const waiter of [...this.waiting.values()]) this.settle(waiter.sessionId, { ok: false, error: '插件已卸载' })
    try { if (typeof this.off === 'function') this.off() } catch {}
  }
}
