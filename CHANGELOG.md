# Changelog

本仓库的版本说明。发版时（推 `v*` 标签）release workflow 会抽取对应版本段落作为
GitHub Release 的正文——**bump 版本时必须同步补一段 `## [版本]`**，否则发布失败。

## [1.4.0] - 2026-12-28

新增**网页遥控（Web 隧道）**：手机把 DSH Web 壳原样渲染出来——DSH 的新功能只要进了 Web 壳就自动上手机，
插件与 App 不再逐功能同步。原生遥控 UI 完整保留，作为兜底。线协议契约升到 v1.4.0
（§4 传输层 `volatile` 帧与中继能力声明、§5.15 Web 隧道）；既有遥控链路、加密格式与 KAT 不变。

### 新增：网页遥控（契约 §4 / §5.15）

- **手机端入口「网页遥控」**（HarmonyOS 与 Android 都有）：WebView 加载手机本机的回环代理，代理把每个请求
  经隧道原样送到 PC 上 DSH 的 Web 监听器（HTTP 流式、响应头逐字回传、WebSocket 原始字节直穿）。
- **传输**：隧道帧全部带 `volatile`（对端不在线时中继直接丢弃、不进离线缓存），中继在 `welcome.caps`
  里声明 `"volatile"`。中继不支持时手机收到 `web-unavailable`，自动回落原生 UI（既有遥控功能不受影响）。
- **鉴权**：插件用自签 bearer + owner Peer 打开一次 `web.session`（走宿主鉴权注册表 provider，
  DSH 0.4 的 `connection:authentication` 与 ≤0.3 的 `connection.authentication` 都认）；bearer 只在内存、绝不进日志。
- **不抢桌面**：Web 会话期间插件不拦截审批/提问瀑布——页面就是 DSH 自己的卡。
- **中继**（`@duke-dsh-plugins/dsh-remote-control-relay`）：新增 `volatile` 帧与 `welcome.caps` 能力声明，
  其余行为不变。**自建中继需升级到 1.4.0** 才能用网页遥控。

### 体验修复（2026-12-28 真机 / 模拟器实测）

- **不可变静态资源缓存**（内存 + 落盘 `<filesDir>/web-asset-cache/`）：回环代理对 `immutable` / 长 `max-age`
  的 200 响应做有界缓存（键 = 配对 channel + 剥前缀后的目标 + `Accept-Encoding`），命中时不开隧道流。
  契约不变（端口与前缀仍每次随机、仍仅前台可用）。实测：HarmonyOS 真机冷启动 25.3s / 5.79MB →
  **重启进程后首次 1.64s / 164KB**；Android 模拟器 3.36MB → **157KB**。
- **网络状态以隧道为准**：ArkWeb 里 `navigator.onLine` 恒为 `false`，DSH 壳会停在「连接异常，刷新重试」。
  现在页面加载后用固定常量脚本读网络状态，隧道就绪时派发 `online` 事件纠正（鸿蒙真机验证；
  Android WebView 本来就报在线，这条是兜底）。
- **外观**：网页深浅色跟随系统；根容器与 WebView 底色对齐壳 body（浅 `#FFFFFF` / 深 `#151517`），
  状态栏不再有色带；去掉原生顶栏（壳自带头部，避免双标题栏），返回走系统返回键。

### 契约补订（docs/PROTOCOL.md §5.15）

- http 流**不发** `tunnel.eof`（只有 ws 升级流保留半关闭）；浏览器关闭/中止 http 一律 `tunnel.abort`。
- 无进展兜底 `client-idle` 双向（`httpIdleMs` 取自会话 `limits`，ws 不设）。
- 门禁状态码统一：`CONNECT` / Host 不符 / 无前缀 / `//` 开头 → 404；畸形头 / 非 chunked 的
  `Transfer-Encoding` / 超长头 → 400。
- `401` / `unknown-stream` 恢复：拆全部活流 → 重开一次 `web.session` → 重放触发请求
  （请求体未收完时先捕获原始字节 ≤256KiB）。
- `1xx` interim 原样透传。

### 门禁

- 中继 `npm test`（36 例）+ smoke；插件语法检查 + KAT + 全部 `verify-*`（含 `verify-web-tunnel`、
  `verify-host-api`、vendor 中继同步）。
- e2e：`web-tunnel-test.mjs`（90）、`proxy-test.mjs`（129）、回环 `auto-test.mjs`、真实宿主冒烟
  `live-tunnel-smoke.mjs`（20）。
- HarmonyOS：`web-tunnel-contract-test.mjs`（689 checks）+ `web-tunnel-mutation-test.mjs`（11 变异全杀）+
  `devecocli build` + linter 0 ERROR + V2 禁用词 0 命中。
- Android：`:core:test` 227 例 0 失败 0 跳过 + `:app:assembleDebug` + Kotlin 注释扫描 0。

### 已知边界

- 中继不支持 `volatile`（< 1.4.0）时网页遥控不可用，回落原生 UI。
- 鸿蒙真机上未测「在网页里发 prompt」；`401` 重放与 `unknown-stream` 恢复只由 e2e / 单测覆盖，未在设备上触发。
- Android 只在模拟器（API 36）验证；真机与 API 29–32 的深浅色分支未测。

## [1.3.11] - 2026-12-27

插件支持 DSH 0.4，**协议零变化**；中继只随版本号同 bump、无代码改动。

### 插件：DSH 0.4 适配

- **版本门改单一区间 `>=0.1.5-rc.3 <0.5`**（typert peer `>=0.1.0-rc.7 <0.5`）：
  `dsh.engines.dsh` 与 `@deepseek-ai/dsh` peer 同步放宽。`<0.4` 会被门禁当作 `<0.4.0-0`，
  连 0.4.0-alpha/rc 一起拒；改成 `<0.5` 后 0.4.0（含 alpha/rc）与 0.1.5-rc.3 ～ 0.3.x 都能通过。
- **client 取 remote 服务改冒号优先、点号回退**：DSH 0.4 把命名空间服务注册为
  `remote:<ns>`（键名 `remote:remoteControl`），0.3 仍是点号 `remote.<ns>`（`remote.remoteControl`）。
  先 `ctx.get("remote:remoteControl")`，取不到再回退 `ctx.get("remote.remoteControl")`，两代宿主都能挂上设置页。
- 中继（relay）：**无代码改动**，只随版本号同 bump 到 1.3.11。

## [1.3.10] - 2026-12-24

文档与排障说明，**协议零变化、运行代码零改动**（插件与中继只随版本号同 bump）。

### 背景：remoteControl 服务不可用（2026-12-23 定位）

- 症状：网关调 `remoteControl/getPairing` 报 `active Service "remoteControl" is unavailable`；
  `pluginManager/listPlugins` 里该行 `fiberPhase: failed`、
  `diagnostic: cannot get property "root" without inject`。
- 根因：安装目录（或 link 安装的仓库目录）自带一份 **DSH 0.2.1-rc.3 的私有旧副本**
  （`node_modules/@deepseek-ai`：cordis 4.0.5 / dsh-typert-protocol 0.2.1-rc.3），遮蔽宿主包。
  旧协议包读**字符串** `ctx.root`，DSH 0.3.x（cordis 4.2.1）只剩 `ctx[Context.root]` 符号
  → fiber 在构造期失败，服务从未注册。**不是版本门禁**
  （1.3.9 的 `>=0.1.5-rc.3 <0.4` 与 0.3.0-rc.4 兼容）。
- 修法：`remove_bundle` + `install_bundle` 重装成干净目录；仓库 `plugin/node_modules` 的
  `@deepseek-ai` / `zod` 重新联接到当前 DSH 部署目录。配对数据在 `~/.dsh/remote-control/`，
  不受重装影响。

### 文档

- `plugin/AGENTS.md`「本地依赖联接」：Windows 必须用**目录联接（junction）**——Git Bash 的
  `ln -s` 默认是复制，会留下会过期的真实副本（这次故障的来源）；补了核验方法
  （`fs.realpathSync`）与「DSH 升级后重新联接」的提醒。

## [1.3.9] - 2026-12-17

给 v1.3.8 的版本范围补上**上限 `<0.4`**：`>=0.1.5-rc.3 <0.4`
（typert-protocol `>=0.1.0-rc.7 <0.4`）。1.3.8 只有下限、不设上限，DSH 升到 0.4 后插件会被
加载进没验证过的宿主；加上上限后，0.4.0 **及其 alpha/rc 预发布**一律被兼容性门禁拒绝
（门禁用 `semver.satisfies(runtime, range, { includePrerelease: true })`，node-semver 把
`<0.4` 当作 `<0.4.0-0`）。0.1.5-rc.3 ～ 0.3.x 照常通过。

其余与 1.3.8 相同（DSH 0.3.0-rc.3 适配、模型目录走 `modelController.catalog()`、
子代理取消走 `interruptByUser`），**协议零变化**。

## [1.3.8] - 2026-12-17

适配 **DSH 0.3.0-rc.3**：桌面端 2026-12-16 自动升级后，插件被版本门禁**整包拒绝**、完全不加载。
**协议零变化**（wire 形状不动）；中继无改动，只随插件同 bump 版本。

### 修复

- **版本门禁**：`dsh.engines.dsh` 与两个 peer 范围从多段 `||`
  （`^0.1.5-rc.3 || ^0.2.0-rc.1 || ^0.2.1-rc.0`）改为**单一 `>=` 下限**
  （`>=0.1.5-rc.3` / typert-protocol `>=0.1.0-rc.7`）。多段范围每升一个 DSH minor 都要补一段，
  漏补即整包静默禁用；`>=` 不再需要跟着 DSH 升级维护。代价：不设上限，
  未来 DSH 的破坏性变更不再被这道门禁拦住（由 `verify-host-api` 门禁盯着宿主形状）。
- **模型目录**：0.3.0 移除了 `sessionController.modelCatalog()`（改由 `modelController` 服务提供）
  → `#loadModelCatalog` 改读 `ctx.modelController.catalog()`；旧宿主仍走旧方法，
  两条路都没有 / 都失败 → 空目录（手机端隐藏模型选择区，不报错）。
- **子代理取消**：0.3.0 移除了 `subagents.interruptByParent` → `session.subagentCancel`
  改走 `interruptByUser(childSessionId)`；旧宿主分支保留 `interruptByParent`，并修正其参数顺序
  （**子会话在前**——v1.0.5 起传反了，旧宿主上实际是「目标不存在 → 空操作」）。

### 验证

- `node scripts/verify-steps.mjs` **250 项**（+12：模型目录新旧两路 / 降级、子代理取消新旧两路 / 降级）。
- `node scripts/verify-host-api.mjs` **43 项**（对**真 0.3.0-rc.3 源码**核对：新增
  `modelController.catalog` / `subagents.interruptByUser` / `selectModel` 断言；
  inbox 折叠断言兼容新写法）。
- 其余门禁全绿：verify-crypto 45 / verify-pairing 47 / verify-qr 33 / verify-images 170 /
  verify-session-state 57 / verify-attachments 129 / verify-relay-supervisor 165 / verify-settings 177。
- 真宿主实跑：重载后插件行 `fiberPhase: active`；`remoteControl/getPairing`、
  `remoteControl/getAndroidDownload` 经网关 RPC 实调 ok，中继连接正常。

## [1.3.7] - 2026-11-26

设置页新增 **Android 版安装包**下载卡：二维码 + 版本钉扎的 APK 直链 + 下载/复制/Release 页
入口。手机扫码即可下载安装（此前只能自己去 GitHub Release 翻资产）。**协议零变化**
（纯插件侧 UI + 一个新 Remote 方法）。

### 实现

- `plugin/lib/downloads.mjs`：由 `plugin/package.json` 版本推导
  `https://github.com/MoonlitDropOfBlood/dsh-remote-control/releases/download/v<ver>/dsh-pocket-android-<ver>.apk`，
  并用内嵌 QR 编码器生成二维码。**不用 `releases/latest`**（资产名含版本，下一版必 404）；
  钉扎保证手机装到的是与当前插件配套的那一版。版本未知（dev 构建）回退 Release 页并附说明。
- 新增 Remote 方法 `getAndroidDownload()`：**故意独立于 `getPairing()`**——后者在未配置中继
  地址时回 error，而安装包下载与中继配置/配对隐藏无关，首次安装也要能下载。
  `typert.host.js` / `client.js` descriptor 同步；旧宿主没有该方法时设置页静默隐藏整卡。
- 设置页卡片：APK 二维码、版本/文件名、可点下载地址、「下载 APK / 复制地址 / 所有版本」；
  复制走 clipboard API，失败回退 `textarea` + `execCommand`。

### 验证

- `node scripts/verify-settings.mjs` **177 项**（+26）：未配置中继也能取、版本钉扎直链形状、
  **二维码 SVG 解析回矩阵 + jsqr 独立解码回下载地址**、未知版本回退 Release 页、
  配对隐藏不影响下载、客户端卡片结构与旧宿主降级守卫。
- 其余插件门禁全绿（verify-steps 238 / verify-images 170 / verify-crypto 45 /
  verify-relay-supervisor 165 / verify-attachments 129 / verify-host-api 35），
  真实 `validateTypertManifest` + 临时 `DSH_HOME` 真跑 `[Service.init]` 均通过。
- Release 附件同步产出 `dsh-pocket-android-1.3.7.apk`（与设置页直链一致）。

## [1.3.6] - 2026-11-26

修 **v1.3.5 发布出来的 App 版本号是错的**（用户发现 GitHub 上的 APK 显示旧版本）。
纯构建/发布工程改进，**业务功能与协议零变化**（插件/中继只有版本号同 bump）。

### 根因

两端 App 的版本号都是**手写常量**：

- `app-android/app/build.gradle.kts`：`versionCode = 3` / `versionName = "1.3.4"`
- `app/AppScope/app.json5`：`versionCode: 1003004` / `versionName: "1.3.4"`

仓库发到 v1.3.5 时，两处都没跟着改 → **v1.3.5 Release 里的 APK 内部 versionName 是
`1.3.4` / versionCode `3`**，而文件名却写着 `dsh-pocket-android-1.3.5.apk`；
鸿蒙真机上装到的 bundle 也报 1.3.4（`bm dump` 实测 versionCode 1003004）。

为什么发版没拦住：release workflow 的「版本一致性」门禁**只校验 relay/plugin 两个
npm 包**与标签一致，**不查 App** → 漏 bump 不会让发版失败，事后也没人发现。

### 修法：单一事实源 + 漂移即失败

- **事实源 = `plugin/package.json` 的 version**（发版流水线已强制它与标签一致）。
- **Android**：`build.gradle.kts` 在**配置期直接读**事实源推导
  `versionCode = major*1000000 + minor*1000 + patch` / `versionName` → **永不漂移**。
- **HarmonyOS**：`app.json5` 是静态 JSON5（DevEco 直接读，构建期无法注入）→
  由 `tools/sync-app-versions.mjs` 写入，`--check` 模式断言一致。
- **门禁**：`tools/sync-app-versions.mjs --check` 同时挂进
  **CI**（新增 `app-versions` job）与 **release workflow**（版本一致性之后立刻执行，
  还会校验 Android 是构建期推导而非写死）→ **漏 bump 直接让流水线红**。

### 验证

- Android：`./gradlew :app:assembleDebug` 成功，`aapt2 dump badging` 实测
  `versionName='1.3.6' versionCode='1003006'`（v1.3.5 的坏包是 `1.3.4` / `3`）。
- HarmonyOS：`devecocli build` 成功，产物 `module.json` 内 `1003006` / `1.3.6`；
  真机 `bm dump` 复核 versionCode。
- `node tools/sync-app-versions.mjs --check` 通过。

## [1.3.5] - 2026-11-26

手机端**消息列表支持复制**（用户反馈：「消息列表中的内容不支持复制，十分不方便」）。
纯 App 侧 UI 能力，**协议 / wire / 中继零变化**，插件无行为变更（两个 npm 包只是版本同 bump）。

### 鸿蒙（app/）

- **原生文本 → 系统选区菜单**：用户气泡、工具步骤的「参数」「输出 / 错误」三处 `Text`
  加 `.copyOption(CopyOptions.LocalDevice)` → 长按出系统选区菜单（复制 / 全选），
  可跨应用粘贴。
  - ⚠️ `Text` 的 `copyOption` **默认是 `None`**（与 `TextInput`/`TextArea` 的默认
    `LocalDevice` 不同）——不显式加就没有复制能力，这是「长按没反应」的根因。
- **markdown 正文 / 思考块 → 用组件自带的选区复制**：`setTextSelectionEnable(true)` 开启
  跨 Text 文本选择（库自带「复制 / 全选 / 取消」操作栏），复制回调
  `setTextSelectionCopyListener` 落系统剪贴板；代码块 / 表格另有各自的复制按钮回调。
  - ⚠️ **不自绘长按菜单**：库 3.4.7 的 `setLongPressMenuEnable` + `setLongPressMenuListener`
    模式（菜单 UI 需业务自绘、坐标需窗口→页面换算）**已被放弃**——组件自带能力就够，
    少一套坐标换算与浮层级维护成本。
  - ⚠️ `setCopyOption` 自 3.3.1 起不再维护（调用无效），复制一律走上面三个回调。

### Android（app-android/）

- **文本选区复制**：用户气泡、助手正文、思考块展开态、工具步骤参数/结果/错误各包一层
  `SelectionContainer` → 长按出系统选区 + 复制条（只包文本本身，不包整个气泡容器）。
- **整条消息一键复制**：时间戳行加复制小按钮 → 复制正文原文（助手 = markdown 原文）
  +「已复制」Toast。
  - 不用长按手势做整条复制：`SelectionContainer` 已消费长按做选区，再叠长按会抢手势。

### 验证

- 鸿蒙：`devecocli build` SUCCESSFUL、linter 0 ERROR、V1 装饰器 0 命中、5 个契约回归全过；
  真机（HUAWEI Mate 70）已验：长按正文/思考块出选区复制条，长按用户气泡/工具输出出系统选区菜单。
- Android：`:core:test` 124 例 0 失败、`:app:assembleDebug` 成功、嵌套注释扫描 0 issues。
- 回归：`node session-detail-contract-test.mjs` 新增复制接线断言（含**禁止再引入自绘长按菜单**）。

## [1.3.4] - 2026-11-17

legacy 提问体验重做：**两端同步弹卡 + 双端竞速**（契约升 **v1.3.2**，§5.12.7）。
修两个真机反馈：①「冷启动/久后打开手机，对话卡在提问、看不到弹窗」；②「手机作答后 PC 的提问卡不关」。
插件 + 两端 App 同步；中继无行为变更。

### 根因

宿主 `tool-ask-user` 默认 **legacy** 模式的提问**不进** Host `userQuestions` 投影（投影只追踪 timed）。
旧实现「手机独占窗口 120s → fail-open 交桌面」有三个问题：PC 白等 120s；手机在窗口外/提问时离线就
再也看不到、答不了该问题（冷启动卡提问的根因）；手机先答时 PC 已弹出的卡不会自动关闭
（Cordis 瀑布上游先定案不取消下游）。

### 插件（Host 侧，鸿蒙/Android 共用）

- **同步弹卡**：legacy 提问去掉手机独占窗口，`#legacySyncQuestion` 同时推手机
  `question.request{state:"continued"}` + 调 `next()` 交桌面答案器，两端同时弹卡；手机离线时
  live 帧进中继缓存、重连后经快照恢复，冷启动仍可答。
- **双端竞速**：`#withLateAnswer` 登记手机可 resolve 的补答通道，与桌面答案竞速，谁先定案谁生效。
- **手机先答 → PC 卡同步关**：把下游 `request.signal` 包一层插件 `AbortController`
  （`AbortSignal.any([原signal, dismiss.signal])`，只改瀑布请求副本、不影响工具 `ask()` 的原 signal）；
  手机先答时 `dismiss.abort()` → 网关 `startRemoteEvent` 监听 signal abort → `cancelRemoteEvent`
  向 PC 客户端发 `cancel` 帧 → PC 卡关闭。
- **PC 先答 → 手机卡关**：发 `question.resolved{source:"desktop"}`，手机删卡。
- fail-open 不破坏（`next()` 恒在竞速里，桌面随时可答，手机非单点）；在线旧客户端（未声明
  `session-state-v1`）走 `#legacyExclusive` 旧语义兜底；timed 路径不变。

### 两端 App（墓碑防复活 + 冷启动补拉）

- **墓碑**（契约 §5.12 不变量 8）：收到 resolved 删卡后，**发出于该次解决之前的在途旧快照**不得把卡
  复活。鸿蒙 `sessionstore.ets` `resolvedAt` + `interaction-plan.planPendingMerge` 规则 5；
  Android `core/Store.kt` `resolvedAt` + `markResolved` + `mergePendingInteractions` 剔除
  `tomb > issuedSeq` 项（resolved 事件 / 手机作答 applied=true 均记墓碑，live 新卡到达与断链清墓碑）。
- **鸿蒙冷启动**：online 对账在无活动会话（落首页）时补拉**全局**待答快照，首页横幅可见待处理。
  Android 本就有全局补拉、UI 已支持 continued 可答，无需改。

### 验证

- 插件门禁全绿：session-state **57**（含手机先答→包装 signal abort / 原 signal 不受影响 / 桌面迟到答案忽略）、
  steps 238 / images 170 / attachments 129 / crypto 45 / host-api 35 / qr 33 / pairing 47 /
  relay-supervisor 165 / settings 151；relay 29/29。
- 鸿蒙 node 契约 + V2 扫描 0 + `devecocli build` 成功；**真机 HUAWEI Mate 70 终验通过**
  （同步弹卡 → 手机作答 → PC 卡自动关）。Android `:core:test`（含 3 新墓碑用例）+ `:app:assembleDebug` 成功。

## [1.3.3] - 2026-11-13

修一个真机反馈的显示 bug：**手机时间线里有些工具步骤没有名字**，退化成兜底「工具」。
纯插件侧取数口径修复，**契约与 wire 形状不变**（中继与两个 App 都不需要重新发版）。

### 根因

宿主 `@deepseek-ai/dsh-compaction-tool-result-pruner`（默认 >8192 字符）在上下文压力/溢出时
把超长工具结果剪枝成 head+tail：先 `compaction/prune`，再 **append 一条新的 `tool/result`**
（`surfaceOp:{op:'replace',startSeq,endSeq}` + `sourceEventSeqs:[原 seq]`）。这条是
**模型面（model-only）的替换副本**：只有结果、**没有配对的 `tool/call`**。
桌面端的对话记录只收 `surfaceOp === "append"` 的事件（"replacement copies stay model-only"），
`mapHistoryMessages` 也一直按这条过滤——只有 `mapHistorySteps` 漏掉 → 替换副本被当作一次新调用，
`name` 恒为空；且它的 seq 在日志尾部，导致步骤**错位**，并与旧页里带名字的同一次调用重复。

### 插件（Host 侧）

- `mapHistorySteps`：非 append 的 `tool/result`（prune 替换副本）**跳过**，不再产出无名步骤。
- `session/event` 直播闸：替换副本**不再桥接** `tool.result`（避免手机中途接入时在尾部冒出无名
  步骤、并把已显示的结果文本换成剪枝版）；`tool.call` / `tool.result` 的 append 路径完全不变。
- 门禁：`verify-steps` **238 项**（+5：替换副本不成步骤 / 不改写原步骤名字与结果 /
  孤儿副本（call 不在页内）也不成步骤 / 直播闸不桥接替换副本）。

### 验证（真实宿主 + 真实数据）

同一真实会话最新页：旧代码 `mapHistorySteps` 得 79 步 / **18 条 name 为空**，
修复后 61 步 / **0 条无名**。全机 251 个会话日志里 888 条非 append `tool/result`
（17 个会话最新页会出无名步骤、单页最多 18 条）全部消除。

## [1.3.2] - 2026-11-12

会话状态三件套（排队 / 待答交互 / Todo / Goal）的真机验收收尾：**契约升到 v1.3.1**
（只新增可选字段，旧客户端/旧插件保持旧行为）。插件与两端 App 同步；中继无行为变更。

### 契约 v1.3.1

- `ChatMessage` 新增可选 `trigger`（`goal|agent|team|subagent|webhook|schedule|job|plugin`）：
  宿主**唤醒消息**（不是用户手打，例如 Goal 轮次提示）正文为空，客户端渲染成触发卡
  （桌面同口径「继续执行目标」），**不显示注入的原始 prompt**；未知来源仍跳过。
- `session.goalChanged` 新增 `operation:"round"`：Host 只在 `goal/change` 发事件，
  轮次推进由 `goal-round-driver` 写 `user/message` 完成 → 插件读投影后补发，手机轮次不再停在旧值。
- Todo `todos:null`（宿主支持但本回合无清单）渲染口径统一为**不显示**（与 `supported:false` 一致），
  不再画「暂无任务」空行。

### 插件（Host 侧）

- `mapHistoryMessages` 不再丢弃 `source.kind !== "user"` 的宿主唤醒消息，改为映射 `trigger`
  （Goal 轮次提示不再整段缺失）。
- 新增 `#emitGoalRound()`：`source.kind === "goal"` 的 `user/message` 触发重读并广播
  `session.goalChanged{operation:"round"}`。
- **排队残留修根**：`#handleUserMessage` 旧实现开头 `source.kind !== "user" → return`
  → 非真人来源的队列项**永远出不了队**；现改为按 Host 消息 `id` 出队（来源无关）。
  同时 `#handleInboxSpliced` 只跟踪真人输入 → Goal 轮次提示等自动注入的消息**不进手机队列**
  （子代理初始注入仍是 `kind:"user"`，照常进队并按 id 出队；子代理完成唤醒显示触发卡）。
- 门禁：`verify-session-state` **43 项**（新增 trigger 映射/正文隐藏/未知来源跳过/
  轮次补广播/goal 提示不进队/子代理两类注入）；`verify-images` 出队断言同步更新。

### App（HarmonyOS）

- Goal 行对齐桌面 `GoalBar`：`[目标] 状态 轮次 文案… [⏸/▶] [✎] [🗑]`——状态词短（不带「的目标」）、
  操作改**图标按钮**、**去掉「完成」**（桌面亦无；协议仍保留 complete）、编辑面板**不再编辑轮次**
  （轮次由 Agent 控制）。
- 唤醒消息触发卡；Todo 无数据整行隐藏。
- 修 ArkUI V2 状态快照刷新的 4 处遗留（Goal 行/触发卡/待答卡/队列改用页面 @Local 快照）。

### App（Android）

- 与 HarmonyOS 同口径：Goal 图标按钮行、删除「完成」、编辑不提交轮次、触发卡、Todo 无数据隐藏。
- `:core:test` **121 例**（新增 trigger 默认值与 Todo 无数据不可见）。

### 其它

- `plugin/scripts/verify-host-api.mjs`（新增）：读本机真 DSH 运行时源码核对插件依赖的宿主形状
  （inbox/todos/goal/userQuestions 投影 + `ctx.goals` 签名 + CAS ref + answer schema），
  CI 钉版本 `0.2.2-rc.1` 运行；无宿主时 SKIP。

## [1.3.1] - 2026-11-10

修复手机端「回合完成后从后台切回前台，时间线末尾多出一个工作步骤组」的幽灵残留（两端同步），
并把 HarmonyOS 包的 SDK 目标降到 API 20。**线协议、KAT、中继与加密格式均不变**；
插件与中继本次无行为变更，仅版本号同步 bump。

### App（HarmonyOS + Android）

- 回前台 / 重连做权威对账：**先 `session.list`（running 真值）再拉最新历史**；宿主空闲时
  当场摘掉遗留的直播思考块（含仍停在 streaming 的），最终助手消息后不再出现多余
  「工作步骤」过程组。
- HarmonyOS 额外在回前台第一帧到权威页落地之间**隐藏**尾部直播思考块（只影响分组投影，
  原始数据不动）：新的正文/思考增量或工具调用一到立刻恢复，消除「出现又消失」的闪动；
  权威页落地（或 3s 兜底）后本体也被摘除，不会回头。
- Android 对齐：`Activity ON_RESUME` 触发同一对账入口；`mergeTimelineItems` 在宿主空闲时
  当场丢弃 `seq<0` 的思考块；运行中 / 向前翻页仍原样保留。

### App（HarmonyOS）

- `targetSdkVersion` / `compatibleSdkVersion` 由 `26.0.0` 调整为 `6.0.0(20)`（API 20）：
  本 App 未使用 API 20 以上的能力，装 API 20 设备也能运行；产物 `module.json` 的
  `minAPIVersion` / `targetAPIVersion` 均为 `60000020`。

### 门禁

- HarmonyOS：`devecocli build` BUILD SUCCESSFUL（API 20 口径）；
  `live-order-node-test` / `session-detail-contract-test` / `attachment-contract-test` /
  `process-activity-contract-test` 全绿。
- Android：`./gradlew :core:test`（含新增 `LiveReasoningReconcileTest` 4 例）、
  `:app:assembleDebug` 通过。

## [1.3.0] - 2026-11-09

新增 Android 版 DSH Pocket（与 HarmonyOS 版共用同一份线协议契约），并把两端 UI 对齐。
**线协议、KAT、中继与加密格式均不变**；插件与中继本次无行为变更，仅版本号同步 bump。

### 新增：Android 客户端（app-android/）

- Kotlin + Jetpack Compose 的完整手机端：会话列表、会话详情（统一时间线）、新建会话、
  审批/提问队列、连接管理（多远程档案 + 二维码配对）、输入框附件（图片/文件，串行分块上传，
  复用契约 §5.11 的通道，不改 wire）。
- `core` 为纯 JVM 模块（不依赖任何 `android.*`）：协议帧、HKDF + AES-256-GCM + HMAC 加密
  （KAT 自检）、纪元化 hello v2 证明、统一时间线合并、附件分块规划、工具分类与过程标题合成
  （对齐桌面端 DSH）。
- 断线恢复走权威拉取（history / queue / subagents / model / permission）；时间线贴底跟随；
  回合完成后按权威页对账直播步骤。

### App（HarmonyOS）

- 回合完成后用最新权威页对账：滞留的直播 reasoning / orphan step 全部退出，最终消息之后
  不再多出「幽灵」过程分组（分组只是把真实残留归组，不是 Repeat 凭空画节点）。
- 历史加载错误按 sessionId 归属并显示在会话详情页，可直接重试，不再写首页全局错误横幅。

### App（Android，UI 对齐 HarmonyOS）

- 自适应图标按 DSH 家族风格重绘（圆角渐变底 + 口袋线稿 + 官方鲸鱼剪影），前景收进
  Android 72dp 安全区，launcher 遮罩不再切掉口袋。
- 新建会话页：任务内容卡（标题/描述/占位符/空内容提示）、圆形「+」附件入口、
  工作目录与模型/思考强度下拉、固定底栏满宽「创建并发送」。
- 会话详情页：chevron 返回按钮、模型与权限胶囊（显示目录名 + 强度）、白色圆角输入卡；
  子代理目录带运行态圆点与「一次性」角标；一次性子代理隐藏整条输入区并给出说明行。
- 历史错误卡按会话归属，断链后仍然保留。
- 随 Release 附件分发正式签名包 `dsh-pocket-android-1.3.0.apk`（`versionName=1.3.0`，
  正式证书签名；keystore 与口令只存本机，**不入库**）。

### 门禁

- core 单元测试 76 项通过；Android `:app:assembleDebug` 通过；Kotlin 块注释扫描 0 issues。
- 仓库根 `.gitignore` 首次纳入版本管理（此前被它自己的 `**/.gitignore` 规则忽略，忽略规则
  只在本机生效），并补齐 Android 签名文件忽略项（`*.keystore` / `*.jks` / `*.pfx`）——
  签名密钥一律不入库。

## [1.2.1] - 2026-11-08

修复手机端历史页内容过大时无法加载，以及新建会话不能携带图片/文件的问题。
**线协议、KAT、中继与加密格式均不变**。

### 插件（Host 侧）

- `session.history` 在剥离缩略图/图片后仍超过单帧预算时，自动将请求页大小减半并重读，
  直到回包可发送；每次重试都完整重建消息、工作步骤与交付物图片，避免降级操作污染后续尝试。
- 成功回包使用实际缩小后页面的 `hasMore` / `oldestSeq`，向前翻页游标保持正确；
  只有单条消息仍超过预算时才返回 `history-too-large`，不截断正文。

### App（HarmonyOS）

- 新建会话页新增图片/文件选择、附件上限校验、chips 与逐项上传进度，支持文字+附件及附件-only。
- 首条消息严格按「先创建会话取得 sessionId → 串行上传并 commit → 带 uploads 发 prompt」执行，
  复用契约 §5.11 的现有附件通道，不给 `session.create` 扩展私有字段。
- 创建成功但上传/首发失败时，将正文、附件和已 commit 的 uploadId 一次性移交详情页恢复；
  重试不会重复创建会话或重复上传，只有 prompt accepted 后才清空并释放本地附件字节。
- 历史加载错误改为按 sessionId 归属并显示在会话详情页，完整展示 Host 返回原因且可直接重试；
  不再写入首页全局错误横幅。

### 门禁

- 插件 `verify-images` 170 项、`verify-steps` 234 项、`verify-attachments` 129 项通过。
- App 附件/详情/时序/过程分组契约测试通过，HarmonyOS 构建成功，ArkTS 检查 0 errors。
- 回环 E2E 通过，覆盖附件上传、附件-only、历史回读及 uploadId 消费。

## [1.2.0] - 2026-11-06

手机端输入框补上**附件**能力（图片 + 任意文件），与 DSH 桌面端 composer 同源落库
（契约 §5.11 v1.2.0）。此前插件已能把会话里的图片/交付物投到手机，但手机端只能发纯文本。

### 协议（v1.2.0，中继/加密/帧格式不变）

- 新增 `attachment.upload.begin/chunk/commit/abort` 四个请求：**分块上传**（明文块 256KiB，
  密文帧 ≈460KB < 中继 1MiB 上限），`data` 必须是 canonical 标准 base64，序号连续；
  未提交 5 分钟过期、已提交 60 分钟过期、单条消息最多 9 个附件、合计 40MiB。
- `session.prompt` 新增可选 `uploads:[uploadId]`：`text` 可为空串（附件单独发送），
  text 与 uploads 至少一项非空；附件按 uploadId 顺序拼在正文之后。
- `session.capabilities` 新增只读 `attachments`（supported/maxCount/上限/chunkBytes/
  imageMediaTypes）；宿主没有附件服务时**省略该字段**，客户端隐藏附件入口。
- `ChatMessage` 新增可选 `files:FileRef[]`（`{fileId,name,bytes}`）；**正文不再为 file 块
  写 `[文件]` 占位符**（与 v1.0.9 图片同口径）；用户消息的 `images[]` 复用既有图片通道
  （缩略图内联 + `image.fetch` 大图）。附件只对**根会话**开放，subagent 不支持。

### 插件（Host 侧）

- `lib/attachments.mjs`（新）：上传登记表（状态机/校验/上限/TTL/并发上限/消费墓碑）+
  文件块映射；`lib/host-bridge.mjs` 接线四个请求、`session.prompt` 的 uploads、
  `capabilities.attachments` 与历史 `files[]`。
- **落库走宿主 `ctx.fileUploads` receipt**：图片 `uploadImageStream`、文件 `uploadStream`，
  prompt content 传 `{type:"file", receiptId}`（宿主在准入时解回附件块）。
  直接塞 attachment ref 会被宿主拒为 `FILE_NOT_STAGED`。
- 一次消费：宿主接受 prompt 后才 markConsumed；宿主拒绝（如模型不支持图片输入）
  原样透传错误码、uploadId 仍可重试；重复使用回 `attachment-upload-consumed`。
- 附件字节/文件名不进日志（只打 kind/字节数/uploadId 前缀）。

### App（HarmonyOS）

- 输入条新增「+」附件入口（图片/文件）与输入框上方的附件 chips：图片缩略图可删除、
  文件卡显示名称/大小；`subagent`、one-shot 与不支持附件的主机不显示入口。
- 图片选择用 `PhotoViewPicker`、文件用 `DocumentViewPicker`；图片先判定格式/大小，
  `png/jpeg/webp/gif` 且不超限时直传原字节（保留 EXIF 交给宿主归一化），
  HEIC/超限/超大像素才在手机端转码（透明→WebP，否则 JPEG，长边 2048）。
- 发送时串行上传（begin→chunks→commit，显示进度），全部成功再带 `uploads` 发 prompt；
  失败保留已上传项与草稿，可重试不重复上传；空闲时带本地缩略图**乐观上屏**，
  历史权威副本到达后去重（新增纯函数对账规则）。
- 时间线渲染用户消息的 `files[]` 文件卡，纯附件消息不画空气泡。
- **时间线「工作步骤」改成 DSH 式过程分组**：思考块与工具调用归为一组，用
  `ListItemGroup` + 独立 `ListItem` 聚合，组头是**动态标题**（运行中「正在运行命令 ·
  细节」，结束后合成「已读取文件并搜索代码」），分类与文案逐字对齐桌面端
  `@deepseek-ai/dsh-client-ui-chat` 的 `activity()` / `processTitle()`。
- **修复插话后分组复用错乱**：过程分组抽成独立组件，Repeat 与自定义组件 / `@Builder`
  混用时**整体传递 `RepeatItem`**（不再只传 `cell.item`），同一条规则覆盖时间线、
  会话卡、子代理、审批/提问、附件 chip 等全部 Repeat 边界；旧过程组在遇到 message
  边界时按 DSH 的 `ProcessGroup.closed` 立即关闭并切到完成态（**条目类型不翻转**，
  否则工具/思考首项会被误渲染成消息气泡）。

### e2e / 门禁

- `e2e/mock-host.mjs` + `auto-test.mjs`：新增回环附件用例（上传→prompt→历史 files/images
  →消费/abort/空消息拒绝），不碰真实 channel。
- `plugin/scripts/verify-attachments.mjs`（新，129 项）：纯函数 + 上传状态机 +
  HostBridge 真接线 + 源码级断言（失败分支不消费、日志不写文件名/字节）。
- `verify-images`/`verify-steps` 的 `[文件]` 占位断言按新口径更新；App 新增
  `attachment-contract-test.mjs`（纯函数 + 接线回归）。

## [1.1.9] - 2026-11-06

修复手机端「历史消息加载不了」——DSH 宿主升级到 0.2.2-rc.1 后移除了插件依赖的
`sessionController.inspect()`，历史读取整条链路失败（**仅 Host 侧取数口径，
无协议/线格式变化**：App / relay / 契约 §5.1 都不动）。

### 插件（Host 侧）

- **修复手机端「历史消息加载不了」**：DSH 0.2.2-rc.1 移除了 `sessionController.inspect()`，
  而插件读历史时**无条件**先调 `sc.inspect(...)` 拿日志尾 seq → 每次请求都抛
  `sc.inspect is not a function`（`session-history-failed`），手机上表现为历史整页加载不出来。
  - 历史读取改为**按宿主能力分流**（实测 0.2.1-rc.5 只有 `inspect()+page()`，
    0.2.2-rc.1 只有 `events()`）：新宿主走 `sc.events({address, maxMessages, beforeSeq?})`，
    **省略 `throughSeq`** 由宿主自己取日志末尾（`observation.cursor`）；旧宿主保留
    `inspect()+page()` 原路径，行为不变。
  - 子代理会话仍走 durable subagent 地址（`{kind:'subagent', parentSessionId, childSessionId,
    mode:'unknown'}`）：父会话 id 改为从**冷读**的 `sc.list()` 的 `origin`/`parentSessionId`
    字段解析（新宿主的 `listFields(header)` 直接带出这两个字段）。
  - 权限查询的 subagent 冷读判定同步适配新宿主（原先也依赖 `inspect()`）：改为走 `list()`，
    **不得为了显示权限而 `resolveAgent` 激活子代理**（v1.1.7 规则）。
- **wire 协议无变化**：回包形状仍是 `{messages, steps, hasMore, oldestSeq}`。

### 门禁

- `scripts/verify-steps.mjs` 由 220 项增至 **233 项**：新增「新宿主」场景——mock 出
  **没有 `inspect()`/`page()`、只有 `events()`** 的 0.2.2-rc.1 宿主形状，覆盖普通会话加载、
  向前翻页（`beforeSeq` 开区间）、子代理 durable 地址、会话不存在报错、以及权限查询不激活子代理。
  此前门禁只 mock 旧 API（`inspect()+page()`），故宿主升级后 220 项照样全绿而插件已完全不可用。
- 变异测试 5/5 全部杀死（禁用 `events()` 分支 / 硬塞 `throughSeq` / 禁用子代理地址解析 /
  禁用权限冷读判定 / 不透传 `beforeSeq`），确认新增用例真能捕捉该故障而非假绿。

## [1.1.8] - 2026-11-04

修复 DSH 设置面板里「DSH Pocket」分区的导航图标在 DSH 0.2.2-rc.1 上的渲染问题
（**仅客户端 UI，无协议/线格式变化**）。用户实测反馈：自定义图标与核心齿轮同时显示，
且该图标比其他分区更宽、不协调。

### 插件（Web 半边）

- **导航图标改走原生 `settings.section.icon` slot**：DSH 0.2.2-rc.1 给设置外壳加了按
  分区 id 寻址的图标 slot（外壳把每行图标包进 `<span.navIcon>`，组件收到
  `{ size 像素, active }`）。本插件以与分区相同的 id（`remote-control`）注册鲸鱼图标，
  外壳因此**只画本插件的图标**，通用齿轮仅在没有匹配贡献时作为 fallback 出现。
- **删除旧的 DOM hack**：此前靠「给导航行打标记 + `button > svg:first-child{display:none}`
  藏齿轮 + `::before` 画 currentColor mask」实现。0.2.2 把图标包进 `span.navIcon` 后该
  选择器失配 → 齿轮没被藏住 → **双图标**。同时删掉了那段每次 DOM 变更都扫一遍
  `document.body` 的 MutationObserver 导航行扫描。
- **图标尺寸跟随外壳**（16px，与外壳自带图标同宽），不再写死 20px 的盒子。
- 老 DSH（无该 slot）回落成默认齿轮，不再出现双图标。

### 门禁

- `scripts/verify-settings.mjs` 由 112 项增至 **151 项**：新增「已注册
  `settings.section.icon`」「图标 id 与分区 id 一致」「旧 DOM hack 已删除」
  「`NavIcon` 尊重外壳给的 `size`」「图标 CSS 不写死宽高」等用例；变异测试 5/5 全部杀死。

## [1.1.7] - 2026-10-30

协议修订 v1.1.7：补齐手机端异步收发保序，并新增会话权限切换与 subagent 只读信息展示。
用户实测反馈：会话进行中消息偶发错乱（思考/工具调用跑到回合结束之后），且详情页缺权限切换。

### 插件（Host 侧）

- 新增 `session.permission` / `session.selectPermission` / `session.permissionChanged`。
  当前权限与桌面端同读 `permissions.currentValue` 投影；`custom` 作为派生当前态原样返回，
  不进入预设目录。subagent 查询保持冷读，投影降级路径也不会激活 Agent。
  三类权限事件（preset / sandbox / approval）按宿主顺序广播，一次切换可能出现过渡 `custom`。

### App（HarmonyOS）

- 所有入站业务帧按 WS 到达顺序串行完成解密与分发，出站按 seq 串行完成加密与发送；
  停止、断线、重连后旧连接代次的异步回调不再发送或入 store。
- 历史合并支持用聚合 durable 文本覆盖交错的直播片段；空闲且最新权威页到达后，
  清理已完成的助手/思考直播副本，同时保留用户消息、图片与仍在流式的内容。
- 根会话详情页可切换权限；所有 subagent 均可查看模型、思考强度和权限但不可切换。
  一次性 subagent 无输入框，continuable subagent 保留消息输入。
- 选择面板改用自绘标题栏（圆形关闭按钮）：`bindSheet` 的系统关闭图标在无 `title` 时
  悬浮于内容层右上角，会压住选择框（真机实测）。

## [1.1.6] - 2026-10-28

修复手机端会话消息偶发错乱，并给新建会话一个合理的默认目录（**协议修订 v1.1.6**，
无 wire 形状变化）。用户实测反馈：会话尾部消息偶发颠倒、中途发送消息后回复被切成
多段，杀掉 App 重进后恢复正常。

### 插件（Host 侧）

- **直播增量统一保序队列**（契约 v1.1.6 §5.2 末注）：正文与思考原先各有一个
  125ms 节流缓冲，turn 结束固定「先正文后思考」冲刷 → 宿主产生「思考→正文」时
  wire 顺序被颠倒——这就是尾部偶发错乱的根因（手机按到达顺序渲染，与冷启动历史
  「思考在前」对不上）。现在每 session 一条保序队列（只合并相邻同类块，跨类型顺序
  = 宿主产生顺序）；idle/error/assistant 流结束先统一冲刷再发 `turn.end`；
  `tool.call`/`tool.result`/`assistant.image` 发送前也先冲刷，即时事件不再越过
  未上屏的文本。缓冲总量有上限（合计 64KiB / 256 块，超限丢最旧、不换序），
  dispose 后不再出站。
- **`session.create` 默认目录 = `~/.dsh/remote`**（契约 v1.1.6）：空 `cwd` 原先
  落到 DSH 后端 `process.cwd()`（安装目录，且不归组）。现在解析为 Host 用户主目录
  下的 `~/.dsh/remote` 并在创建前递归建目录；失败回错 `session-create-failed`，
  不静默回退；解析后的路径仍按 `resolveByPath` 归组，**不自动注册工作区**。
  显式 `cwd` 行为不变（仍 trim、不自动建目录）。

### App（HarmonyOS）

- **繁忙时发送不再乐观插入主时间线**：原先发送后无条件立即上屏，繁忙排队时用户
  消息被插进当前回复中间，后续流式增量「只看最后一项」的续写判定会把同一条回复
  切成多个气泡。现在空闲发送保留即时上屏；繁忙时（无论实际排队还是插话）等宿主
  实际消费后经权威历史上屏。`session.prompt` 回包的实际 `mode` 也终于被读取
  （旧版链路层丢弃了该字段）。
- **排队消息消费后补拉权威历史**：`session.queue` 快照有条目消失（被消费或取消）
  时触发 `session.history` 拉取；请求在途时登记尾随刷新，不再静默丢失刷新意图。
- **相同文本不再被旧历史误删**：历史合并去重从「整页任意同 role+text 命中即删」
  改为「相对旧缓存**新增**的 durable 与直播副本按顺序一对一配对」——旧 durable
  不再顶掉后来出现的同文本消息（此前重发同一句话时新消息会凭空消失）。
- **新建页默认目录文案**标明 `~/.dsh/remote`。

### 工具

- 新增 `tools/attach-session-to-workspace.mjs`：把已有会话挂进工作区的一次性工具
  （宿主没有「把已有会话挂进工作区」的 API，见 plugin/AGENTS.md v1.1.4 ③ 的说明）。

## [1.1.5] - 2026-10-28

手机端体验对齐 PC 端（**协议修订 v1.1.4**）。用户实测反馈驱动：会话内模型和思考强度
对不上、会话列表多出系统消息、进入会话有滑动到底的动画、会话内缺回到底的悬浮按钮、
代码块复制报「没有设置」。

### 插件（Host 侧）

- **`session.model` 改读宿主的 `modelSelection` 持久投影**（契约 v1.1.4 ①）：
  旧实现只认 `model/selection` 事件维护的内存态，插件重启后内存为空 → 从没切换过模型的
  会话永远回 `null` → 手机端回退显示**目录默认模型**（用户实测「手机上一直是显示的默认模型」）。
  现在读 `sessionController.projections()` 的 `values.modelSelection`（wire 视图
  `{lastUsed, next}`，取 `next ?? lastUsed`）——与 **DSH 桌面端 composer 读的是同一份**。
  投影不可用时退回内存态，两者皆空才回 `null`。
- **移除 `system.message` 事件桥接**（契约 v1.1.4 ②）：宿主 `system/message` /
  `developer/message` 是系统提示词组装记录与工具注册表变更，**桌面端聊天视图从不展示**；
  手机端曾把它们渲染成大段「系统消息」，与 PC 轨迹不一致。
- **`session.create` 工作区归组**（契约 v1.1.4 ③）：手机端原先只传 `cwd`，宿主不会把会话
  attach 到任何工作区 → PC 端显示「未分组」。现在插件用
  `workspaceRegistry.resolveByPath(cwd)` 反查，命中已注册工作区就改传 `workspaceId`
  （会话自动归组），未命中保持传 `cwd`。**归组失败绝不阻断创建**。

### App（HarmonyOS）

- **会话内模型/思考强度与 PC 同源**：断线恢复时补拉 `session.model`
  （此前 App 从后台切回若恰逢 WS 重连，该次查询静默失败且永不重试 → 所有会话显示默认模型）；
  静默失败路径现在写日志，便于定位。
- **会话时间线由 `Scroll` 改 `List` + `Repeat`**：懒加载、节点复用、可定位；
  用 `initialIndex` + `stackFromEnd` **直显底部**（消除进入会话的滑动到底动画）。
- **新增悬浮回底按钮**：滚离底部时出现，点击带动画回到底部。
- **代码块/表格/文本选中复制接线**（此前报「没有设置」）：统一走系统剪贴板。

### 文档

- 契约升到 **v1.1.4**；`AGENTS.md`（根 / plugin / app）同步 v1.1.4 章节。
- 修正 `plugin/AGENTS.md` 的重载表：**link 安装时 `set_plugin` 开关不会换模块**
  （实测踩坑，症状是插件行为完全没变），可靠路径是 `remove_bundle` + `install_bundle`。

## [1.1.4] - 2026-10-27

发布工具链与插件市场接入（无协议变更，wire 行为与 1.1.3 完全一致）。

### 插件市场

- **收录到 awesome-dsh-plugin**（社区目录）：提 PR 新增
  `data/plugins/MoonlitDropOfBlood__dsh-remote-control--plugin.yml`；合并后随每日 CI
  刷新进 npm 包 `dsh-plugin-catalog`，DSH 0.2.1+ 的 Discover 直接能搜到。
  清单在 `plugin/package.json`（子包），条目要指向子目录、用 `owner/repo#plugin` 命名，
  文件名带 `--plugin` 后缀；上游 schema 只认 url/name/category/description/tarball。
- **自带索引**（自托管通道）：插件包里带一份 format 1 索引 `market/index.json`，
  用户在 DSH「设置 → 插件市场」加
  `https://unpkg.com/@duke-dsh-plugins/dsh-remote-control@latest/market/index.json`
  即可安装。**走 unpkg 而非 GitHub raw**：实测国内网络下
  `raw.githubusercontent.com` 与 `cdn.jsdelivr.net` 的连接被重置，只有 unpkg 可达。
- 索引内容自动生成（版本与发布时间取自 npm registry），发版时自动重生成并随包发布。

### 发布自动化

- **GitHub Actions**：主分支/PR 跑全门禁（relay 测试 + plugin 全部 verify + 索引格式
  校验）；推 `v*` 标签自动完成 门禁 → npm 发布（两个包，已发布自动跳过）→
  市场索引重生成并随插件包发布 → GitHub Release（changelog 正文 + 两个包的 tgz + 索引文件）。
- **CI 修掉两处只在 Linux 出现的坑**：verify 门禁的 DSH peers 改为暂存目录安装 +
  软链（`@*` 不匹配预发布版本）；真中继用例需要 `relay/` 的依赖；
  停止通道的桩中继补上 SIGTERM handler（POSIX 上 stop() 会「命令 + 信号」都发，
  桩子没 handler 会被信号打死、来不及读 stdin → 误报失败）。
- **CHANGELOG 驱动 Release 正文**：`CHANGELOG.md` 缺对应版本段落时发版直接失败，
  避免再出现「Release 里没有 changelog 说明」。

## [1.1.3] - 2026-10-26

首个 npm 发布（`@duke-dsh-plugins/dsh-remote-control` 插件包 +
`@duke-dsh-plugins/dsh-remote-control-relay` 中继包），并带来抗重放硬化。

### 安全（契约 v1.1.3）

- **会话纪元抗重放**（§3.4.1）：hello 携带 `e/ts/pv/sid` 与 v2 证明串，双方 pv≥2 时
  AAD 升级为 `dshrc|role|seq|sid` 并钉扎对端 sid——跨进程重启的密文帧重放被彻底阻断；
  与旧端（pv<2）自动回落兼容模式，升级无停机。
- **中继原生 TLS**（§3.4.2）：`RELAY_TLS_CERT`/`RELAY_TLS_KEY` 直接提供 `wss://`；
  配置残缺或证书非法时启动即失败，绝不静默降级明文。
- **修复顶替死锁**：加固模式下同 role 顶替会更换 sid/纪元，中继现在**始终发
  peer-joined**（带新证明）让对端重新钉扎；v1.1.2 的「顶替不打扰对端」语义在加固模式下
  会导致链路死到重连为止。
- **纪元逃生口**：轮换配对密钥（换 channel+secret）时重置纪元锚点——手机清数据后
  纪元归零导致的双方互拒不至于变成死锁。
- **中继令牌进设置页**：`setRelayToken` Remote 方法 + 设置页输入框（不回显明文）；
  令牌随配对二维码（§3.5 `t=` 参数）带给手机。

### 稳定性

- **断线恢复改为权威拉取**：链路恢复（online）时对活动会话重拉历史 + 排队快照 +
  子代理目录；中继离线缓存（256 条/24h）退化为流畅性优化，DSH 重启/插件重载清空缓存
  也不再丢数据。
- **时间线「下拉刷新后冻结」修复**：全量加载模式的 Repeat 按 key 复用节点，历史合并
  现在**复用同 id 旧实例并原地搬运字段**（身份稳定 + @Trace 原地更新），步骤卡不再
  停在 running。
- 排队列表只显示真正排队的消息（`target==='next-step'` 的已插入项不再显示）。

### 工程化

- 插件市场索引（`market/index.json`，format 1）+ 生成器；GitHub Actions：CI 全门禁，
  推 `v*` 标签自动 npm 发布、更新索引、建 GitHub Release。

## [1.1.2] - 2026-10-25

- **投递行为跟随 DSH 设置**：手机端不再自选排队/插话，插件读宿主
  「繁忙时的发送行为」（`ui-conversation.busyEnter`）；宿主拒绝插话时自动退回排队，
  消息永不丢。
- **排队显示**：新增 `session.queue` 事件与拉取请求，断线重连后补得上。
- **交付物图片进历史**（§5.10.2）：present 投递的图片以独立消息写入历史，
  不再「一闪而过」。

## [1.1.1] - 2026-10-25

- **中继进程随插件托管**：本机中继自动启停（只托管 relayUrl 指向本机的情形），
  端口被占不抢、崩溃重拉、无孤儿进程；bundle 安装带 vendor 中继副本兜底。

## [1.1.0] - 2026-10-25

- present 投递的文件（图片）桥接上手机（§5.10.1）；会话消息图片（缩略图内联 +
  大图按需拉取，§5.10）。

## [1.0.0] - 2026-10-20

- 首个完整版本：会话列表/新建/切换、流式回复、工具步骤时间线、审批/提问应答
  （fail-open）、取消任务、HarmonyOS 手机 App（多远程、扫码配对、模型与思考强度切换、
  Push 通知）、端到端加密（AES-256-GCM + HKDF）与公网中继（哑管道）。
