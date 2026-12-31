# IR连接（DIC） · 0.7.4

原生 DSH 插件，包名 `dsh-ir-connect`。只在本机 IR 确认**本次请求的实际具体模型已置后**后，向原空闲会话发送一条「继续」；同时承接 IR 发起的指纹测试，并在会话底部显示本次实际路由到的供应商与叶模型。

- 默认关闭；不修改 DSH 模型配置，不安装 IR 或其他插件。
- 人为停止、权限/认证、工具回合、普通正常消息不续。
- 每会话连续最多 3 次，间隔至少 5 秒，每分钟最多 6 次；同一回合最多一次。
- 请求/回执/ACK 必须精确关联；连通灯绿不等于模型已置后。
- 不发送会话上下文，恢复消息正文固定为「继续」。

## 0.7.4 · 上游 403 恢复自动继续

- 上游 HTTP 403 被宿主归一成 `code: AUTH` 时，DIC 不再把它误判成本地权限拒绝；只有响应明确带同一个 HTTP 状态标记（如 `HTTP 403`）且 IR 的上游异常状态表也接受该状态，才查询 IR 回执。
- 仍必须通过原有严格握手：精确请求/会话身份、终端可续回执、IR ACK 已应用、当前模型路由未变，然后才发「继续」。本地权限/认证错误、工具回合、人工停止和没有回执的情况都不续跑。
- 主会话与子智能体会话共用同一套状态与回执校验，两者都覆盖。
- 修复桥接瞬时失联被误判成旧版本、已死旧 pid 导致每秒 `restart_failed` 的循环；占用首选端口、外来监听和守护恢复一并加固。

验证：DIC 142 项测试通过，新增上游 403 归一化、边界拒绝以及主/子智能体会话集成回归。

## 0.7.3 / 0.7.2 · 当前回复模型

- 会话底部输入卡片下方的状态条显示「当前回复模型：供应商/模型」，只显示本次实际路由到的供应商与叶模型，不显示请求别名或 `group/` 路由组名（含子路由组）。
- 0.7.3 起直连 Magpie 也会被动读取响应头 `X-Magpie-Provider` / `X-Magpie-Model`，不要求把 baseURL 改成 IR 桥；IR 回执作为第二来源保留。旧的 IR 快照不会覆盖刚观察到的回复，桥接断开也不会清掉已观察到的实际模型。
- 供应商显示名优先向 IR 询问（新增 `GET /v1/provider-name`，IR 0.22.13），桥接不可用时读取 Magpie 自己的 `plugin-providers.json` / `providers.json`，都没有才退回供应商 ID；不写死映射。
- 仍兼容 DSH `^0.4.0-rc.1` 与旧 IR；无迁移步骤，不改 DSH 配置。

## 0.7.1 · 修复安装失败（零运行时依赖）

0.6.2/0.7.0 把 `@deepseek-ai/dsh-llm`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-error` 写进了运行时 `dependencies`。每次安装或升级 DIC，pnpm 都要在 profile 里解析并重建约 20 多个包；在 Windows 上，这会触发对已有包目录的重新导入和替换。被运行中的 DSH 加载的 `dsh-rewind-plugin` 带有原生 `store.node`，pnpm 无法替换它的 `lib` 目录，于是报 `ERR_PNPM_EPERM`。多出来的 npm registry 与 GitHub 请求也放大了超时、连接重置等网络失败。DRP 没有运行时依赖，所以不会触发这条路径。

0.7.1 的修复：

- 删除运行时的 `dependencies`、`optionalDependencies` 和 `peerDependencies`；SDK 不再随插件安装，只由宿主提供。
- `lib/host-sdk.js` 只从 `DSH_INSTALL_DIR` 或宿主运行路径解析 `@deepseek-ai/dsh-llm`，保证使用的是宿主同一个模块实例（主循环请求标记是模块内 WeakSet，装第二份就会识别失败）。
- 发布门禁用空 npm 缓存执行 `--offline` 安装，并拒绝任何运行时依赖字段；安装包只有一个 tarball，不需要联网解析依赖。
- 指纹测试、自动继续和 0.7.0 的 DSH 0.4 迁移行为不变。

## 0.7.0 · DSH 0.4 迁移

适配 DSH 0.4（`^0.4.0-rc.1`），已对照 Desktop 0.4.0-rc.1 验证。使用 DSH 0.3 的用户请保留 DIC 0.6.2。

- 使用宿主 SDK 识别主循环请求，修复插件单独安装依赖时无法识别请求的问题。改用 `agent/request-finish` 读取失败原因，成功请求不触发失败处理。
- 指纹测试使用默认环境主目录，按工作区登记会话。清理改用 DSH 原生删除接口，先检查归属、活动和关联会话，再核验删除结果。
- **升级注意**：DSH 0.4 的请求地址只读。使用自动继续时，请把本机 Magpie 的 `baseURL` 设为「IR连接」显示的 IR 桥地址（原来不带 `/v1` 的仍不带）。已有桥地址无需修改。直连不会附加私有头，也不会产生恢复所需的回执。

验证范围：离线回归、安装包和宿主 SDK 请求标记；未调用真实模型，未在尚未发布的 DSH 0.4.0 正式版上验收。

## 0.6.2 的改动（历史；SDK 运行时依赖已于 0.7.1 移除）

- **修复 DIC 更新后插件启用失败 / EPERM**：有些已安装目录残留了从另一个源码目录复制来的插件级 `node_modules`，里面的 pnpm 符号链接在更新后 `stat` 报 EPERM；清理这份陈旧依赖后，DIC 动态加载的 `@deepseek-ai/dsh-llm` 又暴露出仅声明 peer、实际未被安装的问题。0.6.2 把 `@deepseek-ai/dsh-llm@0.2.2-rc.5` 及其运行时需要的 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-error` 放入正式 `dependencies`，由插件管理器正常解析安装，不再依赖 profile 中遗留的插件级 `node_modules`；同步更新锁文件与包测试，并在离线 tarball 校验中实际从安装目录 import 依赖闭包。

## 0.6.1 的改动（历史；自动改写地址已于 0.7.0 移除）
- **配置同步有明确 ACK**：IR `/v1/config` 返回配置版本，DIC 下一次心跳带 `configAck`；IR 健康状态回显 `configRevision` / `configSynced`。IR 刷新数据或改上游异常关键词后版本变化，DIC 会重新读取并确认，未确认前持续轮询。
- **上游异常记录实时进 IR 设置页**：IR 桥收到回执就写入 `activity.upstream` 日志和 `page/live-observations.js`，设置页每 5 秒合并显示，不必等插件刷新数据。

## 0.4.0 的改动（改名 + 指纹测试连通）

- 包名、仓库与项目目录由 `dsh-upstream-auto-continue` 改为 `dsh-ir-connect`，界面标题「IR连接」（简称 **DIC**）。
- **新增指纹测试连通**：IR 确认本机连通后，把请求模型、思考档位与测试内容交给 DIC；DIC 在**默认工作区**开 **3 个聊天模式会话**收发测试内容，把回答或错误原因原样交回 IR；多轮在同一会话继续；全部结束后由 IR 通知 DIC，DIC 直接归档三个会话。
- **0.5.0 起**：每道题回答后立即回报完成状态；测试全部完成后由 IR 通知 DIC **删除**它本流程创建的三会话本地 JSONL 数据，不再只归档。删除前停止活动并清除会话的未读提醒，删除后不会被历史隐藏记录继续提醒。所有权不明、后端不是 JSONL 或清理步骤失败时不猜测路径、不强删其他会话。
- 测试内容与测试结果严格分开字段（`slots[].prompt` vs `results[].text` / `results[].error`）；DIC 只按 `expected`（数字个数）校验被中断回答的格式，不参与题目生成或参考库比对。
- 指纹会话由 `lib/fp.js` 持有，`engine.state()` 对它们返回 `undefined`，不会触发「上游异常自动继续」。
- 设置面板保留「上游异常自动继续」全部设置，新增「指纹测试（由 IR 发起）」状态区块。
- 原有上游异常自动继续（方案 B）能力、守卫条件与安全性边界全部保留。

## 断线恢复（指纹测试）

桥接服务被宿主重启带走、被系统回收或被手工杀掉时，IR 会把自己的任务从落盘快照恢复出来
（`step.id` 不变），DIC 这一侧也会把状态留住并自动接上：

- **结果先落盘再发送**：已执行完成、尚未被 IR 确认的结果先写进
  `~/.dsh/ir-connect/fp-outbox.json`（原子写），再发给 IR。
- **发送失败不丢**：`fpResult` 失败时结果留在投递箱里，等桥接恢复后补发。
  归档（archive）结果曾经会在发送前被删掉，通知会永久丢失；现在只在 IR 确认收到之后才删。
- **补发先于领取**：重连后先把积压结果补完，再领新步骤；IR 按 `stepId` 去重，补发是幂等的。
- **副作用不重复**：同一个 `stepId` 的步骤不会被执行第二次（不会重开聊天会话、重发问题、
  重复归档）。IR 重发同一个 `step.id` 时 DIC 只用原结果再回报一次。
- **插件重载不丢**：投递箱在磁盘上，插件重载或重启后从磁盘读回继续补发。

投递箱文件损坏不会让插件起不来：坏文件被另存为 `.corrupt` 留证，插件从空箱继续。

## 输出上限与单题重试（指纹测试）

一个停不下来的模型可以在同一道题上消耗无限 token，所以每次回复有两条限制，且被中断的回答必须先过格式校验：

- **每题回复上限 1500 token**：创建指纹会话时通过 `AgentOptions.maxTokens` 传入（`FingerprintHost options.maxTokens` 可覆盖）。DSH 用 `turn/end` 的 `reason.kind === "max-tokens"` 表示该回合被上限截断。
- **空闲 60 秒中断**：任何一个 assistant 流式增量（正文/推理/工具调用增量）都算「还在输出」并重置计时；`options.idleMs` 可覆盖。原有 `options.timeoutMs`（240 秒）仍是整轮硬上限兜底。
- **中断后校验格式**：只允许 1–355 的整数列表（逗号/中文逗号/空白/换行分隔，整段可被一对代码围栏包住），数字个数不少于该题 `expected`。合法就照常交回并带上 `interrupted`（`max-tokens` / `idle`）；不合法则 `ok: false`，`error` 同时写明中断原因与具体格式原因。
- **单题重试（`kind: "retry"`）**：在默认工作区新建 1 个一次性聊天会话重问这一题（同样带 `maxTokens`），回答结束无论成败立即删除；旧会话若由本实例持有也一并删除，未知或已归档的 id 一律忽略。只有基础设施失败（没有会话服务、找不到工作区、模型缺失）才回 `ok: false`。

## 0.3.1 的改动（历史）

- 移除无必要的「IR 工作区」字段与写死的开发路径；默认从本机 Magpie 发布的发现文件读取连接。旧设置中的 irWorkspace 不再参与发现，手动 infoFile 覆盖仍保留。

- 配置入口在 DSH「设置 → IR连接」，插件详情页保留同一面板。轮询不会覆盖未保存路径，迟到的请求不会把按钮结果改回旧状态。
- 修复 Desktop 的「本机插件接口不可用」。本机 Host 使用实际 SDK 的 `getOrigin()` 和 `connection.admit()` 校验受认证的本地浏览器所有者；桌面外壳负责转发，插件不持有、读取或复制登录凭证。
- 心跳与状态显示共用包清单版本；只改工作区不会更新已安装的插件。排查时 desktop profile 仍有旧的 0.1.1 副本，因此 IR 实际收到的是 0.1.1。
- 点「测试」只以本次新 challenge 获得 IR 精确回显确认为通过；旧绿灯不能掩盖本次失败。支持共享测试记录的 IR 会同步发起方、时间及正在验证/通过/已过期；旧 IR 仍可做本机精确回显测试。
- 两盏灯仅显示链路状态：DSH→IR 是最近 15 秒握手；IR→DSH 认最近 2 分钟的实际回显时间。自动续发仍需当前请求的模型置后回执和 ACK。

## 安装 GitHub Release 资产

需要 DSH **^0.4.0-rc.1**、Node **24.9.0 或以上**和支持本协议的本机 Magpie IR 对端。

**推荐直接用 Release 资产 URL**（不执行 Git 探测，只下载一个 tarball）：

`https://github.com/yuexian7/dsh-ir-connect/releases/download/v0.7.4/dsh-ir-connect-0.7.4.tgz`

从 0.7.1 起，安装包**没有任何运行时依赖**：不会要求 pnpm 安装 `@deepseek-ai/*`，不会重建 profile 依赖树，也不会重新链接其他插件（包括被 DSH 加载的 `dsh-rewind-plugin`）。安装或升级只处理 DIC 自己。

也可以填 GitHub 仓库地址 `github:yuexian7/dsh-ir-connect` 或 `https://github.com/yuexian7/dsh-ir-connect`；DSH 会先执行 `git ls-remote`，网络差时可能超时，因此优先使用上面的资产 URL。

1. 从 GitHub Release 的 **Assets** 下载 `dsh-ir-connect-0.7.4.tgz`，不是自动生成的 Source code 压缩包。
2. 可下载同名 `.tgz.sha256` 核对 SHA-256。Windows PowerShell 示例：

   ```powershell
Get-FileHash -Algorithm SHA256 "C:\Downloads\dsh-ir-connect-0.7.4.tgz"
   ```

3. 在 DSH「插件」安装入口填入下载文件的**绝对路径**；也可填发布资产的完整 HTTPS 下载 URL（以 `.tgz` 结尾）。该安装是用户手动操作，插件不会自行安装。
4. bundle 加载后，打开 DSH「设置 → IR连接」（也可从「插件」详情页配置区进入）；确认发现配置，先测试双向连通，再明确勾选启用。更新后刷新现有页面；若 Host 仍报告旧版本，重载插件或重启 DSH 后再确认状态版本为 0.7.4。

如果安装日志仍出现 `ERR_PNPM_EPERM ... dsh-rewind-plugin_tmp_*`，说明本机 profile 里旧的 rewind 包已被前几次失败改坏且仍被进程占用；这不是 DIC 0.7.1 的依赖树问题。退出 DSH 后重新安装 rewind 或重启一次，再安装 DIC 资产即可。

## 本机连接配置

- 可选手填 bridge info 文件的绝对路径。指定后读取失败不会回退。
- 未指定文件时直接读取当前用户的 `~/.config/magpie/ir-bridge.json`（由已安装 IR 发布），无需开发工作区或安装目录。无效内容/权限错误保持断连。
- info：`{v:1,url:"http://127.0.0.1:34679",token:"64位小写hex",pid,version}`。URL 必须是纯 loopback origin，不能把 `/v1` 写进 info.url。

在 DSH 模型设置中，将本机 Magpie 的 `baseURL` 从直连地址改为 `info.url + /v1`，原地址不带 `/v1` 时只用 `info.url`。不要改 provider、model 或 API 类型。连通测试只证明桥在线，不代表模型请求已经过桥。

IR「上游错误消息检测」「上游终止正文检测」是两个独立开关，分别使用自己的匹配项；本插件只读同步，不另建一套。只开启其中一个即可使用对应检测；两者均关闭时不续。

## 恢复支持范围：方案 B

优先支持可证明安全的 named group：affinity 关闭，或缺省且可证明没有额外组选路行为；组内为静态 API provider，具有显式 models，当前调用可见模型目录与配置快照足以构成完整次序。

IR 为该次恢复建立**一次性内存顺序**，将本次实际坏模型置于末位，选择该完整次序中首个不同的明确模型，作为唯一一次「继续」请求的目标。该恢复路由必须验证原组、同会话、有效 ACK、配置快照与一次性 resume-id。

**IR 路由组也会尝试恢复**：当 named group 无法证明完整次序时，IR 会退回同一个 `group/` 别名（如 `group/ir-all`），把坏模型记入 avoid 日志后由 IR 自己的智能路由在下一请求绕开它；这仍只发一次「继续」，且必须通过原组、同会话、有效 ACK 与一次性 resume-id 校验。auto group、显式 turn、动态插件账户组、复杂组限制、受限/不完整目录或未知组选路语义仍可能拒绝，不猜测或降级放行。

不会修改 providers、停用账户或持久化更改原组；不声称该一次性路由等价于运行时整个组的完整 failover，也不保证目标模型本次一定成功。只有精确回执与有效置后 ACK 通过才能发「继续」，连通灯不是授权。

## 如何判断恢复被允许

1. 主 agent-loop 单次尝试携带唯一随机 requestId；辅助请求不参与。
2. 尝试在 DSH 持久事件中提交，回合结束且原 Agent 空闲，无待处理人工输入。
3. IR receipt 命中同一 requestId/sessionId，terminal/eligible 均为 true。
4. IR defer ACK 回显同一请求、会话和实际 provider/model，applied 为 true，revision 非空且 until 未过期。
5. 维护锁内再确认未取消、未更换模型/会话，才 followup「继续」；该消息首个推理请求携带一次性 resume-id。

普通 completed 只在对应**终止正文**命中且 IR 回执为 content 时作为异常候选；正常回复不续。手停、权限和工具回合即使含关键词也不续。

## 验证与打包

```text
node scripts/build.mjs
node --test "test/**/*.test.js"
node scripts/verify-package.mjs
node scripts/verify-package.mjs --release --release-dir=dist/0.7.4-desktop
```

最后一条在离线 tarball 安装、导入、Host 路由及真实 SDK 能力检查通过后，将已验证资产与 SHA-256 留在 `dist/`，拒绝覆盖旧版本资产。Host 路由检查使用真实 Cordis 宿主挂载，会校验 `apply()` 的返回值是否为合法 effect，而不是只调用函数的假 ctx。测试不使用真实会话，安装检查仅在独立临时目录；发布/提交/推送由 lead 统一负责。

更多协议与跨项目测试 API 见 [协议](docs/PROTOCOL.md)，发布及验收边界见 [发布说明](docs/RELEASE.md)。

### 0.3.1 Desktop 设置修复
- 设置接口采用根绝对路径，错误显示于测试按钮附近，2 秒更新状态。
- 显式测试不合并进进行中的心跳；按钮忙状态始终复位。
- 声明 connection.authentication 依赖，接受已认证 Desktop owner 而不误要求 browserPeer 身份。
- 真实 Desktop 设置按钮完成双向 challenge 并产生共享通过记录；81 项测试通过。灯亮不证明真实模型恢复已成功。
