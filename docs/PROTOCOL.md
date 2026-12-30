# 本机 DSH ↔ IR 协议 v1（0.1.1）

本文件是本插件与 Magpie IR 伴随服务的唯一约定。任何一侧未按此实现时，本插件一律**不继续**。

## 1. 能力边界（已核实，非设计选择）

| 需求 | 官方 SDK 事实 | 结论 |
| --- | --- | --- |
| 给单次请求加唯一标记 | `llm-pi-ai/request-headers` 同步 waterfall（`dsh-llm-pi-ai/src/index.ts:99-114,242`） | 只能加 **header** |
| 改请求正文 metadata | `llm/stream` 的 `GenerateOptions` 被 `markAgentLoopRequest` 深冻结 | **不可能**，不要尝试 |
| 读响应回执 | 适配器只消费规范 `StreamChunk`，无自定义回执通道 | 必须由 IR 代理剥离回执并另存 |

因此：DSH 侧只负责**发 header**，IR 侧代理负责**把 header 变成可查回执**，DSH 再经本机 HTTP 查询。不存在"DSH 直接读响应 body"的路径。

## 2. 发现与鉴权

- 0.2.2 发现顺序：手动 `infoFile`（绝对文件路径，指定后失败不回退）→ 未指定时直接读取当前用户 `~/.config/magpie/ir-bridge.json`。已安装 IR 将地址与令牌发布到此文件，不需要配置开发工作区或安装目录；旧 irWorkspace 不再参与发现。底层 discoverBridge(workspace) 导出仅为兼容离线集成保留，宿主不传工作区。
- 信息文件：`{ v: 1, url: "http://127.0.0.1:34679", token: "<64 位小写 hex>", pid, version }`
- 只接受 `http://127.0.0.1:<port>`（无路径、无查询、非 https）。
- 所有桥接请求（包括 `GET /v1/health`）携带 `Authorization: Bearer <token>`。
- token 只在 Host 内存中使用，不写日志、不下发浏览器、不写入状态文件。

## 3. 请求方向（DSH → IR）

0.6.1 起，对 `magpie` / `magpie-responses` / `magpie-anthropic` provider，客户端会在内存中把请求 baseURL 临时改到 `<info.url>`（有 `/v1` 的保持 `/v1`），再按原密码与 API Key 由桥转发；provider/model/API 类型与配置不改。没有上游地址、插件停用或非 `magpie*` provider 时仍要求 baseURL **恰好**是 `<info.url>/v1`，否则不加任何私有头。
每次推理调用（仅主回合：非 `purpose`、`sessionId` 存在、确为 agent-loop 组装）新增：

| Header | 内容 |
| --- | --- |
| `x-ir-bridge-request-id` | 128 位随机数，32 位小写 hex，**每次尝试唯一** |
| `x-ir-bridge-session-id` | DSH 会话 id |
| `x-ir-bridge-token` | 上述 token（IR 代理必须剥离，绝不转发上游） |

IR loopback 代理读取 header，将身份注入发往本机 Magpie 的 `metadata.__irBridge`。IR 请求钩子在本机捕获并在任何外部上游调用前删除 marker；返回 receipt 由 loopback 代理剥离。普通请求保持原模型选择；仅验证有效 resume-id 的恢复请求可按确认过的原 group 改道。

## 4. 回执方向（IR → DSH）

`GET /v1/receipt?requestId=<32hex>` →

```json
{ "ok": true, "receipt": null }
```
或
```json
{ "ok": true, "receipt": { "requestId": "...", "sessionId": "...", "source": "message|content",
  "eligible": true, "terminal": true, "provider": "magpie-route", "model": "真实模型 id",
  "reason": "status:502", "status": 502, "expiresAt": 1760000000000 } }
```

DSH 校验（全部满足才继续）：
1. `receipt.requestId` === 本次尝试的 requestId，`receipt.sessionId` === 当前会话；
2. `terminal === true` 且 `eligible === true`；
3. `provider`/`model` 非空且长度 ≤ 200；
4. `expiresAt` 为未来时间；`status` 为 100–599；
5. 该尝试在 DSH 日志中确实提交了 `assistant/attempt` 或 `assistant/message`，对应 assistant-stream end.outcome 为 committed（未提交则视为未知）；
6. 普通 `completed` 回合只接受 `source === "content"` 的回执；`source === "message"` 只用于异常回合。

`POST /v1/defer` 请求体：`{ requestId, sessionId, provider, model, source }`。本插件不回传 reason 文本或响应正文。
应答必须回显同一身份：

```json
{ "ok": true, "applied": true, "requestId": "...", "sessionId": "...", "provider": "...",
  "model": "...", "revision": "非空", "until": 1760000000000 }
```

`applied !== true`、身份不一致、`until` 过期、`revision` 为空 → 一律不继续。
`replay: true` 的幂等应答只有在身份与 `until` 均有效时才被接受。

## 5. 继续与恢复

确认后，向**同一会话**投递一条 `user` 消息，正文固定为「继续」，source 为 `ir-connect`（不携带任何上下文）。
该消息引发的**唯一一次**推理调用额外带 `x-ir-bridge-resume-id: <原异常 requestId>`；下一次调用不再携带。
IR 只有验证该 resume-id 对应的原 ACK（until 有效）、会话、原 group 和当前配置快照后，才可将该次恢复请求改道到方案 B 的唯一明确目标。

### 恢复支持范围：方案 B

当前只支持可证明安全的 named group：affinity 关闭，或缺省且可证明没有额外组选路行为；组内为静态 API provider，具有显式 models，当前调用可见模型目录与配置快照足以构成完整次序。

IR 为该次恢复建立**一次性内存顺序**，将本次实际坏模型置于末位，选择该完整次序中首个不同的明确模型，作为唯一一次「继续」请求的目标。该恢复路由必须验证原组、同会话、有效 ACK、配置快照与一次性 resume-id。

**不支持** auto group、显式 turn、动态插件账户组、复杂组限制、受限/不完整目录或未知组选路语义；这些情况拒绝自动继续，不猜测或降级放行。

不会修改 providers、停用账户或持久化更改原组；不声称该一次性路由等价于运行时整个组的完整 failover，也不保证目标模型本次一定成功。只有精确回执与有效置后 ACK 通过才能发「继续」，连通灯不是授权。

## 6. 健康、心跳与连通灯

- `POST /v1/heartbeat` / `POST /v1/test`：`{ peer: "dsh-ir-connect", version: "0.6.1", echo?: <上次 challenge>, configAck?: <配置版本> }`，≤5 秒一次（15 秒内有效）；返回 `{ ok, protocol: 1, at, challenge? }`。`configAck` 只在读取过 `/v1/config` 后发送。
- `GET /v1/health`：`{ ok, name: "magpie-ir-bridge", protocol: 1, version, connected, peer, lastSeen, upstreamURL, configRevision, configAck, configSynced, actualModels?: [{ sessionId, requestId, provider, providerName, model, at }] }`。`actualModels` 是 IR 从真实回执按会话记录的最近叶模型，供 DIC 显示「当前回复模型」，不是请求模型或路由组名。
 - `GET /v1/provider-name?provider=<id>`：`{ ok, provider, name }`，用 Magpie 自己的 `plugin-providers.json` / `providers.json` 给出供应商显示名；旧 IR 没有此路由时 DIC 退回读取本机 Magpie 配置。DIC 自身的「当前回复模型」在 DSH 直连 Magpie 时读取响应头 `X-Magpie-Provider` / `X-Magpie-Model`（只读响应头，不消费响应体），不依赖桥接在线。
- `GET /v1/config`：`{ ok, config: { protocol: 1, upstreamMessage: { enabled, statuses, keywords }, upstreamContent: { enabled, limit, keywords }, terminalKeywords: [] }, revision: <24位hex> }`。IR 刷新数据或修改关键词后 `revision` 变化，客户端应重新读取并在下一次心跳 `configAck` 该值。
- 灯：DSH→IR 看最近 15 秒握手；IR→DSH 看最多 120 秒前的真实 `proofAt`（旧 health 可用 `verifiedAt` 或新鲜的显式 `roundtrip: true`）。`connected` 本身不是回显凭据；**灯绿不代表本次模型已置后**，只有第 4、5 节的回执与 ACK 才构成授权。
- DSH 显式测试：保留测试前的健康快照，回显 `/v1/test` 响应的全新 challenge，随后再读 health，仅其 `verifiedChallenges` 或 `acknowledgedChallenge` 包含该 challenge 才算本次成功。不会把旧 proofAt 当成本次成功。
- 新版 health 可提供 `linkTest: {from,phase,at,verifiedAt}`，仅显式测试更新。DSH 只采纳允许的发起方、阶段和时间戳；旧 IR 不提供时显示本机测试记录，不虚构远端结果。质询值和原始 health 不送到浏览器。

## 7. 跨项目客户端接口

包 exports 提供 `dsh-ir-connect/bridge`、`/engine`、`/protocol`。未安装时可按绝对路径 file URL 导入对应 lib 文件。

```js
import { BridgeClient, discoverBridge, validateReceipt, validateAck } from 'dsh-ir-connect/bridge'
const connection = await discoverBridge(workspace, { infoFile, homeDir })
const client = new BridgeClient(connection, { timeoutMs: 4000, signal })
await client.heartbeat()
await client.test()
await client.heartbeat() // 自动 echo 上次 challenge
const health = await client.health()
const config = await client.config()
const envelope = await client.receipt(requestId, signal)
const proof = validateReceipt(envelope, { requestId, sessionId }, Date.now())
if (proof.ok) {
  const ack = await client.defer(proof.receipt, signal)
  const accepted = validateAck(ack, proof.receipt, Date.now())
}
```

BridgeClient 可注入 fetch；应答上限 64KiB，超时/非成功 HTTP/坏 JSON/ok!=true 均拒绝，禁止重定向。defer 不回传 reason 或正文；ACK 验证不是自动发送接口。ContinueEngine 的 ctx/SDK 必须提供真实事件契约或受控替身；只有其完整门禁负责 followup。

## 8. 安全默认

默认关闭；不修改 DSH/IR 任何配置，只提供复制地址与手动步骤；不发送提示词、密钥、响应正文；日志只含 id/模型/状态/耗时。

---

## 10. 指纹测试（v0.4.0 新增能力，IR连接 ↔ IR）

IR 生成题目并选择请求模型与思考档位，DIC 在**默认工作区**开 **3 个聊天模式会话**执行，
IR 用本地 lmfpd 参考库比对并产出结果。全部完成后 IR 通知 DIC，DIC 直接归档这三个会话。

### 职责边界

- **IR**：生成题目（challenge）、保存期望数字个数、比对参考库、写历史记录、决定轮次与取消。
- **DIC**：只负责「按请求的模型与思考档位把题目送进 3 个聊天会话、把回答原样交回、最后归档会话」。
  它还会按 IR 给出的 `expected`（期望数字个数）校验**被中断的回答**是否仍然合法，但不参与任何比对或评分。
- **测试内容与测试结果严格分字段**：题目只出现在 `slots[].prompt`，回答只出现在 `results[].text`；
  失败时 `results[].text` 为空，原因放在 `results[].error`。`expected` 只是一个整数计数，不携带题目或答案。
- 指纹会话由 `FingerprintHost` 持有，`engine.state()` 对它们返回 `undefined`，不参与上游异常自动继续。

### 流程

```
IR 页面选模型/思考档位/轮数
  → POST /v1/fp/start   {token, model:{provider,model,label,reasoningEffort}, rounds}
  → DIC POST /v1/fp/poll  领到 step(open)
  → DIC 建 3 个会话 → POST /v1/fp/result {kind:'open', sessions:[3]}
  → DIC POST /v1/fp/poll  领到 step(ask, round)
  → DIC 把 slots[].prompt 发进 3 个会话 → POST /v1/fp/result {kind:'ask', results:[3]}
  → IR 用参考库比对这一轮
  → 还有下一轮就再来一个 step(ask)；否则 IR 下发 step(archive)
  → DIC 归档这 3 个会话 → POST /v1/fp/result {kind:'archive', archived:[3]}
```

某一题失败后 IR 可以单独重问一次：下发 `step(retry)`，DIC 用一个**一次性会话**重问这一题，
回答结束（无论成败）立即删掉该会话，再回报这一题的结果。

### 端点

| 路径 | 方法 | 方向 | 说明 |
| --- | --- | --- | --- |
| `/v1/fp/start` | POST | IR → 服务 | 开始一次测试；同一时间只允许一次 |
| `/v1/fp/status?token=` | GET | IR → 服务 | 读进度、题目、回答与比对结果 |
| `/v1/fp/cancel` | POST | IR → 服务 | 请求取消 |
| `/v1/fp/poll` | POST | DIC → 服务 | 领下一步（open / ask / retry / archive） |
| `/v1/fp/result` | POST | DIC → 服务 | 回报一步的结果 |
| `/v1/fp/catalog` | POST | DIC → 服务 | 上报 DSH 可选模型与思考档位 |
| `/v1/fp/catalog` | GET | IR → 服务 | 读最近一次上报的模型目录 |
| `/v1/fp/control?jobId=` | GET | DIC → 服务 | 查询是否要中断当前回答 |

### 步骤与回报形状

```jsonc
{ "id": "<32 hex>", "kind": "ask", "jobId": "<32 hex>", "round": 1,
  "slots": [ { "slot": 0, "prompt": "题目正文", "expected": 300 } ] }
```

```jsonc
{ "kind": "ask", "stepId": "<32 hex>", "jobId": "<32 hex>", "ok": true,
  "results": [ { "slot": 0, "ok": true, "text": "模型回答", "ms": 812 },
                { "slot": 1, "ok": false, "text": "", "error": "upstream 503", "ms": 1200 } ] }
```

`kind` 必须与领到的步骤一致，否则服务端按「迟到的旧结果」忽略。

`results[].interrupted` 只在回答被中断但格式仍然合法时出现（`"max-tokens"` / `"idle"`），
此时 `ok` 仍为 `true`、`text` 是完整拿到的那段文本；中断且格式不合法时 `ok: false`，
`error` 里同时写明中断原因和格式问题（见下节）。

### 每题输出的上限与空闲中断

一个模型如果停不下来，同一道题可能消耗无限 token。DIC 因此给每次回复加两道限制：

1. **输出上限**：创建指纹会话时通过 `AgentOptions.maxTokens` 传入，默认 **1500 token**
   （`FingerprintHost options.maxTokens` 可覆盖）。回合以 `reason.kind === "max-tokens"` 结束时
   表示它被这个上限截断。
2. **空闲超时**：默认 **60 秒**内没有任何输出就中断这一个回答（`options.idleMs` 可覆盖，测试用更小的值）。
   任何 assistant 流式增量（正文、推理、工具调用增量）都算「还在输出」，会重置计时；
   原有的 `options.timeoutMs`（默认 240 秒）仍是整轮硬上限兜底。

被中断后 DIC 会校验已拿到的文本是否符合回答格式：

**只允许整数列表**，每项在 **1–355** 之间，分隔符为逗号 `,` / 中文逗号 `，` / 空白 / 换行；
整段可以被一对三个反引号组成的代码围栏包住（可带 `text` 这类语言标记）；数字个数不少于该题 `expected`
（`expected` 缺失或 0 时不校验个数）。

```jsonc
// 被上限截断、格式不合法
{ "slot": 0, "ok": false, "cancelled": false, "text": "", "interrupted": "max-tokens", "ms": 1200,
  "error": "回复超过输出上限（1500 token）已中断，回答不符合格式：只输出了 37 个数字（要求 300 个）" }
// 被上限截断、但已拿到的就是一个合法（只是短）的列表
{ "slot": 0, "ok": true, "cancelled": false, "text": "12 34 355", "interrupted": "max-tokens", "ms": 900 }
// 空闲中断且一个输出都没有
{ "slot": 1, "ok": false, "cancelled": false, "text": "", "interrupted": "idle", "ms": 60000,
  "error": "模型 60 秒内没有任何输出（空闲超时），已中断，回答不符合格式：没有输出任何数字" }
```

### 单题重试（`kind: "retry"`）

某一题失败（或结果被判为不可用）后，IR 可以让 DIC 单独重问这一题，而不是重跑整轮：

```jsonc
{ "id": "<32 hex>", "kind": "retry", "jobId": "<32 hex>", "round": 2, "slot": 1,
  "prompt": "题目正文", "expected": 300,
  "model": { "provider": "magpie", "model": "group/ir-all", "label": "IR 全能", "reasoningEffort": "high" },
  "sessionId": "<上一次这一题所在会话 id，可省略>" }
```

DIC 的处理顺序：

1. 若 `sessionId` 指向**本实例持有**的旧会话，先删除它；未知、已归档或不属于本实例的 id 一律忽略，不报错。
2. 在默认工作区按 `step.model` 新建 **1 个**聊天会话（同样带 `maxTokens`，标题形如「IR指纹 重试 · 模型名」）。
3. 发同一道题（`prompt` / `expected`）并等待回答，规则与 `ask` 完全一致。
4. **无论成功失败**，回答结束后立即删除这个新会话（不长期保留）。

回报形状：

```jsonc
{ "kind": "retry", "stepId": "<32 hex>", "jobId": "<32 hex>",
  "ok": true, "retry": true, "round": 2, "slot": 1,
  "result": { "slot": 1, "sessionId": "退场前的一次性会话 id", "ok": true, "cancelled": false,
              "text": "模型回答", "error": "", "ms": 812 } }
```

只有**基础设施失败**（没有会话服务、找不到默认工作区、模型缺失等）才回 `{ ok: false, error }`；
这时 IR 应把这一题记为失败并允许再次重试。回答本身失败（超时、上游报错、格式不符）仍然回 `ok: true`，
失败细节放在 `result.ok === false` 与 `result.error` 里。

### 边界

- 只有 `peer = dsh-ir-connect` 的宿主可以领任务或回报结果；其它来源一律 400。
- 令牌只在本机回环使用，不出现在页面、URL 或日志里。
- 一次测试最多 3 轮，每轮 3 个请求；三个会话在多轮之间保持不变。
- 取消或失败时，IR 仍会下发 `archive` 步骤，让三个会话被直接归档。
- DIC 侧每轮心跳后 `fp.pump(client)` 领一次步骤；结果按 `stepId` 幂等，重复回报不会重复执行。

### 断线恢复（0.4.1 新增）

桥接服务是一个常驻进程，它可能被宿主重启带走、被系统回收或被手工杀掉。IR 侧会用自己的
落盘快照把指纹任务恢复出来，**`step.id` 保持不变**，因此 DIC 在断线期间算好的结果
补发回去仍然会被接受。DIC 侧对应地做了三件事：

1. **结果先落盘再发送**：DIC 把「已执行完成、尚未被 IR 确认」的结果写进
   `~/.dsh/ir-connect/fp-outbox.json`（原子写：临时文件 + rename），然后才发送。
   顺序不能反——先发送的话，进程在「发送成功、还没记住」之间被杀，重连后 IR 会重发同一个
   `step.id`，DIC 会把副作用**再执行一遍**（重开 3 个会话、重问一遍），造成重复采样。
   先落盘则最坏情况只是重发结果，而 IR 按 `stepId` 去重，重发是允许的。
2. **发送失败不丢**：`fpResult` 失败（桥接不可达）时结果留在投递箱里等下一轮补发。
   archive 步骤的结果曾经会在发送**之前**就被删掉，导致归档完成通知永久丢失；现在删除动作
   只发生在 `fpResult` 成功返回之后。
3. **补发排在领取新步骤之前**：`fp.pump()` 先 `flushOutbox()` 把积压结果补完，再
   `fpPoll()` 领新步骤。IR 按 `step.id` 顺序推进，迟到的旧结果会被当作「stale」忽略；
   补发不占 64 次轮询配额，积压不会把新步骤饿死。

投递箱里的条目分两种状态：`pending`（待 IR 确认，永不自动淘汰）与 `confirmed`
（IR 已接收，只留最近若干条用于幂等——IR 重发同一个 `step.id` 时 DIC 不再执行副作用，
只用原结果再回报一次）。DIC 插件重载或重启后会从磁盘读回投递箱继续补发。

投递箱文件损坏时不会让插件起不来：坏文件被另存为 `fp-outbox.json.corrupt` 留证，
插件从空箱继续。
