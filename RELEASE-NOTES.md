# IR连接 0.7.1

- **修复 DIC 安装/升级反复失败（ERR_PNPM_EPERM）**：0.6.2 和 0.7.0 把 `@deepseek-ai/dsh-llm`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-error` 作为运行时 `dependencies`。pnpm 因此在每次 DIC 安装时重建整个 profile 依赖树；Windows 上重新导入 `dsh-rewind-plugin` 时，正被 DSH 加载的原生 `store.node` 无法替换，报 `dsh-rewind-plugin_tmp_*\lib` EPERM。
- **修复网络失败放大**：上述依赖还会额外请求 npm registry 和 GitHub，网络稍差就出现超时、连接重置或低带宽重试。0.7.1 的 tarball 没有任何运行时依赖，安装只下载 DIC 一个包；发布门禁用空 npm 缓存执行 `--offline` 安装，不需要依赖仓库。
- **仍使用宿主 SDK**：`lib/host-sdk.js` 只从 `DSH_INSTALL_DIR` 或宿主运行路径解析 `@deepseek-ai/dsh-llm`，不把第二份 SDK 装进 profile。这样主循环请求标记仍是宿主同一模块实例。
- **安装建议**：优先使用 Release 资产 URL `https://github.com/yuexian7/dsh-ir-connect/releases/download/v0.7.1/dsh-ir-connect-0.7.1.tgz`，避免 GitHub 仓库地址的 `git ls-remote` 探测。
- 兼容范围仍为 DSH `^0.4.0-rc.1`。功能行为与 0.7.0 相同，无迁移步骤。

验证：DIC 127 项测试通过；tarball 空缓存离线安装、无嵌套依赖、宿主 SDK 定位、真实 Cordis 挂载与未认证拒绝检查通过。测试不向真实模型发请求，也未在本机 DSH profile 安装插件。

# IR连接 0.7.0

适配 DSH 0.4（`^0.4.0-rc.1`），已对照 Desktop 0.4.0-rc.1 验证。使用 DSH 0.3 的用户请保留 DIC 0.6.2。

- 使用宿主 SDK 识别主循环请求，修复插件单独安装依赖时无法识别请求的问题。改用 `agent/request-finish` 读取失败原因，成功请求不触发失败处理。
- 指纹测试使用默认环境主目录，按工作区登记会话。清理改用 DSH 原生删除接口，先检查归属、活动和关联会话，再核验删除结果。
- **升级注意**：DSH 0.4 的请求地址只读。使用自动继续时，请把本机 Magpie 的 `baseURL` 设为「IR连接」显示的 IR 桥地址（原来不带 `/v1` 的仍不带）。已有桥地址无需修改。直连不会附加私有头，也不会产生恢复所需的回执。

验证范围：离线回归、安装包和宿主 SDK 请求标记；未调用真实模型，未在尚未发布的 DSH 0.4.0 正式版上验收。

# IR连接 0.6.2

- **修复 DIC 更新后启用失败**：更新到 0.6.1 后，插件携带了一份从旧源码目录遗留的嵌套 `node_modules`，其 pnpm 目录符号链接触发 `EPERM: operation not permitted, stat ...dsh-typert-protocol`；清理后再启用还发现运行时动态 import 的 `@deepseek-ai/dsh-llm` 仅声明为 peer。0.6.2 将 `@deepseek-ai/dsh-llm@0.2.2-rc.5` 及其必需的 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-error` 声明为正式运行时依赖，随包由 pnpm 安装，不再依赖这份残留目录。
- **兼容性边界不变**：DSH 插件引擎范围仍为 `>=0.2.2-rc.5 <0.4.0`，内置 SDK 闭包固定为 0.2.2-rc.5；原有自动走桥、配置 ACK、上游异常自动继续和指纹测试行为不变。
- **验证**：118 项 DIC 测试通过，`release:prepare` 打包、临时安装、真实 Cordis 挂载与运行时依赖闭包 import 通过；当前运行中的 DSH 可能缓存旧解析路径，更新后需重启一次，再确认插件已启用。

# IR连接 0.6.1

- **修复「上游错误后不自动继续」的主因**：以前必须手工把 DSH 的 Magpie provider baseURL 改成 IR 桥 `127.0.0.1:34679/v1`；实际配置仍指向 `3425` 时，IR 根本看不到请求，也无法生成 request-id 与回执。现在启用 DIC 后，`magpie` / `magpie-responses` / `magpie-anthropic` 请求会在内存中自动改走 IR 桥，桥再原样转发到原来的 Magpie 地址，provider/model/API 类型和 API Key 全部保持原样。停用 DIC 时完全不改地址。
- **IR 配置同步带明确 ACK**：`/v1/config` 返回配置版本；DIC 在下一心跳发送 `configAck`，IR 健康状态显示 `configRevision` / `configSynced`。IR 刷新数据或修改上游异常关键词后，DIC 会重新读取并确认，未确认前继续轮询。
- **IR 路由组恢复**：IR 0.22.1 起，named group 无法证明完整次序时会退回同一个 `group/` 别名，把坏模型记入 avoid 后由 IR 智能路由绕开；不再直接拒绝所有带 routing/affinity 的组。
- 忽略项：上游异常观察仍由 IR 设置页显示；DIC 只负责请求身份、回执、置后 ACK 和「继续」，不保存或回显会话正文。

验证：DIC 118 项测试通过（新增自动改桥、配置 ACK 用例），构建与离线包校验通过。真实付费模型上的自动继续仍建议在用户自己的会话里做一次实机确认。

---
# IR连接 0.6.0

- 指纹测试的每题回复加输出上限：通过 DSH `AgentOptions.maxTokens` 限制每次请求 1500 token，防止模型陷入死循环一直输出。
- 增加空闲看门狗：60 秒内没有任何输出（含推理/工具增量）就中断该题；原 240 秒整轮硬上限保留兜底。
- 被上限截断或空闲中断的回合先做格式自检：只接受 1–355 的整数列表（可带一对代码围栏），数字个数不少于题目要求；不合格时把「超限/无输出 + 具体格式原因」交回 IR，IR 直接把这题显示为失败。
- 新增单题重试（`kind:"retry"`）：DIC 删除这道题的旧错误会话，按同一模型与思考档位新建一次性会话重发同一题，回答结束立即删除该会话；不会长期留下会话。
- ask 步骤的 `slots[]` 新增 `expected`（只用于中断后的格式自检，不参与比对），`results[].interrupted` 标明被上限截断或空闲中断。
- 顺带把模型目录里的思考档位上报逻辑用于 IR 展示：DIC 一直上报 `efforts: [{id,name}]`，IR 0.22.0 修复了把它当字符串过滤掉的问题。

验证：DIC 115 项测试通过（新增 10 项输出上限/空闲/重试用例），构建门禁与离线 tarball 校验通过。真实付费模型上的截断与桌面端提醒未在本机实机验证。

---
# IR连接 0.5.0

- 指纹测试逐题完成即上报，IR 实时更新结果，无需等整轮三题全部结束。
- 测试结束（含失败/取消）后直接删除本次由 DIC 创建并持有的三个临时会话，而非仅归档：先停止活动、清除未读提醒，再安全移除对应 JSONL 目录和索引，避免绿色圆点及任务栏角标残留。
- 仅清理本次任务持有的会话，不按 step 的任意 ID 删除；所有解析路径、格式和所有权检查失败时不删盘。

验证：DIC 105 项测试通过、构建通过。桌面端提醒角标与真实临时会话删除未在本机实机验证，发布说明不把它作为已实测结果。

---
# dsh-ir-connect 0.4.0（IR连接 / DIC）

- 仓库与包名由 `dsh-upstream-auto-continue` 改为 `dsh-ir-connect`，标题「IR连接」，简称 **DIC**。
- 新增指纹测试连通（`lib/fp.js`）：由 IR 发起并确认连通，DIC 在默认工作区开 3 个聊天模式会话，按请求模型与思考档位执行多轮测试，回答与错误分开回报；全部结束后由 IR 通知归档。
- 上报 DSH 模型目录与思考档位（`/v1/fp/catalog`），供 IR 页面直接选择。
- 保留原有「上游异常自动继续」（方案 B）的全部行为与守卫。
- 测试：新增 `test/fp.test.js`、`test/fp-engine.test.js`、`test/fp-cross.test.js`（IR 真实 bridge 与 DIC 端到端对齐）。

---
# IR连接 0.3.0

- 移除无实际必要的「IR 工作区」输入框以及硬编码的开发目录。默认直接读取当前用户 Magpie 发布的 IR 桥接发现文件，不再依赖源码工作区或固定安装路径。
- 旧设置中的 `irWorkspace` 不再参与连接发现；已启用状态与手动指定的 `infoFile` 保留。下次保存只写有效设置。
- 保留可选的桥接信息文件覆盖：明确指定后读取失败不会静默换到另一个连接。
- 增加旧路径迁移、设置保存与客户端不再出现工作区字段的回归测试。

验证：构建通过；80 项测试通过，0 失败、0 跳过；tarball 离线安装、载荷一致性、真实 Cordis/SDK 与 Desktop 载体检查通过。新源码经标准发现连接本机已安装 IR 完成双向 challenge 测试，不发送会话消息。

运行中的 DSH 部署与网页刷新需要单独核实：源码测试和临时安装不等同于正在使用的 DSH 已更新。

## 0.3.0
- 适配 DSH 0.3.0-rc.1：使用官方 SDK，支持范围 >=0.2.2-rc.5 <0.4.0，不通过版本豁免绕过兼容检查。
- 官方 0.3 SDK 下 80 项测试通过；独立离线 tarball 安装、payload 一致性、Cordis 加载、Desktop 等价载体均通过。
- 保留严格原会话/原请求/终局回执校验，默认关闭；不增加收费模型请求、不更改用户配置。
- 真实付费模型会话恢复及本机原生更新未验证。
