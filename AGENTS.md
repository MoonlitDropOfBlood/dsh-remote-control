# AGENTS.md — dsh-remote-control 仓库总览

用 HarmonyOS 手机远程控制 DeepSeek Harness (DSH)：会话遥控、审批/提问应答、任务通知。
四个子部分各有独立 AGENTS.md，改哪部分先读哪部分的。

## 架构（一图）

```
┌─ plugin/ (DSH 插件, PC) ─┐  WSS   ┌─ relay/ (中继) ──┐  WSS   ┌─ app/ (HarmonyOS) ─┐
│ 会话/审批桥接 + E2E 加密 │───────▶│  只转发密文     │◀───────│ 遥控器 UI          │
└──────────┬──────────────┘  出站   └─────────────────┘  出站   └────────────────────┘
           │                              ▲                          ┌─ app-android/ (Android) ┐
           └── (可选) Push Kit ──────────────────────────────────────▶│ 遥控器 UI（同一份契约）│
```

- 两端都是 WS **客户端**（出站连接中继）→ 中继放局域网 PC（零公网部署）或 VPS 均可。
- 全部业务数据 AES-256-GCM 端到端加密，中继只见密文（哑管道）。
- **fail-open 原则**：手机永远不是任务的单点阻塞——审批超时/断线一律放行桌面答案器。
- 手机端有两套实现（HarmonyOS ArkTS + Android Kotlin），**共用同一份线协议契约**。

## 目录与职责

| 目录 | 语言 | 职责 | 验收命令 |
|---|---|---|---|
| [plugin/](plugin/AGENTS.md) | Node.js | DSH 插件：sessionController 桥接、事件桥接、审批瀑布、QR 配对、Push | `node --check` × N；plugin_manager install |
| [relay/](relay/AGENTS.md) | Node.js | 中继服务器：hello 校验、转发、离线缓存、限速、心跳 | `npm test`（16 用例） |
| [app/](app/AGENTS.md) | ArkTS | HarmonyOS 手机 App（DevEco 工程） | `devecocli build` + linter-cli 0 ERROR |
| [app-android/](app-android/AGENTS.md) | Kotlin | **Android 手机 App**（Compose；core 纯 JVM 可无设备跑单测） | `./gradlew :core:test` + `./gradlew :app:assembleDebug` |
| [e2e/](e2e/AGENTS.md) | Node.js | 协议参考实现 + mock 两端 + 自动化联调 | `node auto-test.mjs` |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | — | **线协议契约 v1.4.0（唯一事实源，三方共同合同）** | 改协议必须先改它 |

## 快速开始

```bash
cd relay && npm install && node server.js            # 中继（默认 8787；联调常用 8788）
# DSH 插件：plugin_manager install_bundle → plugin/ （link 安装）
# 配对：DSH「设置 → DSH Pocket」分区展示二维码 → 手机 App 扫码（v1.1.x 起；旧的 /remote-pairing 命令已删除）
```

## 发布（npm / 插件市场 / GitHub Release，2026-10-26 起全自动）

- **两个 npm 包**（同属 `@duke-dsh-plugins` 作用域，**版本必须同 bump**）：
  `@duke-dsh-plugins/dsh-remote-control`（插件，含 vendor 中继副本与**市场索引副本**）+
  `@duke-dsh-plugins/dsh-remote-control-relay`（中继，独立部署用）。
  ⚠️ **没有第三个「市场索引包」**：v1.1.4 起市场索引**并入插件包**自托管
  （`plugin/market/index.json`，发布时由 `market/sync-into-plugin.mjs` 拷入，
  该目录 gitignored）。release workflow 也**只 publish 这两个包**。
- **发版 = 打标签**：同时 bump `relay/package.json` 与 `plugin/package.json` 的版本 +
  **`CHANGELOG.md` 补一段 `## [版本]`**（缺失时 release workflow 直接失败）→
  `git tag v<版本> && git push origin main --tags`。`.github/workflows/release.yml` 接管：
  门禁 → npm 发布（已发布自动跳过，重推标签安全）→ changelog 段落成为 Release 正文 →
  `market/generate-index.mjs` 重生成插件市场索引 → 官方校验器验证 → 提交回 main →
  GitHub Release（正文 + 自动 notes + 两个包的 tgz + 索引文件）。
  - ⚠️ **推标签前先推 main**：标签必须指向 **main 上的提交**（否则 workflow 会从
    一条不在 main 上的历史发布，并把「索引提交回 main」推成非快进 → Release 标红，
    **但 npm 已经发出去了**）。2026-10-28 的 v1.1.5 因此红过一次。
- **前置 secret（一次性）**：仓库 Settings → Secrets → Actions 配 `NPM_TOKEN`
  （npmjs.com Access Tokens，Automation 类型）。
- **插件市场索引**：`market/index.json`（format 1）→ 随**插件包**发布 →
  用户在 DSH「设置 → 插件市场」加
  `https://unpkg.com/@duke-dsh-plugins/dsh-remote-control@latest/market/index.json`
  （见 `market/README.md`）。**为什么走 unpkg 而不是 GitHub raw**：实测国内网络下
  `raw.githubusercontent.com` 与 `cdn.jsdelivr.net` 连接被重置，只有 unpkg 通。
  索引只列插件包；中继包不是 bundle，不进索引。
  另有一条社区目录通道：提 PR 到 awesome-dsh-plugin（`market/awesome-dsh-plugin-entry.yml`），
  合并后随上游每日 CI 进官方 `dsh-plugin-catalog` 包。
- **npm 令牌要按包授权**：granular token 必须同时含**这两个**包，否则发布会被要求
  浏览器认证（ENEAUTH/401）。
- CI（`.github/workflows/ci.yml`）：relay 测试+smoke；plugin 全部 verify 门禁
  （verify-settings 的 peers 从 npm 临时装）；市场索引格式校验。

## 全局约定

1. **协议以 docs/PROTOCOL.md 为准**（**v1.3.1**：v1.0.9 会话消息里的图片（§5.10「缩略图内联 +
   大图按需拉取」）→ v1.1.0 present 投递的文件也上手机（§5.10.1）→ v1.1.2 交付物图片进历史
   （§5.10.2）+ 排队事件 session.queue（§5.1/§5.2）→ **v1.1.3 抗重放的会话纪元**
   （§3.4.1 hello 证明 v2 + AAD 绑定 sid + 纪元单调性；§3.4.2 中继原生 TLS）
   → **v1.1.4 手机端体验对齐 PC**：`session.model` 改读宿主 `modelSelection` 持久投影
   （与 PC composer 同源）+ 移除 `system.message` 桥接 + `session.create` 工作区归组
   → **v1.1.6 直播保序 + 默认目录**：正文/思考增量共用保序队列、`turn.end` 永远最后、
   工具/图片事件不越过未冲刷文本（§5.2 末注）；`session.create` 空 `cwd` 默认
   `~/.dsh/remote`（解析 + 建目录 + 按 v1.1.4 ③ 归组）
   → **v1.1.7 权限切换 + 收发闭环**：会话权限查询/选择/变更事件；App 按 WS 到达序串行
   解密+分发、按 seq 串行加密+发送，旧连接代次回调失效
   → **v1.2.0 输入框附件**（§5.11）：`attachment.upload.begin/chunk/commit/abort` 分块上传
   （256KiB/块，密文帧 ≈460KB < 1MiB）+ `session.prompt.uploads[]` + `capabilities.attachments`
   + `ChatMessage.files[]`；附件经宿主 `fileUploads` receipt 落成 prompt 内容块，中继/加密不变。
   → **v1.3.0 排队权威对账 + 双端提问同步 + Todo + Goal**：`session.queue` 以 Host
   `inbox` 投影和 `itemId` 为准；`pending.interactions` 恢复提问/审批快照，timed
   `continued` 可补答；`session.todos` 只读展示；`session.goal` / `session.goalAction`
   通过 Host 人类面 CAS 操作目标。新客户端在 `hello.features` 声明
   `session-state-v1`。
   → **v1.3.1 唤醒消息 + 轮次推送**（§5.3 / §5.14）：`ChatMessage` 新增可选 `trigger`
   （goal/agent/team/subagent/webhook/schedule/job/plugin；正文为空、渲染成触发卡，
   桌面同口径「继续执行目标」）；`session.goalChanged` 增加 `operation:"round"`
   （Host 不推轮次推进，插件读到 goal 轮次消息后补发）；Todo `todos:null` 渲染口径
   统一为「没数据不显示」。改任何一端的 wire 行为必须先改契约，三方同步。
   → **v1.4.0 Web 隧道**（§4 / §5.15）：手机把 DSH Web 壳原样渲染——隧道帧全部 `volatile`
   （中继离线不缓存）+ `welcome.caps:["volatile"]` 能力声明；插件用**自签 bearer + owner Peer**
   鉴权（鉴权注册表 provider：DSH 0.4 `connection:authentication` / ≤0.3 `connection.authentication`），
   把手机 WebView 的请求原样送到本机 DSH Web 监听器。
   **DSH 新功能只要进了 Web 壳即上手机**，插件与 App 不再逐功能同步。Web 会话期间插件**不拦截**
   审批/提问瀑布（页面就是 DSH 自己的卡）。中继无 `volatile` 能力 → `web-unavailable`，手机回落原生 UI
   （原生 UI 始终保留为兜底）。手机端 UI（WebView 容器 + 回环代理）见下方 Phase 2 专节。
2. **KAT 是硬验收**：契约 §7 测试向量（key/iv/ct/tag/hmac）在 plugin 与 app 各有一份自测，
   连接建立前执行，失败禁连。加密链路每一环（HKDF/AES/HMAC）都必须进 KAT。
3. **git 提交**：`git -c user.name="dsh-remote-control" -c user.email="dev@localhost" commit`，
   提交信息英文祈使句，说清行为变化。
4. **零公网部署是默认模式**：relay 跑在 PC 上，手机连 `ws://<PC-IP>:<port>`。
   设置页「DSH Pocket」分区对 loopback 地址（127.0.0.1）会打警告。
5. 真机问题一律 `devecocli log --device <serial> --crash` 抓堆栈再修，不许猜。
6. **进程安全**：临时服务分别用受管 background job 启动并按 job_id 停止，命令内不得再用 `&`
   脱离作业；禁止按进程名或端口批量强杀（曾因此误杀 DSH 后端）。详见 e2e/AGENTS.md。

## v1.4.0 Phase 2：手机端网页遥控（2026-12-25 落地，2026-12-28 随 v1.4.0 发版）

Phase 1（插件侧 `plugin/lib/web-tunnel.mjs` + 中继 `volatile`/`caps`）之上，Phase 2 把手机端落地：
**HarmonyOS `app/`（ArkWeb + `webtunnel.ets` + `loopbackproxy.ets` + `webremote.ets`）**、
**Android `app-android/`（core `WebTunnel.kt` / `LoopbackProxy.kt` + Compose `WebRemoteScreen.kt`）**、
**e2e 参考实现（`tunnel-client.mjs` / `loopback-proxy.mjs` / `tunnel-host-harness.mjs` / `proxy-test.mjs`）**。
三端与参考实现用**纯函数差分对拍**（gate / 响应头改写 / chunked 状态机），契约补订见 `docs/PROTOCOL.md` §5.15。

### 口径（改代码前先读，各部分 AGENTS.md 有细节）

- **http 流绝不发 `tunnel.eof`**（§5.15.2 补订，阻塞级）：只有 `ws` 升级流保留半关闭；浏览器关闭/中止 http
  一律 `tunnel.abort{reason:"client-abort"}`。曾因「请求体收完就发 eof」让宿主半关闭上游 → Node HTTP 上游
  0 字节 → 主文档 502（鸿蒙真机首现，已两端修）。
- **http 无进展兜底 `client-idle` 双向**（§5.15.4/§5.15.6 补订）：`httpIdleMs` 取自会话 `limits`；既无入站帧
  也无本流出站进展才 abort；`ws` 不设。
- **门禁状态码统一**：`CONNECT`（大小写不敏感）/ Host 不符 / 无前缀 / `//` 开头 → 404；畸形头 / 非 chunked 的
  `Transfer-Encoding` / 超长头 → 400；全部计 `gateRejected` + `gateRejectedPaths`（只到 `?` 之前），不转发、不计 `requests`。
- **401 / `unknown-stream` 恢复**：拆全部活流（`client-reset`）→ 重开一次 `web.session` → 重放触发请求；
  请求体未收完时先读完并捕获原始字节（≤256KiB）再重放；重认证期间排队不销毁。
- **1xx interim** 原样透传（剥 `Set-Cookie`、改写同 origin 绝对 `Location`，不补 `Connection: close`）。
- `CLIENT_FEATURES` 加 `web-tunnel-v1`；`limits` 8 个字段全部来自回包（不写死）；bearer 只在内存、绝不进日志。

### 设备验收（2026-12-25，Lead 手工端到端）

- **Android 模拟器 `dshrc_smoke`**（Android 16 / WebView 133）：DSH Web 壳完整渲染；21 请求 / ≈3.4MB /
  `gateRejected=0`；WS 直穿；输入并发送 prompt → 宿主 `accepted:true`（模型步因临时宿主无 key 报 AUTH）；
  退后台拆流、回前台新会话重载；返回键不再退回失效旧 URL。
- **HarmonyOS 模拟器「Mate 70 Pro」**（API 20）：页面渲染正常；`page-end requests=21 responses=16
  wsUpgrades=1 gateRejected=0 replays=0 client-stall/idle/seq-gap/unknown-stream=0 bufferOverflows=0
  gateRejectedPaths=[]`；返回键退回原生列表并拆流（`activeStreams=0`）；退后台 `state=stopped`，
  回前台重新 `web.session` 并重载页面。
- **未覆盖（2026-12-25 当时）**：鸿蒙上发 prompt（全新临时宿主没有工作区，DSH 壳 composer 禁用）；真机（两台都是模拟器）
  ——2026-12-28 已在鸿蒙真机（Mate 70）补验并修掉三项问题，见下方踩坑。

### 踩坑（已修，细节见对应 AGENTS.md）

- **Android WebView 布局视口高度 0 → 白屏**：WebView 直接作为 Compose `AndroidView` 子节点时，Blink 主框架
  布局视口高度塌成 0（`100vh` / `100%` / 高度媒体查询全 0，而 `innerHeight` / `position:fixed` / iframe 正常）。
  修法：`AndroidView` 的 factory 里先包一层 `FrameLayout(MATCH_PARENT)` 再放 WebView（`app-android/AGENTS.md`）。
- **返回键退回失效的旧会话 URL**：回前台重开会话后 WebView 前进/后退栈里留着旧端口/前缀的 URL；
  新会话首帧落地后 `clearHistory()`（同一会话内的页面跳转不清栈）。
- **抗重放纪元让「重新配对」互判回退**（v1.1.3 既有行为，非 Phase 2 回归）：编辑已有远程档案的 channel
  会保留「已接受的对端纪元」→ 新宿主（纪元 1）被判回退，App 报「连接错误」；手机档案清空/新建后
  纪元归 1，而宿主仍记着更高的已接受纪元 → 宿主拒绝并**重连循环**（App 只见主机反复上下线）。
  逃生口是宿主「轮换密钥」（换 channel+secret 同时重置锚点，见 `plugin/lib/pairing.mjs`）；
  本仓 e2e 一律用**全新临时宿主 + 新建远程档案**。

- **ArkWeb `darkMode` 默认 Off → 网页永远浅色**（2026-12-28 真机）：DSH 壳「外观 → 跟随系统」靠
  `matchMedia('(prefers-color-scheme: dark)')`（深色主题挂在 `body[data-ds-dark-theme]`），而 ArkWeb 的
  `Web.darkMode` 默认 `Off`、页面的 `prefers-color-scheme` 恒为 light。必须显式
  `.darkMode(WebDarkMode.Auto)`；**不开** `forceDarkAccess`（壳自带深色主题，强制反色只会弄坏配色）。
  根容器底色用 `web_shell_bg`（浅 `#FFFFFF` / 深 `#151517`，= 壳 body 底色）避免状态栏色带。
- **原生顶栏 + 壳自带头部 = 双标题栏**（2026-12-28 真机）：「网页遥控」页**不画**原生标题栏；
  返回走系统返回键（先 WebView 后退、栈底退页面），加载失败 / 链路断开由覆盖层给按钮。
- **回前台必然整页重载 → 每次全量 5.6MB**（2026-12-28 真机实测）：契约要求端口 + 前缀每次随机
  （§5.15.6），WebView 缓存键是完整 URL → 永远不命中。首屏 5.62MB gzip（4 个 plugins 合并包
  5.49MB + 主 JS/CSS 135KB，原始 20.5MB），宿主上行 ~225KB/s → 一次加载 25.35s / 25 请求。
  修法：回环代理对 `immutable` / 长 `max-age` 的 200 响应做有界缓存（键含配对 channel +
  剥前缀后的目标 + `Accept-Encoding`），**不改契约**（端口 / 前缀仍每次随机）。内存缓存跨页面
  会话持有，**再落盘到 `<filesDir>/web-asset-cache/`**（原子写 + 校验和 + 懒加载，见 §5.15.6
  「不可变静态资源缓存」与 `app/AGENTS.md`）——只有内存缓存时进程一重启首次又要全量。
  真机实测（Mate 70）：冷启动 25.3s / 5.79MB → 进程内再次进入 1.5–1.9s / 164–169KB →
  **重启进程后首次 1.64s / 164KB**（`cacheHits=10`）。
  Android（模拟器，宿主同机回环）：冷启动 3.36MB / 2.78s → **重启进程后首次 157KB / 2.16s** → 进程内再进 157KB / 2.02s
  （`cacheHits` 9/次；实现与磁盘格式同鸿蒙逐字节一致，见 `app-android/AGENTS.md` 2026-12-28）。
- **ArkWeb `navigator.onLine` 自报离线 → DSH 壳「连接异常，刷新重试」**（2026-12-28 真机）：壳的
  连接指示器（`dsh-client-ui-settings-general`）只在 `navigator.onLine === false` 时显示
  `disconnected`（`dsh-client-connection` 的 `watchBrowserNetwork`），点击才 `reconnect()`；
  **实测 App 里 `navigator.onLine` 恒为 `false`**（Wi-Fi 正常、隧道就绪；App 只有 `INTERNET` 权限、
  无 `GET_NETWORK_INFO`）。修法：页面加载后用固定常量脚本读页面网络状态（在线布尔 + online/offline
  事件计数），隧道就绪时派发 `online` 事件纠正（首次无条件一次 / 每出现新的 `offline` 事件 / 自报离线
  按启动窗口与安全网；不是 JS 桥，见 §5.15.6）。
  ⚠️ **`runJavaScript` 的结果按 JSON 文本回传**：字符串值带外层双引号（返回 `"false"` 而不是 `false`），
  比较前必须剥引号——否则会把 `"false"` 误判成「不是 false」，日志一直误报在线、纠正永远不触发（实测踩过）。
  Android 侧同口径（`evaluateJavascript` 回调同样是 JSON 文本，用 `JSONTokener` 解码）；实测 Android WebView 的
  `navigator.onLine` 为 `true`、侧边栏无连接指示器，这条在 Android 上是兜底。

### 门禁

`plugin/scripts/verify-*.mjs`（含 `verify-web-tunnel.mjs`）、`relay npm test`（36）、`e2e/web-tunnel-test.mjs`、
`e2e/proxy-test.mjs`（129）、`E2E_LOOPBACK_ONLY=1 e2e/auto-test.mjs`、`e2e/live-tunnel-smoke.mjs`、
`app/web-tunnel-contract-test.mjs`（689 checks）+ `app/web-tunnel-mutation-test.mjs`（11 变异）、
`app-android` `./gradlew :core:test`（227 例）+ `python tools/scan-kotlin-comments.py .` + `:app:assembleDebug`、
鸿蒙 `devecocli build` + `linter-cli`（0 ERROR）+ V2 禁用词扫描 0 命中。

## 已固化的大坑（详见各部分 AGENTS.md 与全局记忆）

- HarmonyOS 真机：`createMac` 只认摘要名；`updateSync` 可返回 null；WS 回调成功时 err=undefined。
- DSH 插件：link 安装改代码后 set_plugin toggle 不重载模块（需 remove+install）；
  命令注册必须 `ctx.inject(["commands"], …)`；peerDependencies/engines 用单一区间 `>=下限 <0.5`（typert peer `>=0.1.0-rc.7 <0.5`；`<0.4` 会连 0.4.0-alpha/rc 一起拒）。
- 中继：`sid` 字段必须三处透传（转发/缓存/补发），否则去重退化误杀新连接首帧。
