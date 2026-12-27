# 0.7.1 发布与验收边界

0.7.1 适配 DSH `^0.4.0-rc.1`，修复 DIC 安装失败。它移除了全部运行时 `dependencies`、`optionalDependencies` 和 `peerDependencies`；SDK 只从 DSH 宿主安装目录加载。安装包不再需要 pnpm 解析依赖树，也不会重链接其他插件。

安装包 `dist/0.7.1-desktop/dsh-ir-connect-0.7.1.tgz` 已随 `v0.7.1` 发布；具体字节数与 SHA-256 以同名 `.tgz.sha256` 和 Release 资产为准。

构建流程：`npm run release:prepare`。其中 `verify-package.mjs --release` 用空 npm 缓存执行 `--offline` 安装，要求安装不访问网络、包里没有任何运行时依赖字段、安装后没有嵌套 `node_modules`，并从 Host 形状的目录解析 SDK。它只在 `dist/` 内写入，不覆盖既有资产。

发布用 `node scripts/create-release.mjs release|assets|publish|verify dist/0.7.1-desktop`，要求标签已推送且指向 HEAD。禁止在本机 DSH profile 安装插件来验证发布。

0.2.2 移除「IR 工作区」设置和硬编码开发路径，默认读取 Magpie 发布的本机发现文件；忽略旧 irWorkspace，保留可选的手动 infoFile。

## 要上传的资产

- `dist/0.2.2-final/dsh-ir-connect-0.2.2.tgz`：npm 格式原生 DSH bundle（不是仓库源码压缩包）。
- `dist/0.2.2-final/dsh-ir-connect-0.2.2.tgz.sha256`：下载完整性校验。

0.2.2 保留合法 Cordis effect 返回行为，增加原生 DSH 设置入口，并修复显式测试被轮询吞掉以及 echo 前健康快照造成的双向显示滞后。运行版本、心跳和测试共用包清单版本；未保存的发现路径不会被轮询覆盖。

排查时真实 desktop profile 安装副本仍为 0.1.1，清单及 bridge 心跳/测试硬编码均为 0.1.1；工作区 0.2.0 不会自动替换它。旧代码还误将 Host SDK 的 `getOrigin()` 当成 `.origin` 属性，并假设 Desktop 转发的 POST 必定带 Origin。新路由使用实际的 `getOrigin()`、`connection.admit(req)`，并要求本地 socket、精确 Host、已认证浏览器所有者、合法请求来源及显式动作头。未提供未认证回退。

## 构建者步骤

```text
node scripts/build.mjs
node --test "test/**/*.test.js"
node scripts/verify-package.mjs --release --release-dir=dist/0.2.2-final
```

脚本通过当前 Node 旁的 npm-cli.js 执行，不通过 shell 拼接路径。npm pack 不执行 lifecycle scripts；安装使用 --offline、--ignore-scripts、--legacy-peer-deps，仅安装插件 payload。DSH 自己提供 SDK peer；本项目真实 SDK 能力另行核验。

脚本不覆盖旧资产。只使用 `dist/0.2.2-final/` 中的发布候选、SHA-256 和同目录报告，不要上传早期 `dist/0.2.2/` 候选。

## 恢复支持范围：方案 B

当前只支持可证明安全的 named group：affinity 关闭，或缺省且可证明没有额外组选路行为；组内为静态 API provider，具有显式 models，当前调用可见模型目录与配置快照足以构成完整次序。

IR 为该次恢复建立**一次性内存顺序**，将本次实际坏模型置于末位，选择该完整次序中首个不同的明确模型，作为唯一一次「继续」请求的目标。该恢复路由必须验证原组、同会话、有效 ACK、配置快照与一次性 resume-id。

**不支持** auto group、显式 turn、动态插件账户组、复杂组限制、受限/不完整目录或未知组选路语义；这些情况拒绝自动继续，不猜测或降级放行。

不会修改 providers、停用账户或持久化更改原组；不声称该一次性路由等价于运行时整个组的完整 failover，也不保证目标模型本次一定成功。只有精确回执与有效置后 ACK 通过才能发「继续」，连通灯不是授权。

## 已验证与未验证

本地测试包括原生事件/状态机、真实 loopback HTTP BridgeClient、错误/过期/身份错配、人工输入与 ACK 等待取消、并发 scope 隔离、一次性 resume-id、真实 SDK 标记及消息构造能力、客户端模块注册、离线 tarball 安装导入、真实 Cordis 宿主挂载。

Host/Agent 由受控替身驱动；已按真实 0.2.2-rc.5 Electron `forwardWebRequest` 与 Host SDK 形状测试受控 Desktop 载体，驱动发布客户端操作状态、保存和测试，覆盖缺少认证、错误所有者、跨源、迟到轮询、两端测试、旧证明、过期及旧 IR。**不等同于真实 DSH GUI 安装或真实模型恢复验收。** 本次未向真实会话发消息、未修改 IR 或 DSH 核心、未提交或推送。授权后通过官方 desktop CLI 尝试一次本地 tarball 升级（offline、ignore-scripts），但供应链锁文件校验因缺少 devtools-protocol 离线元数据失败；没有绕过政策、手工覆盖或重试。真实安装仍为 0.2.1，四个 profile 配置文件与快照字节一致，其他插件版本不变。

## 本机部署尝试回执

- 官方命令入口：安装目录的 DeepSeek Harness.exe 以 ELECTRON_RUN_AS_NODE=1 运行 dsh-desktop-host/lib/cli.js；不唤前台、不启动替换服务。
- 错误：ERR_PNPM_NO_OFFLINE_META，锁文件供应链检查 111 项缺 devtools-protocol 元数据；命令 exit 1，安装保持 0.2.1。
- 官方日志：C:/Users/10975/.dsh/profiles/desktop/.plugin-manager/logs/operation-Mw7fdm/pnpm.log。
- 快照：C:/Users/10975/AppData/Local/Temp/dsh-uac-deploy-dvEJ6o。package.json、pnpm-lock.yaml、pnpm-workspace.yaml、cordis.patch.yml 未改变。
- 后续应由用户在原生插件管理器联网更新；不能将发布候选或源码连接探针说成已安装成功。

## lead 集成检查表

- IR info inline token + origin URL，DSH 唯一 provider baseURL=info.url+/v1。
- health/config/heartbeat/test/receipt/defer 均 Bearer；IR 剥离所有私有 header 与 marker/receipt。
- challenge 回显本次 IR 发出的 challenge；connected 不可覆盖明确 roundtrip=false。
- receipt 内 expiresAt、实际模型、terminal/eligible；defer 五字段与 applied ACK 四身份、revision/until。
- 恢复 proxy 同会话、原 group、有效 ACK until、一次性 resume-id，不能返回已坏模型。
- 真实 GUI 装包、默认关闭和手动配置提示，以及启用/关闭/停止/切换会话运行验收由 lead 安排。
