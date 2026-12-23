/**
 * 指纹测试结果的磁盘投递箱（outbox）。
 *
 * 为什么需要它：IR 侧的指纹任务由 broker 持有，桥接服务崩溃/被杀后 IR 会用同一份
 * token 重新拉起服务，并把**同一个 step.id** 再发给 DIC。于是「执行副作用」（开聊天会话、
 * 发问、归档会话）和「把结果告诉 IR」成了两件必须分开的事：
 *
 *   - 副作用不能重复执行（重开会话、重发问题会造成重复采样）；
 *   - 结果必须可重复投递（IR 按 stepId 去重，重发是允许的）。
 *
 * 所以本文件只负责一件事：把「已执行完成、但尚未被 IR 确认」的结果可靠地存下来，
 * 直到 IR 明确接收（fpResult 返回成功）才把它移走。
 *
 * 可靠性取舍：
 * - 落盘用「临时文件 + rename」，避免进程在写一半时被杀导致文件损坏；
 * - 文件损坏不抛异常：宁可从空箱开始（并把坏文件另存为 .corrupt 留证），
 *   也不能让插件起不来；
 * - pending 条目永不自动淘汰（它们是尚未交付的承诺），confirmed 条目只留最近几条，
 *   用途仅是「同一 stepId 不再执行第二次副作用」。
 *
 * @module dsh-ir-connect/outbox
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** outbox 文件格式版本；不认识的版本一律按损坏处理，不做猜测迁移。 */
export const OUTBOX_VERSION = 1

/**
 * 保留多少条「已确认」记录用于幂等（同一 stepId 不再执行第二次）。
 * 取值要明显大于一轮指纹测试的步骤数（open + 3 轮 ask + archive ≈ 5 步），
 * 这样「已确认但还没被 IR 推进掉」的步骤仍在幂等窗口内，不会被重新执行副作用。
 */
const MAX_CONFIRMED = 32
/** 箱内条目总数上限；pending 条目不受此限。 */
const MAX_ENTRIES = 128

/** DIC 的本机状态目录：设置文件与 outbox 同处一地。 */
export function stateDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'ir-connect')
}

/** 默认 outbox 路径。 */
export function defaultOutboxPath() {
  return join(stateDir(), 'fp-outbox.json')
}

/**
 * 一次「已执行、待确认」的结果记录。
 * @typedef {{ key: string, jobId: string, stepId: string, kind: string,
 *   result: object, at: number, state: 'pending'|'confirmed' }} FpOutboxEntry
 */

export class FpOutbox {
  /**
   * @param {{ path?: string|null, now?: () => number }} options
   *   path 为 null 时是纯内存投递箱（测试用，不落盘）。
   */
  constructor(options = {}) {
    this.path = options.path ?? null
    this.now = options.now ?? Date.now
    /** @type {Map<string, FpOutboxEntry>} */
    this.entries = new Map()
    this.loaded = false
    this.loading = null
    /** 最近一次投寄箱故障（读失败、写失败、文件损坏），只用于状态展示。 */
    this.error = ''
  }

  /** 读回磁盘上的投递箱。文件不存在是正常情况；文件损坏也只记录，不抛出。 */
  async load() {
    if (this.loading) return this.loading
    this.loading = (async () => {
      this.loaded = true
      if (!this.path) return this
      let raw
      try { raw = await readFile(this.path, 'utf8') } catch (error) {
        if (error?.code !== 'ENOENT') this.error = 'outbox-unreadable'
        return this
      }
      let parsed
      try { parsed = JSON.parse(raw) } catch { parsed = null }
      if (!parsed || parsed.version !== OUTBOX_VERSION || !Array.isArray(parsed.entries)) {
        // 坏文件：留一份证据再从空箱开始。宁可少补发，也不要让插件起不来。
        this.error = 'outbox-corrupt'
        try { await rename(this.path, this.path + '.corrupt') } catch {}
        return this
      }
      for (const item of parsed.entries) {
        const key = typeof item?.key === 'string' ? item.key : ''
        const result = item?.result
        if (!key || !result || typeof result !== 'object') continue
        const kind = String(item.kind ?? '')
        const stepId = String(item.stepId ?? '')
        const jobId = String(item.jobId ?? '')
        // 补齐身份字段：旧版本或手工编辑过的文件可能缺少它们，
        // 而 IR 按 (kind, stepId, jobId) 匹配步骤，缺一项就会被当作迟到结果忽略。
        try {
          if (typeof result.kind !== 'string' && kind) result.kind = kind
          if (typeof result.stepId !== 'string' && stepId) result.stepId = stepId
          if (typeof result.jobId !== 'string' && jobId) result.jobId = jobId
        } catch {}
        this.entries.set(key, {
          key,
          jobId,
          stepId,
          kind,
          result,
          at: Number(item.at) || 0,
          state: item.state === 'confirmed' ? 'confirmed' : 'pending',
        })
      }
      return this
    })()
    return this.loading
  }

  /** 原子写：先写临时文件再 rename，避免半截文件。写失败不抛异常，只记录。 */
  async persist() {
    if (!this.path) return
    try {
      const payload = { version: OUTBOX_VERSION, entries: [...this.entries.values()] }
      await mkdir(dirname(this.path), { recursive: true })
      const temp = this.path + '.' + process.pid + '.tmp'
      await writeFile(temp, JSON.stringify(payload), { mode: 0o600 })
      await rename(temp, this.path)
      this.error = ''
    } catch (error) {
      // 写不进去时宁可「本进程内不丢」，也不能让一次投递失败把整轮指纹测试打断。
      this.error = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'outbox-not-writable' : 'outbox-write-failed'
    }
  }

  /** 投递箱里某一步的结果（无论是否已确认）。 */
  get(key) { return this.entries.get(key) }

  /** 尚未被 IR 确认的结果，按执行先后排列。 */
  pending() { return [...this.entries.values()].filter(entry => entry.state === 'pending') }

  /**
   * 记下一个「已执行完成、尚未确认」的结果。
   * 调用方必须在真正发送之前调用它：先落盘再发送，崩溃也不会把已执行的副作用变成可重放的步骤。
   */
  async put(entry) {
    const key = String(entry?.key ?? '')
    if (!key || !entry?.result) return
    this.entries.set(key, {
      key,
      jobId: String(entry.jobId ?? ''),
      stepId: String(entry.stepId ?? ''),
      kind: String(entry.kind ?? ''),
      result: entry.result,
      at: Number(entry.at) || this.now(),
      state: 'pending',
    })
    this.prune()
    await this.persist()
  }

  /** IR 已确认：条目转为已确认，pending 队列里不再出现。 */
  async confirm(key) {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.state = 'confirmed'
    this.prune()
    await this.persist()
  }

  /**
   * 把一个已确认的条目重新标成待投递。
   *
   * 为什么需要：IR 可能因为它自己的落盘落后而**重新下发同一个 step.id**
   * （它已经收到过结果，但进程在落盘前被杀，恢复后仍以为这一步没结果）。
   * 这时 DIC 要再回报一次；如果这次回报因为桥接不可达而失败，
   * 这一条必须重新变回 pending，否则它永远不会被补发。
   */
  async reopen(key) {
    const entry = this.entries.get(key)
    if (!entry || entry.state === 'pending') return
    entry.state = 'pending'
    await this.persist()
  }

  /** 清理：pending 永不淘汰；confirmed 只留最近几条，用于幂等。 */
  prune() {
    const confirmed = [...this.entries.values()].filter(entry => entry.state === 'confirmed')
    for (const entry of confirmed.slice(0, Math.max(0, confirmed.length - MAX_CONFIRMED))) this.entries.delete(entry.key)
    if (this.entries.size <= MAX_ENTRIES) return
    for (const entry of confirmed) {
      if (this.entries.size <= MAX_ENTRIES) break
      this.entries.delete(entry.key)
    }
  }

  /** 状态摘要（不含任何题目或回答正文）。 */
  stats() {
    let pending = 0
    let confirmed = 0
    for (const entry of this.entries.values()) {
      if (entry.state === 'pending') pending += 1
      else confirmed += 1
    }
    // 不回显文件路径：这个状态会走到浏览器界面，不该泄露本机目录结构。
    return { pending, confirmed, total: this.entries.size, error: this.error }
  }
}
