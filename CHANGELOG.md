# 变更日志

[English](CHANGELOG_EN.md)

本项目遵循 [Keep a Changelog](https://keepachangelog.com/) 格式。

## [未发布]

### 修复

- **工具调用进度：** 同一轮连续三次进度发送失败后停止发送其余工具进度，包括已排队事件。
  普通回复不受影响。`sendMessage` 的成功 HTTP 空响应仍视为失败，并记录可辨识的脱敏错误码。
- **ClawHub 安装：** 安装命令和新生成的 ClawHub 包中的 `openclaw.install.clawhubSpec`
  改用带发布者的 `clawhub:@newfuture/openclaw-wechat`。在 OpenClaw `2026.6.1`、`2026.6.35`
  等版本上，若下载返回 HTTP 404，请改用 `openclaw plugins install npm:openclaw-weixin`。
- **命令鉴权：** 在使用 ingress 的宿主上，先将 `openclaw-weixin:<sender-id>` 格式的
  所有者配置与原始发送者 ID 对齐，再应用命令名单限制。已配对的所有者无需删除通道前缀
  即可进入宿主的 `/exec` 处理流程。也支持 `openclaw-wechat:` 别名；在支持账号限定
  所有者的宿主上，`account:openclaw-weixin:<account-id>:<sender-id>` 仅匹配接收账号的主 ID 或绑定别名。
  账号配对要求、Exec 策略和审批要求均保持不变。
- **微信 API 超时：** 同一个请求超时覆盖等待响应头和读取成功响应体。收到非 2xx 响应头后立即报告
  HTTP 状态；长轮询读取超时后沿用原游标继续拉取。

## [3.3.4] - 2026-12-13

### 修复

- **主动发送：** 未启动网关的进程也能在内存未命中时按账号读取当前收件人的 context token。
  按需读取不写入网关缓存。自动选择只考虑已启用账号；出现多账号匹配、账号状态无法读取、
  清理计划未完成或候选账号待清理时停止选择。显式发送要求主账号已注册、别名映射可读且不在
  待清理目标中；媒体传输在下载/上传前后均会检查并刷新收件人的 token。网关原子替换持久化
  文件，并在主账号凭证中通过可选恢复字段跟踪登录清理，重试可保留已有所有者和未完成目标，
  同时安全清理旧主账号遗留的绑定别名文件。

## [3.3.3] - 2026-12-04

### 修复

- **私聊鉴权：** 未配对且未保存所有者的账号不再接受入站消息。入站本地命令和媒体下载
  均在发送者通过鉴权后执行。仅有 token 的账号可通过重新扫码并完成登录确认来保存所有者。
- **媒体下载：** 入站 CDN 和出站远程媒体使用 OpenClaw 的受保护请求，限制下载大小和时长。

## [3.3.2] - 2026-10-29

### 修复

- **开发 SDK：** 将 OpenClaw 依赖和构建元数据更新到稳定版 `2026.10.5`，
  CI 兼容性目标使用 `x` 范围自动选择对应月份最新稳定补丁版，最低宿主仍为 `2026.6.1`。
- **入站语音：** 无转写且缺少媒体数据、密钥，或已选中的语音下载失败时，向 agent 传递占位文本，
  并在发送者鉴权通过后记录脱敏警告，不再静默传递空内容。保留已有正文、附件和媒体优先级，
  不将因优先级跳过的完整语音误报为不可用，无需新增配置。

## [3.3.1] - 2026-10-16

### 修复

- **发送错误判定：** `sendMessage` 返回非零 `errcode` 时不再误报成功，即使 HTTP 状态为
  200 且 `ret` 缺失或为 0。保留原有 `ret` 错误优先级，不清理 token 或自动重试。
- **CLI 元数据注册：** 在 `cli-metadata` 模式直接返回，不访问宿主禁止使用的 runtime，
  也不注册运行时频道。其他注册模式保留宿主版本检查和频道注册，最低宿主仍为 `2026.6.1`。
- **入站消息 ID：** 无损解析 `getUpdates` 中的整数消息和条目 ID，避免超过 JavaScript
  安全整数范围的相邻 ID 在去重与 `MessageSid` 中碰撞。保留安全数字 ID 的既有去重键、
  账号隔离与重放状态；不再将已失真的不安全数字用作可靠身份。

## [3.3.0] - 2026-10-15

### 修复

- **OpenClaw 2026.10：** 已删除的 SDK 子路径改为 2026.6.1 和当前 beta 仍提供的公开导入。最低宿主不变。开发 SDK 改为 `2026.10.3`；`2026.9.4` 保留为兼容性测试。没有配对记录的仅 token 账号仍会收到回复，命令鉴权跟随宿主的命令识别。

## [3.2.3] - 2026-09-27

### 变更

- **发布准备：** 更新 `3.2.3` 发布元数据，不改变运行时行为、宿主兼容性、依赖或插件/频道 ID。

## [3.2.2] - 2026-09-22

### 变更

- **发布准备：** 更新 `3.2.2` 发布元数据，不改变运行时行为、宿主兼容性、依赖或插件/频道 ID。

## [3.2.1] - 2026-09-18

### 变更

- **OpenClaw 开发 SDK：** 固定为 `2026.9.4` 并同步构建元数据，推荐开发环境更新为
  Node.js `24.16.0`。CI 保留旧宿主和 Node.js `22.22.3` 覆盖；插件的最低宿主和
  Node.js 运行时要求不变。

## [3.2.0] - 2026-09-16

### 新增

- **维护报告预览：** 新增手动触发的 gh-aw 维护摘要，仅以 staged 模式预览结果，并分别
  限制主任务和威胁检测的推理额度；不自动创建 issue、PR 或执行发布。

### 变更

- **入站宿主编排：** 使用共用公开上下文 builder，按运行时能力选择路由型或旧版公开分派，
  同时保留 OpenClaw `2026.6.1` 下限、账号隔离和独立审批通道。分派失败不会改走另一
  契约重试。
- **发布包来源优先级：** 仓库、官网和 ClawHub 包改为 ClawHub-first；npm 与
  GitHub Packages 从同一源包生成 npm-first README，不再转换官网内容；各发布 job
  复用验证阶段生成的相同 tarball。

### 修复

- **插件图标元数据：** 移除 ClawHub 针对 OpenClaw `2026.9.4` 校验时报告的顶层
  manifest `icon` URL，将现有品牌图案作为 `assets/icon.png` 打包到所有 registry
  产物中。插件/频道 ID 和最低宿主版本保持不变；图标显示取决于宿主是否支持包内图标。
- **回复 Hook：** 现代入站回复和宿主管理的直接文本/媒体发送由宿主统一执行 hook，避免
  重复修改内容或重复观察发送结果。旧版入站回复与独立调试消息保留本地 hook；成功回复
  返回既有客户端传输 ID。
- **登录重载：** 改为在宿主的当前源配置上只更新频道时间戳，并显式采用宿主的自动重载
  策略，避免旧运行时快照覆盖其他配置。配置写入失败不会回滚已保存的登录凭据。
- **分块回复：** 默认恢复按顺序发送工具调用之间完成的文本块，并支持通过频道级或账号级
  `blockStreaming: false` 仅发送最终回复。

## [3.1.6] - 2026-08-22

### 修复

- **诊断隐私：** 普通日志现在会完全遮盖标识符和令牌；显式启用的 DEBUG 日志最多显示脱敏
  短前缀；诊断信息不再持久化消息正文、URL 查询参数、二维码 URL 或原始文件系统路径。

## [3.1.5] - 2026-08-16

### 变更

- **Node.js 兼容范围：** 发布包现在声明支持 Node.js `>=22.22.3`，包括 Node.js 24 和
  26；CI 新增当前 Node.js 26 兼容性验证。

### 修复

- **OpenClaw beta 配置兼容：** 插件入口和 channel 注册现在共用宿主提供的 JSON Schema
  边界，不再导入已移除的 `openclaw/plugin-sdk/zod`；该 schema 覆盖文档中的
  `botAgent`、进度消息和字符串/数字路由标签，使插件可在新版宿主加载且不会携带第二份
  Zod。

## [3.1.4] - 2026-08-12

### 修复

- **发布版本缺口：** npmjs 和 GitHub Packages 不再要求仓库中间版本已发布；流程仍会检查
  当前精确目标、要求 `latest` 低于待发布版本、在不可逆边界前重新检查远端状态，并对非
  404 查询错误显式失败。

## [3.1.3] - 2026-08-12

### 修复

- **发布流程可靠性：** npmjs、ClawHub 和 GitHub Packages 现在从已验证的 release tag
  并行发布，并以成功的发布响应完成各自任务，避免 npm registry 的即时可见性延迟使已成功的
  发布失败；GitHub Release 在三个包目标完成后收尾。ClawHub OIDC 可信发布不再覆盖包
  owner。

## [3.1.2] - 2026-08-12

### 变更

- **Channel ID 别名兼容：** 在 OpenClaw 2026.7.1 及以上版本，将
  `openclaw-wechat` 声明为 channel 别名；`openclaw-weixin` 继续作为唯一规范
  plugin/channel ID、配置键和状态命名空间。

## [3.1.1] - 2026-08-11

### 变更

- **ClawHub 发布准备：** 新增从规范 npm tarball 生成 `openclaw-wechat`
  ClawPack 的受约束转换、PR dry-run，以及仅允许在匹配 release tag 上手动触发的 GitHub
  OIDC 可信发布流程；npm 包名和插件/频道 ID 仍为 `openclaw-weixin`。公开 listing
  尚需维护者在下一正式版本完成首次发布与 publisher 绑定。

### 修复

- **缺 contextToken 时拒绝发送（消除静默丢弃）：** 5 个发送入口
  （`sendMessageWeixin` / `sendMessageItemWeixin` / `sendImageMessageWeixin` /
  `sendVideoMessageWeixin` / `sendFileMessageWeixin`）在 `contextToken` 缺失时
  由原先 `logger.warn` 后继续发送改为在调用后端前直接抛出错误，因此不会在缺少
  token 时返回本地生成的「假成功」`messageId`。这些入口自身的接收方日志改用
  `redactToken` 脱敏（见 Tencent/openclaw-weixin#247）。

## [3.1.0] - 2026-08-10

### 修复

- **OpenClaw SDK 入口兼容：** `createTypingCallbacks` 改从
  `openclaw/plugin-sdk/channel-message` 导入，同时兼容仍提供旧入口的最低宿主和已经移除
  `channel-runtime` 的新版宿主；CI 针对两类实际 SDK 构建并导入该边界，且执行无 mock
  插件注册冒烟。
- **context token 用户 ID 大小写规范化（发送 ret=-3）：** context token 的账号级内存键和
  持久化键统一对用户 ID 做小写规范化；getUpdates 返回混合大小写 ID、OpenClaw 会话目标
  为小写或重启恢复旧格式文件时，仍能命中正确 token
  （见 Tencent/openclaw-weixin#243）。
- **QR 登录保留稳定 `--account` 别名（逻辑映射）：** `channels login --account <alias>`
  成功后凭证与状态仍落在服务端 `ilink_bot_id`（primary hash）下，并写入一对一
  `alias → hash` 映射供 bindings / 出站解析；`listAccountIds` / monitor 只使用
  primary；`config.isEnabled` 对别名返回 false，避免宿主 `start(alias)` 建 task
  后触发重启循环。宿主 `default` 哨兵不会变成别名；`alreadyConnected` 在不歧义时
  只登记映射，对已有 primary hash 重登为 no-op；拒绝与其它 bot 冲突的别名凭证，
  不搬迁 sync/context/allow-list；索引原子写入，失败时保留原索引。

## [3.0.2] - 2026-08-05

### 变更

- **入站媒体按 Agent 隔离：** 图片、视频、文件和语音现在按已路由的 Agent 存入
  `weixin/<agentId>/inbound`，避免多 Agent 部署中的媒体文件混放及跨 Agent
  访问；无法解析 Agent 时继续使用兼容旧版本的 `inbound` 路径。

### 修复

- **入站 getUpdates 双投递：** ordinary / approval 两条 admission 车道在处理前通过
  OpenClaw `createClaimableDedupe`（账号隔离的 `resolveFilePath`，落在
  `openclaw-weixin/replay-dedupe/`，兼容最低宿主 `2026.6.1`）认领稳定去重键
  （`message_id` → `client_id` → `seq` → 正文指纹），成功后写入 24 小时墓碑，
  避免 iLink 长轮询至少一次投递（约 1 秒重放）以及长任务卡住后的更长窗口重投
  把同一条消息跑两遍 AI，并在进程重启后仍生效。失败与 abort 会 release 以便
  重试。进行中的重放会立刻释放 admission 车道，在车道外观察持有者，仅在
  release 时重新入队，避免挡住后续不同消息。认领成功后的每一步都在 claim
  生命周期内。Fallback 优先用 item `msg_id` 摘要，绝不只按发送者建键。重复
  投递日志只记录非敏感的 identity 种类。该窗口是**重放去重 / 墓碑窗口**，不
  会吞掉用户故意再发且带有新 `message_id` 的消息。存在传输层 id 时
  `MessageSid` 使用同一稳定键。移植自
  [Tencent/openclaw-weixin#240](https://github.com/Tencent/openclaw-weixin/pull/240)；
  跟踪
  [NewFuture/openclaw-weixin#36](https://github.com/NewFuture/openclaw-weixin/issues/36)。

## [3.0.1] - 2026-08-02

### 变更

- 将 npm 发布绑定到受保护的 `npm-publish` environment；自动检查全部通过后需由
  仓库管理员审批，且 OIDC 发布权限仅授予审批后的发布 job。
- npmjs 发布成功后由同一工作流同步发布 GitHub Packages 镜像
  `@newfuture/openclaw-weixin`，再创建使用中英文变更日志说明的 GitHub Release；
  重试时会分别跳过已存在的包版本并补齐缺失目标；包括 registry 为空的情况，前一
  仓库版本尚未完成镜像时不会发布后续 GitHub Packages 版本。
- 将最低支持的 OpenClaw 宿主扩展至 `2026.6.1`，保留 `2026.7.1` 作为常规开发
  基线，并增加最低宿主版本的完整 CI 构建与测试。

## [3.0.0] - 2026-07-31

### 新增

- exec 审批提示现在会分别展示便于复制的 `/approve` 代码块：转发提示会按 OpenClaw
  允许的决策附加各个短 ID 操作，直接提示则会将 `Other options` 下的每条命令拆成
  独立代码块。

### 变更

- 将社区 npm 包与插件版本更新至 `3.0.0`，作为统一使用
  `openclaw-weixin` 单一标识后的首个版本。
- 将仓库、npm 包、插件和 channel 名称统一为 `openclaw-weixin`，并简化为仅发布
  一个包。
- 将 MIT 许可证正文统一为标准格式，并随包发布说明性 `NOTICE`，保留腾讯上游
  署名及社区修改声明。
- 增加发布元数据门禁，并在 `main` CI 全部通过后幂等协调发布标签、npm 状态及
  发布任务，将标签固定在版本转换提交并按版本顺序触发对应发布。
- 将中文设为默认 README，将英文版移至 `README_EN.md`，并保留
  `README.zh_CN.md` 作为兼容入口。
- 将最低支持的 OpenClaw 宿主提升至 `2026.7.1`，并使运行时检查、包元数据、
  开发环境及 CI 的 Node.js 最低版本与该版本保持一致。
- 将插件安装与腾讯官方包原位替换统一为同一条 `--force` 命令，并单独说明账号
  接入、重载验证及 Agent 安装流程；详细用法和协议参考移至随包发布的 `docs/`
  目录。

### 安全

- 将存在漏洞的开发期传递依赖覆盖为已修复版本，并在 CI 与 npm 发布流程中
  增加中危及以上依赖审计门禁。

## [2.4.6] - 2026-07-23

### 变更

- 基于腾讯 `@tencent-weixin/openclaw-weixin` 准备首个社区维护的未加 scope
  npm 发行包 `openclaw-weixin`。
- 保留内部 `openclaw-weixin` 插件/channel ID、配置键与状态目录，支持原位
  切换。
- 增加社区仓库元数据、包内容检查和 npm Trusted Publishing 工作流。
- 将运行时兼容检查与文档统一为 OpenClaw `>=2026.5.12`、Node.js `>=22`。

## [2.4.5] - 2026-06-22

### 新增

- **`classifyFetchError` — 网络错误分类：** `src/api/api.ts` 新增 `classifyFetchError` 工具函数，将 fetch 级错误分类为 `dns` / `tcp` / `tls` / `timeout` / `unknown`。`apiGetFetch` 与 `apiPostFetch` 在失败时输出结构化日志（type, description, code），便于排查网络问题。覆盖 ENOTFOUND、ECONNREFUSED、ETIMEDOUT、SSL/TLS、AbortError 等场景的完整测试。
- **`sendMessage` 返回值校验：** `sendMessage` 现在解析服务端返回的 `SendMessageResp`（`ret` / `errmsg`），`ret` 非零时抛错，避免消息发送静默失败。

### 变更

- **`SESSION_EXPIRED_ERRCODE` → `STALE_TOKEN_ERRCODE`：** 在 `src/api/session-guard.ts` 中重命名，更准确地描述 token 过期（-14 表示 token 失效，而非 session 过期）。`monitor.ts` 与测试中所有引用同步更新。
- **错误日志改进：**
  - `monitor.ts` 中 `getUpdates` 的错误日志使用 `classifyFetchError` 输出分类信息（type, description, code）。
  - `monitor.ts` 移除重复的 `errLog` 日志行，仅保留 `aLog.error`。
  - CDN 上传失败日志（`cdn-upload.ts`）增加脱敏 URL 和错误 cause 信息。
  - `downloadRemoteImageToTemp`（`upload.ts`）增加 fetch 网络错误详情日志。
  - API GET/POST fetch 失败日志（`api.ts`）增加脱敏 URL、超时设置及错误分类信息。
- **最低宿主版本升级：** `peerDependencies.openclaw` 和 `install.minHostVersion` 从 `>=2026.3.22` 升至 `>=2026.5.12`。

### 新增（开发/工程）

- **`outbound-hooks.test.ts`：** 新增测试文件，覆盖 `applyWeixinMessageSendingHook`（无 hook、内容修改、取消、错误容错）和 `emitWeixinMessageSent`（无 hook、成功、失败走 fire-and-forget）各场景。

### 修复

- **`pairing.test.ts` mock 路径：** `vi.mock` 目标从 `"openclaw/plugin-sdk"` 修正为 `"openclaw/plugin-sdk/infra-runtime"`。
- **`api.test.ts` sendMessage 测试 mock：** 成功用例的 mock 返回值从 `""` 改为 `"{}"`，与 `sendMessage` 新增的响应解析逻辑一致。

## [2.4.4] - 2026-05-22

### 新增

- **工具调用进度消息：** 模型执行 tool 时，发送 `TOOL_CALL_START` / `TOOL_CALL_RESULT` 进度消息，可通过 `replyProgressMessages` 开关控制（默认开启）。
- **请求中断信号支持：** `apiPostFetch` / `getUpdates` 现在接受外部的 `AbortSignal`。当网关停止或热重载频道时，正在进行的 long-poll 请求会被立即取消，无需等待服务端超时。

## [2.4.3] - 2026-05-08

### 修复

- **`iLink-App-Id` / `iLink-App-ClientVersion` 请求头在生产环境为空 / `0`。** `readPackageJson` 用固定的 `../../` 从 `import.meta.url` 推算 `package.json`，但 TypeScript 构建（`tsconfig.include` 同时包含 `index.ts` 和 `src/**/*.ts`）实际产物是 `dist/src/api/api.js`（多出一层 `src/`），导致解析到不存在的 `dist/package.json`，catch 返回 `{}`。改为从当前模块所在目录向上逐级查找，并通过 `name` 包含 `openclaw-weixin` 或存在 `ilink_appid` 字段来确认是本插件自己的 `package.json`，同时兼容开发态（`src/api/`）和发布态（`dist/src/api/`）布局。`src/api/api.test.ts` 新增 5 个用例覆盖编译产物布局、开发布局、途经 `node_modules/<dep>/package.json` 不被误识别、找不到时返回 `{}`、坏 JSON 容错继续向上查找。
- **`openclaw channels login` 在 "已连接过此 OpenClaw" 场景下被误判为失败。** 服务端返回 `binded_redirect` 时本地凭据其实仍有效，但旧逻辑返回 `connected: false`，`channel.ts` 的 `auth.login` 据此 `throw`，CLI 非零退出，导致 `openclaw-weixin-installer` 等自动化脚本误打印"首次连接未完成"。`WeixinQrWaitResult` 新增 `alreadyConnected` 字段，QR 轮询在 `binded_redirect` 时置为 `true`；`auth.login` 据此仅记录消息、不抛错，CLI 以 0 退出。

## [2.4.2] - 2026-05-07

### 修复

- **Node 24 / undici 兼容性——所有请求 `TypeError: fetch failed`。** 从 `buildHeaders` 中移除手动设置的 `Content-Length`。Node 24 自带的 undici 不允许调用方预设 `Content-Length`，会以 `UND_ERR_INVALID_ARG: invalid content-length header` 拒绝整个请求，导致所有 CGI 调用失败。改由 `fetch` 根据请求体自动计算，恢复在 Node 24 下的网络调用。
- **OpenClaw ≥ 2026.5.x——微信 runtime 初始化超时无限重启。** 移除模块作用域的 `pluginRuntime` 全局变量（同时删掉 `src/runtime.ts`），改为按调用从网关 ctx 中读取 `ctx.channelRuntime`。原先的全局是在插件注册阶段写入的，但较新宿主改为按调用注入 runtime surface，启动时拿不到/拿到旧值，channel 启动一直超时进而被反复重启。

### 移除

- **冗余脚本与入口：** 删除调试用的 `scripts/test-full-upload.ts` / `scripts/test-upload-url.ts`，以及遗留的 `index.ts` 转发文件。对调用方无行为变更。

## [2.4.1] - 2026-05-04

### 新增

- **npm 包内携带 dist 产物作为 channel 入口：** `package.json` 的 `files` 加入 `dist/`，`openclaw.runtimeExtensions` 设为 `["./dist/index.js"]`；宿主直接加载预编译的 JS 入口，不再依赖装包时的 TypeScript 源码，避免在较严格的宿主版本上出现 `requires compiled runtime output for TypeScript entry index.ts` 错误。
- **`openclaw.plugin.json` 频道配置：** 在 `openclaw.plugin.json` 中声明 `channels` 与 `channelConfigs`，使较新宿主（≥ 2026.4.x）能直接渲染频道选择 UI，无需回退到 `package.json#openclaw`。

## [2.3.1] - 2026-04-28

### 新增

- **`bot_agent` 请求字段：** 上行 CGI 现在携带由上层应用提供的 `bot_agent`（类似 UA 的 `name/version (comment)` 语法，支持多个 product），按上层应用的 channel 配置传入；`src/api/api.ts` 中的 `sanitizeBotAgent` 负责清洗与长度上限，缺失或不合法时回落为 `OpenClaw`。
- **扫码时上送 `local_token_list`：** `fetchQRCode` 现在带上本地最近 10 个 `bot_token`，让服务端识别"已绑定到本端"的 bot 并下发 `binded_redirect`，避免重复发会话。
- **配对码登录流程：** 服务端要求二次校验时（`need_verifycode` / `verify_code_blocked`），`waitForWeixinLogin` 通过 stdin 提示用户输入 `verify_code` 并做有限次重试。
- **`binded_redirect` 处理：** QR 轮询新增分支，输出 `✅ 已连接过此 OpenClaw，无需重复连接。` 并优雅返回。
- **连接状态通知（start/stop）：** `gateway.startAccount` 在 provider 注册后调用 `notifyStart`，新增的 `gateway.stopAccount` hook 调用 `notifyStop`，便于上游微信服务端对账户在线状态进行对账。

### 变更

- **扫码登录文案：** 调整 QR / 扫码相关的提示文案；同时移除 `fetchQRCode` / `startWeixinLoginWithQr` 的客户端超时，长轮询仅受服务端与网络栈限制。

## [2.1.10] - 2026-04-24

### 新增

- **连接状态通知（start/stop）首次引入：** 账号启动时发送 `notifyStart`，关闭时通过新的 `gateway.stopAccount` hook 发送 `notifyStop`。该能力在后续 2.3.x 中保留。

## [2.1.9] - 2026-04-20

### 新增

- **外发 hook 支持：** 为所有外发路径（`sendText`、`sendMedia`、`process-message` 中的入站回复 `deliver`）接入 `message_sending`（发送前拦截/修改）和 `message_sent`（发送后通知）hook。hook 逻辑抽取至共享模块 `src/messaging/outbound-hooks.ts`。

### 变更

- **清理：** 移除 `sendWeixinOutbound` 签名中未使用的 `mediaUrl` 参数。

## [2.1.8] - 2026-04-07

### 变更

- **Markdown 过滤器：** `StreamingMarkdownFilter` 放开了更多 Markdown 格式的保留。

## [2.1.7] - 2026-04-07

### 修复

- **插件注册重入：** `channel.ts` 中将 `monitorWeixinProvider` 改为在 `startAccount` 内部懒加载（`await import(...)`），避免插件注册阶段提前拉取 monitor → process-message → command-auth 依赖链，导致 plugin/provider registry 重入。
- **初始化副作用：** `process-message.ts` 中将 `resolveSenderCommandAuthorizationWithRuntime` / `resolveDirectDmAuthorizationOutcome` 改为懒加载，避免模块初始化时触发宿主的 `ensureContextWindowCacheLoaded` 副作用，进而导致 `loadOpenClawPlugins` 重入。

### 变更

- **tool-call 外发路径：** `sendWeixinOutbound` 现在对发送文本应用 `StreamingMarkdownFilter`，与 `process-message` 中的 model-output 路径保持一致。

## [2.1.4] - 2026-04-03

### 变更

- **扫码登录：** 移除 `get_bot_qrcode` 的客户端超时，请求不再因固定时限被 abort（仍受服务端与网络栈限制）。

## [2.1.3] - 2026-04-02

### 新增

- **`StreamingMarkdownFilter`**（`src/messaging/markdown-filter.ts`）：外发文本由原先 `markdownToPlainText` 整段剥离 Markdown，改为流式逐字符过滤；**对 Markdown 从完全不支持变为部分支持**。

### 变更

- **外发文本：** `process-message` 在每次 `deliver` 时用 `StreamingMarkdownFilter`（`feed` / `flush`）处理回复，替代 `markdownToPlainText`。

### 移除

- 从 `src/messaging/send.ts` 删除 **`markdownToPlainText`**（相关用例从 `send.test.ts` 迁至 `markdown-filter.test.ts`）。

## [2.1.2] - 2026-04-02

### 变更

- **登录后配置刷新：** 每次微信登录成功后，在 `openclaw.json` 中更新 `channels.openclaw-weixin.channelConfigUpdatedAt`（ISO 8601），让网关从磁盘重新加载配置；不再写入空的 `accounts: {}` 占位。
- **扫码登录：** `get_bot_qrcode` 客户端超时由 5s 调整为 10s。
- **文档：** 卸载说明改为使用 `openclaw plugins uninstall @tencent-weixin/openclaw-weixin`，与插件 CLI 一致。
- **日志：** `debug-check` 日志不再输出 `stateDir` / `OPENCLAW_STATE_DIR`。

### 移除

- **`openclaw-weixin` 子命令**（删除 `src/weixin-cli.ts` 及 `index.ts` 中的注册）。请使用宿主自带的 `openclaw plugins uninstall …` 卸载流程。

### 修复

- 解决在 **OpenClaw 2026.3.31 及更新版本**上安装插件时出现的 **dangerous code pattern** 提示（宿主插件安装 / 静态检查）。
