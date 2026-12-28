# AGENTS.md — app-android/（Android 手机 App，DSH Pocket for Android）

HarmonyOS 版的 **Android 对等实现**（Kotlin + Jetpack Compose）。
协议契约见 [../docs/PROTOCOL.md](../docs/PROTOCOL.md)（**唯一事实源**，v1.2.0）；
全局约定见 [../AGENTS.md](../AGENTS.md)；core 的 Kotlin API 契约见 [CORE_API.md](CORE_API.md)。

HarmonyOS 版是 `app/`（ArkTS/ArkUI）；**两端实现同一份契约**，不是其中一端的副本。
改任何 wire 行为 → 先改 `docs/PROTOCOL.md`，再同步 plugin / relay / app / app-android / e2e。

## 结构

```
core/                    纯 JVM（**无 Android 依赖**）——协议 / 加密 / 链路 / 会话仓
  Protocol.kt            协议常量 + KAT 字面量（§3/§4/§5/§7）
  Crypto.kt              HKDF-SHA256 + AES-256-GCM + HMAC-SHA256 + assertKat()
  Models.kt              业务数据类（§5.3/§5.4/§5.8/§5.10/§5.11）
  Json.kt                kotlinx JsonElement 助手（安全缺省）
  Link.kt                WebSocket 链路：hello v2 纪元证明 / 钉扎 sid / 收发保序 / 去重 / 重连
                         v1.4.0 增 relayCaps / volatile 发送 / sendMessage / 原始消息监听 / 代次失效回调
  WebTunnel.kt           Web 隧道客户端（§4/§5.15）：web.session / 多路流 / 窗口+轮转 / seq-gap / stallMs
  LoopbackProxy.kt       回环代理（§5.15.6）：gate / HTTP keep-alive / WS 直穿 / 响应头三处改动 / 401 重放 / 排队
  Store.kt               会话仓：会话列表 / 统一时间线 / 队列 / 审批提问 / 子代理
  AttachmentPlan.kt      附件分块规划（纯函数）
  ProcessActivity.kt     工具分类 + 过程标题合成（对齐桌面端 DSH）
app/                     Android application（Compose UI）
  ui/                    会话列表（首页）/ 会话详情 / 新建会话 / 审批队列 / 连接管理 / 关于
  ui/qr/                 CameraX + ZXing 扫码配对（只解析，不执行）
  ui/attach/             SAF 选图片/文件 → 附件上传
  data/                  多远程档案（DataStore Preferences）
  vm/                    ViewModel（持有 link + store，暴露 StateFlow）
```

## 构建与验收（三件套）

```bash
# ① core 单测（**不需要设备/模拟器**）：KAT + AAD 绑定 + 纪元 + 分块 + 端到端联调
cd app-android && ./gradlew :core:test
# ② 整包构建
cd app-android && ./gradlew :app:assembleDebug
# ③ 安装到设备
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

> `:core:test` 里的 `LinkIntegrationTest` 会**拉起仓库自带的 Node 实现**
> （`relay/server.js` + `e2e/mock-host.mjs`）做跨实现互通验证——
> 被测的是「Kotlin ↔ 既有 JS」，不是自证自洽。需 `node`（≥20）在 PATH 上。

## 工具链（本机实测路径）

- **JDK**：用 Android Studio 自带的 JBR（带 javac）：
  `D:\Application\JetBrains\Toolbox\Android Studio 2\jbr`（JDK 21）
  → `export JAVA_HOME="D:/Application/JetBrains/Toolbox/Android Studio 2/jbr"`
- **Android SDK**：`C:\Users\wwhby\AppData\Local\Android\Sdk`（platforms 27–36、build-tools 36.0.0）
  → `export ANDROID_HOME="C:/Users/wwhby/AppData/Local/Android/Sdk"`
- **Gradle**：走仓库自带 wrapper（`gradle/wrapper/gradle-wrapper.properties` → gradle-8.13-bin.zip）。
  ⚠️ **官方源在国内很慢**（实测 < 100KB/s），用腾讯云镜像手动塞进 wrapper 缓存：
  ```bash
  curl -L -o gradle-8.13-bin.zip https://mirrors.cloud.tencent.com/gradle/gradle-8.13-bin.zip
  # 放到 ~/.gradle/wrapper/dists/gradle-8.13-bin/<md5-base36>/ 下（目录名 = URL 的 MD5 的 36 进制）
  ```

## 硬性约定

- **KAT 是开机自检**：`Crypto.assertKat()` 在建链前执行，失败**不建链**；
  `Protocol.KAT_*` 字面量与契约 §7 逐字一致，**绝不许改**。
- **协议与加密只写一份**：core 里的 `Protocol` / `Crypto` / `Link` 是唯一实现，
  UI 层不得自己拼 JSON、不得自己算 HMAC/AAD。
- **纯 core**：`:core` 不得 import 任何 `android.*`（否则失去「无设备跑单测」的能力）。
- 状态用 `StateFlow`；UI 用 `collectAsState`（Compose）。
- 注释用中文并标注契约条款；每个文件头写 `Copyright (c) 2026 dukedsh.`。

## 与 HarmonyOS 版的差异（有意为之）

| 项 | HarmonyOS（app/） | Android（app-android/） | 原因 |
|---|---|---|---|
| 加密 API | `@kit.CryptoArchitectureKit` | JCA（HKDF/AES-GCM/HMAC 手写 HKDF） | core 要纯 JVM 可测 |
| 网络 | `@kit.NetworkKit` `net.WebSocket` | OkHttp WebSocket | 同上 |
| 推送 | 华为 Push Kit（§6） | **不做**（本期） | 插件侧 `push.register` 的 platform 是 `harmonyos`；Android 端需 FCM + 插件改造，另议 |
| 事件总线 | `eventpost` + `hrouter` | kotlinx Flow + Navigation Compose | Compose 惯用法 |
| 日志 | `@duke/logan-ext` 双写 | Logcat（后续可接同族库） | 依赖 Android 侧 SDK |

**发送保序 / 接收保序**（契约 §4 v1.1.7）在 Kotlin 侧的实现方式与 ArkTS 不同但**语义等价**：
JCA 加密是同步的 → 发送侧用 `sendLock` 临界区完成「seq 分配 → 加密 → ws.send」；
接收侧在 OkHttp 单读线程上同步解密+分发 → 天然按 WS 到达顺序。

## 常见坑

- **Kotlin 块注释可嵌套**（与 Java 不同！）——注释正文里写 `image/*` 或 `SP_*/FS_*`
  会**再开一层 / 提前闭合**外层注释 → 报 `Unclosed comment` 或把注释后的代码当源码解析。
  本仓已因此踩坑 **3 次**（core/AttachmentPlan.kt、app/ui/theme/Theme.kt、app/vm/PocketViewModel.kt）。
  提交前跑一次扫描：
  ```bash
  python tools/scan-kotlin-comments.py .   # 0 issues 才算干净
  ```
- **channel 必须是 RFC4648 base32**（`^[A-Z2-7]{16,64}$`）：数字**只能是 2–7**，
  写 `TMP…TEST1` 这种含 1/8/9 的会被中继 `bad-hello` 拒。
- **业务帧必须在知道对端 pv 之后才发**：对端证明来自 `welcome.peer` / `peer-joined.peer`，
  未知 pv 时 AAD 模式可能与对端选得不一样 → 双方都解不开。
- **纪元必须持久化**（`EpochState` 存远程档案）：清数据后仍信任旧纪元 = 一次重放窗口。
- **联调用例要用随机 channel**：`e2e/mock-host.mjs` 把「已接受的对端纪元」持久化到
  `/tmp/dshrc-e2e-epoch-host-<channel>.json`（契约 §3.4.1）。固定 channel + 每次新 sid
  → 第二轮起 host 判「纪元回退」直接拒绝握手 → 用例必挂。`LinkIntegrationTest` 已改随机 channel。
- **中继是「同 channel 同 role 单活跃连接：新顶旧」**：真机在线时**不要**跑
  `e2e/auto-test.mjs` 的真实宿主链路（会互抢）；用 `E2E_LOOPBACK_ONLY=1`。
- **三方库按 Compose 1.8 编译 → 运行期 `NoSuchMethodError`**（编译期发现不了，一渲染就崩）：
  `com.mikepenz:multiplatform-markdown-renderer` **0.34.0 / 0.35.0** 的 `TextWrapper`
  用了 Compose 1.8 才有的 `BasicText(..., ColorProducer, TextAutoSize)` 重载，
  而本项目 compose BOM 2024.12.01 = **Compose 1.7.6** → 渲染助手气泡即崩：
  `NoSuchMethodError: No static method BasicText-...(Landroidx/compose/foundation/text/TextAutoSize;...)V`
  → **markdown 版本必须 ≤ 0.33.0**（0.31/0.32/0.33 的 AAR 里没有 `TextAutoSize`）。
  判兼容版本的方法：解包 `multiplatform-markdown-renderer-android-<ver>.aar` 的
  `classes.jar`，`grep -c TextAutoSize` —— 有就是 Compose 1.8-only。
  升级 compose BOM 到 1.8+ 之前**不要**动这个版本号。
- **沉浸式（`enableEdgeToEdge`）下软键盘不再 resize 窗口**：manifest 里的
  `windowSoftInputMode="adjustResize"` 在 edge-to-edge 下**失效**，窗口尺寸不变
  → 输入栏被键盘整条盖住 → **发送键点不到**（看起来像「发送没反应」）。
  必须在含输入框的底部容器上加 `.imePadding()`（`SessionDetailScreen` 输入区），
  可滚动表单页加在滚动容器上（`NewSessionScreen` / `ConnectionsScreen`）。
- **`adb input text` 不更新 Compose 的 `TextField` state**：软键盘 IME 路径注入的文本
  会出现在 `uiautomator dump` 的 `EditText` 里，但 Compose 的 `draft` 仍是空
  → `canSend` 恒 false → 点发送是**静默 no-op**。验证发送链路要么用
  `adb shell input keyevent <KEYCODE>`（逐字符真实按键，能进 Compose state），
  要么走宿主侧主动推送（`MOCK_PUSH_DEMO=1`）。
  （2026-12-28 补充：在模拟器 API 36 的**连接表单** `OutlinedTextField` 上实测 `adb shell input text` + `KEYCODE_TAB`
  能正常进 state 并保存成功；上面这条是 2026-11 的旧结论。若再次出现「dump 有字但保存/发送无反应」，仍按 keyevent 兜底。）
- **调试日志双写 Logcat**：`adb logcat -s DSHPocket` 能看到链路与 App 侧事件
  （`PocketApp.appendLog` 同时写 Logcat）。排查「点了没反应」先看这个 tag。
- **ArkTS 微任务 vs Kotlin 派发恢复 → 两端时间线顺序会不同**：ArkTS 的 `Promise.then` 是
  **微任务**（必早于下一帧 WS 消息），Kotlin 的 `deferred.await()` 恢复是**派发**的
  → 读线程会先把下一帧（`assistant.delta`）处理掉，再轮到协程恢复。
  若客户端「等 prompt accepted 再上屏」，用户气泡就落在流式回复**中间**，
  同一条回复被切成两个气泡（ArkTS 不犯这个 → 两端行为不一致）。
  宿主侧还会放大这个窗口：插件端 `#rSessionPrompt` 先 await 宿主 prompt、**之后**才回包
  → `assistant.delta` 可能**先于** prompt 回包到达。
  → 口径：**乐观气泡在发请求之前落位**（`Store.sendPrompt`），宿主拒收 / 请求失败再回滚；
  繁忙时（发请求**之前**快照 `running=true`）不插主时间线（插进去会切开当前回复）。
  回归用例：`core/src/test/kotlin/dsh/rc/core/TimelineOrderTest.kt`
  （mock host 用 `MOCK_PROMPT_RESULT_LAST=1` 把 accepted 回包挪到流式回复之后，复现真实顺序）。
- **时间线必须贴底跟随（`TimelineList`）**：乐观气泡先于宿主回包上屏 → 不贴底用户就
  **看不见自己刚发的消息**（长会话里尤其明显，看着像「发送没反应」）。三个坑：
  1. `scrollToItem(lastIndex, Int.MAX_VALUE)` 的 offset 会与下标相加溢出
     （`index * averageSize + offset` → 负数 → 被夹到**顶部**）→ 只能用
     `scrollToItem(lastIndex)` 再 `scrollBy(大值)` 滚到底。
  2. 首次出现要直接贴底（对齐 ArkTS 的 `initialIndex` + `stackFromEnd`），
     否则进会话停在最早一条。
  3. 跟随标志**只能由用户手势滚动改变**（`followBottom`）：`turn.end` 后的历史刷新把
     直播项换成 durable 项（key 变了）→ LazyColumn 跳回顶部 → 靠「可见项是否在末尾」
     判定会误判成「用户不在底部」→ 又不贴底 → 刚发的消息被顶出视口。
- **幽灵 process group 的根因在「对账」，不在「分组」**（对齐 ArkTS 2026-11-08 修复）：
  分组只是把**真实残留**的 reasoning/step 归组，不是凭空多画节点。最终助手消息之后偶尔
  多出一个分组、重启 App 才消失 → 是历史/直播竞态把 `seq=-1` 的迟到 reasoning 或
  orphan step 留在尾部。修法（core/Store.kt）：
  - `mergeHistory` 在「**非 prepend 的最新页 + 宿主已空闲**」时，这页已是最终权威投影 →
    **所有 `seq<0` 的直播步骤都要退出**（含没进本页的 orphan step）；宿主还忙时只按
    `callId` 去重，运行中的直播步骤不消失。
  - `turn.end` 置空闲后**立刻**用最新权威页对账一次；`session.status` 的
    `running:true→false` 是 `turn.end` 丢失时的兜底，同样补一次对账。
  - ⚠️ 对账请求**不能在锁内发起**：`handleEventLocked` 返回要刷新的 sessionId，
    由 `onEvent` 在锁外 `scope.launch { refreshHistory(...) }`。
  - 回归用例：`core/src/test/kotlin/dsh/rc/core/LiveStepReconcileTest.kt`。
- **历史错误归属会话，不写全局 `lastError`**（对齐 ArkTS 2026-11-08）：
  `session.history` 失败**不得**写全局错误（首页会抢走、还会串到别的会话）。
  错误记在会话自己身上（`store.historyError` / `historyErrorFor(sid)`），只在它的
  详情页展示并给「重新加载」（`retryHistory(sid)`）；离线时给「加载历史失败：未连接主机」。
  链路 stop/idle → 清空，避免跨主机串错。
- **新建会话是「首条任务合成器」**（对齐 ArkTS 2026-11-08，线协议不变）：
  新建页填**首条任务** + 附件 → **create → 串行上传 → 带 `uploads` 发 prompt**
  （契约 §5.11）。create 成功即**不得重复 create**（`modelError` 只提示「已用默认模型」
  并继续）；上传/prompt 失败 → 把正文 + 附件（含已 commit 的 `uploadId`）**移交详情页**，
  表单不留在原地诱导重复创建。
  - 上传**必须串行**：同一 `uploadId` 只允许一条 chunk 流（并行 = 违反契约）。
  - 附件草稿**新建页与详情页各有一份**（ArkTS 是页面级字段）：共用一张表会把
    A 会话暂存的附件串到 B 会话（文件发到错的会话）。


## 2026-11-10：回前台幽灵工作步骤（v1.3.1，对齐 ArkTS 285fb18）

- 症状（HarmonyOS 真机先复现，Android 同源）：回合完成后把 App 切后台再切回前台，
  最终助手消息后**多出一个「工作步骤」过程组**；HarmonyOS 上一版修完还残留
  「先出现、1.2s 后才消失」。根因是后台冻结丢 `turn.end` 时留下一个**还在 streaming
  的思考块**：`dropFinalized` 只收编已定稿项，合并当下覆盖不到 → 被 `groupTimeline`
  归组成多余分组。
- Android 侧另外两个缺口：① 没有前台回调（套接字仍报 ONLINE 时不会重连，也就没人对账）；
  ② 合并到空闲历史后没有「当场摘掉遗留直播思考块」。
- 修复（core/Store.kt + app）：
  - `onAppForeground()`（`MainActivity` 用 `LifecycleEventObserver` 监听 `ON_RESUME`
    调用，ViewModel 透传）：在线时 `scope.launch { onLinkOnline() }` —— 该入口本来就是
    **先 `loadSessions()`（running 真值）再 `refreshHistory`**，顺序正确，不要改成并行。
  - `beginHideLiveTail()`：回前台第一帧起隐藏尾部直播思考块，`publishTimeline` 只过滤
    **分组投影**（`_entries`），原始 `_timeline` 数据不动；权威页落地 / 3s 兜底即恢复，
    任何 `assistant.delta` / `reasoningDelta` / `tool.call` 到达立刻结束隐藏
    （证明回合真在跑）。切会话 / 断链时窗口作废。
  - `mergeTimelineItems`：`dropFinalized=true`（宿主空闲）时**当场** `filterNot`
    掉 `TimelineReasoning` 且 `seq<0` 的项；运行中 / 向前翻页不动。
- 回归：`core/src/test/kotlin/dsh/rc/core/LiveStepReconcileTest.kt` 新增
  `LiveReasoningReconcileTest` 4 例（空闲摘除 / 流式与已定稿都摘 / 运行中保留 / prepend 保留）。

## 2026-11-12：v1.3.1 对齐 HarmonyOS 版（真机验收驱动的四处修正）

HarmonyOS 版改完后同步到这里，**wire 与 UI 口径两端必须一致**：

1. **Goal 行对齐桌面 GoalBar**（`ui/GoalTodoPanel.kt` `GoalBar`）：
   `[目标] 状态 轮次 文案… [⏸/▶] [✎] [🗑]`——状态词短（不带「的目标」）、
   操作只用 `IconButton` 图标（Pause/PlayArrow/Edit/Delete，来自 material-icons-extended），
   **删除「完成」按钮**（桌面也没有；协议仍保留 `complete`）。
   状态由 `goalStatusShort(goal, activation)` 判定：`active+armed/未知`→进行中、
   `active+disarmed`→已暂停、`paused`→已暂停、`blocked`→受阻。
2. **目标编辑弹窗不编辑轮次**：`GoalEditorDialog` 只有目标内容，`onConfirm(objective, null)`
   ——轮次由 Agent 控制，手机不提交 `maxGoalRounds`。
3. **唤醒消息触发卡**（契约 §5.3 v1.3.1）：`ChatMessage.trigger` / `TimelineMessage.trigger`
   （`Store.mergeHistory` 的 fresh 与 `prior.copy` 都要带 `trigger`）；
   `TimelineList` 在 `item.trigger.isNotEmpty()` 时画触发卡胶囊（`triggerLabel()` 用桌面
   `message.trigger.*` 同词条），**不画气泡、不显示注入的原始正文**。
4. **任务清单没数据整行隐藏**：`TodoCard` 只在 `todoVisibility(state) == LIST` 渲染
   （`HIDDEN`/`EMPTY` 都不画空行；纯函数语义不变）。

回归：`./gradlew :core:test`（`CoreApiContractTest` 新增 trigger 默认值与
「Todo 无数据时 UI 不可见」两例，共 121 例 0 失败）+ `:app:assembleDebug`。

## 2026-11-26：版本号单一事实源（v1.3.6，协议不变）

**App 版本号不许手写**——事实源 = 仓库根 `plugin/package.json` 的 `version`
（发版流水线强制它与 git 标签一致）。

- `app/build.gradle.kts` 在**配置期直接读**事实源推导
  `versionCode = major*1000000 + minor*1000 + patch` / `versionName` → **永不漂移**。
  （以前写死 `versionCode = 3` / `versionName = "1.3.4"` → 仓库发到 1.3.5 了
  Release 里的 APK 内部还写着 1.3.4，而 release 只校验 relay/plugin 两个 npm 包 →
  漏 bump 不会失败，**已踩坑**。）
- 校验漂移：`node tools/sync-app-versions.mjs --check`（挂在 CI 的 `app-versions` job
  与 release workflow 的版本一致性门禁之后 → 漂移即流水线红）。
- HarmonyOS 版（`app/AppScope/app.json5`）是静态 JSON5（构建期无法注入）→
  由同一个脚本写入；Android 不用改文件。
- 改了版本号后要做的三件事：bump `plugin/package.json` + `relay/package.json` →
  跑 `node tools/sync-app-versions.mjs` → 补 CHANGELOG 的 `## [版本]` 段落。

## 2026-11-24：会话详情页消息列表支持复制（协议不变，对齐 HarmonyOS 版）

用户反馈「消息列表中的内容不支持复制，十分不方便」。此前 Android 端**没有任何复制能力**
（全仓库无 SelectionContainer / 剪贴板 / 长按菜单）。本次只改
`app/src/main/kotlin/dsh/rc/pocket/ui/TimelineList.kt`（core 不动）：

1. **文本选区复制**：用户气泡 `Text`、助手正文 `MarkdownText`、`ReasoningCard` 展开态
   `MarkdownText`、`StepCard` 的 arguments / resultText / errorText 各包一层
   `SelectionContainer`（`androidx.compose.foundation.text.selection`）→ 长按出系统选区 + 复制条。
   **只包文本本身**，不把整个气泡容器（图片 / 文件卡 / 点击逻辑）包进去。
2. **整条消息一键复制**：时间戳行由裸 `Text(clockTime)` 改为 `Row`（时间 + `CopyMessageButton`）。
   按钮 = 22dp 触控区里 14dp `Icons.Default.ContentCopy`（material-icons-extended），
   点击 `LocalClipboardManager.current.setText(AnnotatedString(text))` + Toast「已复制」；
   仅 `item.text` 非空时显示；助手复制的是 **markdown 原文**（与桌面端「复制消息」同口径）。
3. **为什么不用长按手势做整条复制**：`SelectionContainer` 已消费长按做选区，
   再叠 `combinedClickable` / `onLongClick` 会互相抢手势 → 整条复制走独立小按钮。

触发卡 / 图片缩略图 / 文件卡 / 过程组折叠与贴底跟随逻辑均未动；Compose BOM（1.7.6）与
markdown 库版本（≤0.33.0）未动。

回归：`./gradlew :core:test`（124 例 0 失败，需 `--rerun-tasks --no-build-cache` 防
UP-TO-DATE/FROM-CACHE 假通过）+ `:app:assembleDebug` + `python tools/scan-kotlin-comments.py .`（0 issues）。
**真机待验**：长按各文本能否拉出系统选区条并复制、复制按钮剪贴板内容与 Toast。

## 2026-12-25：v1.4.0 Web 隧道 Phase 2 core（WebTunnel + LoopbackProxy，契约 §4 / §5.15）

**范围**：只改 `app-android/core`（纯 JVM、无 `android.*`）与 `app-android/CORE_API.md` / 本文件；未动 `app/`、
`plugin/`、`relay/`、`e2e/`、`docs/PROTOCOL.md`；不 bump 版本、不提交、不发版。公开 API 签名以
[CORE_API.md](CORE_API.md) §4 为准（UI 照它接线）。

### 新文件 / 改动

- `core/.../Link.kt`（扩展，既有调用点零改动）：`relayCaps: StateFlow<Set<String>>`（`welcome.caps`，断线/重连/stop 清空）；
  `request(..., volatile=false)` 与 `sendMessage(type, payload, volatile=false)`（无回包 fire-and-forget；共用 `sendLock`
  保序：seq → 加密 → send；AAD 不变；仅 `volatile=true` 时中继帧顶层加 `"volatile": true`）；
  `addMessageListener/removeMessageListener`（入站原文，先于 result/事件分发，异常不影响 Store 去重与分发）；
  `addResetListener/removeResetListener` + `generation`（连接代次失效：restart/connect/断线/stop/peer-left/终局错误）；
  `LinkException(message, code, detail)` 保留宿主 `{code, message}`；`Protocol.kt` 加 v1.4.0 常量与
  `CLIENT_FEATURES += "web-tunnel-v1"`。
- `core/.../WebTunnel.kt`：隧道客户端（`openSession` / `closeSession` / `openStream` / `TunnelStream` / `WebTunnelLimits` /
  `WebTunnelSession` / `TunnelEvent` / `TunnelAbortReason` / `WebTunnelUnavailable`）。测试缝：internal 构造器接收
  `WebTunnelTransport`（内存假链路）；生产只用 `WebTunnel(link, stallMs=15000)`。
- `core/.../LoopbackProxy.kt`：回环代理（`start`/`stop`/`stats`/`baseUrl`/`unavailable`/`LoopbackStats`）。
- 测试：`TunnelTestSupport.kt`（FakeTransport / FakeHost / RawBrowser）、`WebTunnelTest.kt`（35 例）、
  `LoopbackProxyTest.kt`（40 例）、`WebTunnelIntegrationTest.kt`（1 例，spawn `node e2e/tunnel-host-harness.mjs --json`；
  harness 不存在时 `Assume` 跳过）。集成用例每次使用 harness 随机生成的合法 base32 channel，不读真实配置、不占真实 channel；
  只按自己 spawn 的 child handle 关闭（关 stdin → 等退出 → 兜底 destroy）。

### 约定与坑（实现口径，改代码前先读）

- **volatile 门控（§4 / §5.15.1）**：`relayCaps` 不含 `"volatile"` → `openSession()` **直接**抛
  `WebTunnelUnavailableException("relay-no-volatile")`、`unavailable` 置该原因、**不发任何帧**；含 volatile →
  `web.session` 请求与全部 `tunnel.*` 帧标 volatile；运行期 caps 清空则帧退回普通帧。
- **`web-unavailable` 六种 message**：`no-webserver` / `no-connection` / `disabled` / `no-auth-provider` / `not-ready` /
  `relay-no-volatile`（后两者可重试/本地判定）。UI 收到后隐藏网页入口并回落原生 UI；入口按链路代次重新判定。
  `limits` 的 8 个字段**全部来自回包**，缺字段即 malformed（不写死常量）。
- **流控**：每流每方向 `windowBytes`（已发未归还）；跨流 `maxInFlightBytes`；多流轮转（轮转给每条有余量的流发一块
  ≤ `chunkBytes`；`pump` 会把块切小以填满窗口）。**credit 只在消费方 `markDelivered(n)`（字节已交给目标 socket）后累计
  ≥ `max(1, ceil(windowBytes/2))` 才发**，不能收到 Data 就回 credit。
- **全局在途释放必须重新 pump**：流 eof / 宿主 abort / 本地 abort / 停滞中止后释放的 `globalInFlight` 若不立刻
  `pumpLocked()`，被全局额度挡住的其它流会饿死（有回归用例 `stream finishing or stalling releases global budget...`）。
- **停滞检测计时**：`stallMs` 从「窗口变满（`sendOutstanding ≥ windowBytes`）」与「最近一次入站帧」两者**较晚**时刻起算
  （`TunnelStream.stallSince`）。不能拿建流/上次入站时间当起点——流可能先在全局额度/排队上等了很久，窗口刚满就被误杀。
  任意入站 `credit`/`data`/`eof`/`abort` 重置期限；窗口不再满即取消。`client-stall` 中止发
  `tunnel.abort{reason:"client-stall"}`。
- **http 无进展兜底 `client-idle`（§5.15.4 / §5.15.6，2026-12-25 契约补订，**双向**）**：宿主 reset 不向在途流发消息，所以
  每条 **http** 流从建流起按会话 `limits.httpIdleMs`（**来自回包，不写死**）计时；该时间内既没有任何入站帧
  （`credit`/`data`/`eof`/`abort`），本流也没有出站进展（`tunnel.head` 已发 / `pumpLocked` 又发出一块 `tunnel.data`）
  → `failStream` 发 `tunnel.abort{reason:"client-idle"}` 并销毁该流
  （`TunnelAbortReason.CLIENT_IDLE`；`TunnelStream.idleFuture` 在 finish/fail/重置时取消）。
  入站帧（`touchInboundLocked` 同时重排 stall 与 idle；`onCreditLocked` 先 touch 再校验 bytes）与出站进展
  （`streamSendHead` 成功后、`pumpLocked` 每次 `sendMessage(tunnel.data)` 成功后写 `TunnelStream.lastOutboundAt` 并重排 idle）
  都重置计时；idle 期限以 `max(lastInboundAt, lastOutboundAt)` 为基准（不能用建流时间：慢速上传期间只有出站进展，
  宿主会续期，客户端不得因收不到 credit 误杀健康流）。
  **`ws` 流不设这个兜底**；它与 `client-stall` 独立（stall 只在窗口耗尽时计时，idle 不看窗口）。
  与 `unknown-stream` 不冲突：收到 `unknown-stream` 即结束并取消 idle，不会再发 `client-idle`。
  代理侧：未回头部 → 502；已回头部 body 中途 → 直接断浏览器连接；`stats().aborts["client-idle"]` 计数。
- **http 流不发 `tunnel.eof`（§5.15.2 补订，阻塞级）**：`WebTunnel.streamEof` 只对 `ws` 流发 `tunnel.eof`，对 `http` 流是 no-op；
  `LoopbackProxy.pumpWebSocket` 的浏览器读取线程仅在 `stream.kind == "ws"` 时 `eof()`，否则 `abort(CLIENT_ABORT)`。
  `http` 请求体由 Content-Length / chunked 定界；浏览器在请求体未发完时关闭 → `abort(client-abort)`（`BrowserClosedException`
  或 IOException）；流已结束则 abort 是 no-op。任何代码路径都不得对 `http` 流发 `tunnel.eof`（有回归用例钉死）。
- **seq 完整性**：入站 `seq` 必须是 JSON 整数（字符串/小数都算非整数）且严格 = `recvSeq+1`；否则立即
  `tunnel.abort{reason:"seq-gap"}` 并销毁该流（先入队的 Data 仍可取，随后是 `Abort("seq-gap")`）。
- **响应头只允许三处改动（§5.15.6）**：① 删 `Set-Cookie` / `Set-Cookie2`；② 指向 `session.origin` 的绝对 `Location`
  改写成 `http://127.0.0.1:<proxyPort>/<prefix>/<原路径+query+fragment>`（其它 origin / 相对 URL 不动）；
  ③ 无 `Content-Length` 且无 `Transfer-Encoding` 且非 `HEAD`/`101` → 补（或替换为）`Connection: close`，eof 后关浏览器连接。
  **不得**改 `Content-Length`/`Transfer-Encoding`/`Content-Encoding`，不重新分帧。响应头之前 abort → 502；
  body 中途 abort → 直接断浏览器连接。
- **401 重放**：拆全部流（`tunnel.abort{client-reset}`）+ 重新 `web.session` 一次（并发 401 用 `sessionEpoch` 去重只开一次）
  + 重放同 head + 同原始 body；仍 401 → `unavailable = "unauthorized"` 并停代理。重放缓冲阈值
  **256 KiB（`REPLAY_BUFFER_LIMIT`，含原样 chunked 原始字节）**。`401` / `unknown-stream` 到达时请求体尚未收完：
  `forwardRequestBody` 捕获 `TunnelStreamClosedException` 后**停止向旧流转发**，但继续从浏览器读完剩余请求体并写入 TeeBuffer
  （返回 `BodyOutcome.STREAM_CLOSED`），随后 `readResponseHead` 读已排队事件 → 走 401/unknown-stream 恢复并重放完整 body；
  捕获超限（`!tee.replayable`）或浏览器中途关闭 → 回 502。重放时不再从浏览器读，直接发 TeeBuffer 里的原始字节
  （`bytesUp` 在从浏览器读入时计一次，重放不重复计）。
- **`unknown-stream` 会话恢复**：宿主 `reset()`（如 harness `/rotate-auth`、会话空闲关闭）后插件不保留会话，新流的
  `tunnel.open` 会收到 `tunnel.abort{reason:"unknown-stream"}`（**不是 401**）→ 代理同样视为会话失效：刷新
  `web.session` 一次 + 重放该请求（仅一次；再失败/不可重放回 502）。
  **已知边界（updated）**：宿主 `reset()` 不发流级消息（§5.15.5），reset 时**仍在途的旧 http 流**由上面的
  `client-idle` 兜底（最长 `limits.httpIdleMs` 后 abort `client-idle` → 502/断连）；**旧 ws 流**按契约没有空闲兜底，
  只能等浏览器/连接自身断开。之后新开的流会收到 `unknown-stream` 并被恢复。
- **会话恢复窗口期（Node `authTask` 语义，2026-12-25 审查修复）**：`recoveryLock/recoveryCondition/recoveryActive`
  保证同一时刻只有一个 `web.session` 重开；恢复进行中（session 已置空、`web.session` 在途）新请求经
  `awaitSessionForRequest()` 排队等待（等待者计入 `queueLimit`，超出 503），不会立刻 502；`maxStreams` 队列中被唤醒的
  请求同样在 `openStreamForRequest()` 里等会话并核对 `sessionEpoch`/session 对象一致性（并发恢复竞态自动重试）。
  重开失败：`WebTunnelUnavailableException.reason`（六种之一）或 `REAUTH_FAILED`（"reauth-failed"，超时/malformed/其它异常）
  写入 `proxy.unavailable`，触发请求回 502，随后 `stop()`；仍 401 → `unauthorized` + stop（不变）；重放后再次 unknown-stream
  按普通 abort 回 502（不循环、不重开）。
- **响应头逐字节（审查修复）**：`buildClientResponseHead` / `parseStatusCode` 全部 ISO-8859-1 字节往返（非 UTF-8 头字节不替换为
  U+FFFD；合法 UTF-8 头值逐字节保留）；删 `Set-Cookie`/`Set-Cookie2` 时必须连带删除其 obs-fold 续行（以 SP/HTAB 开头；
  其它头的续行原样保留）；原响应已带 `Connection: close` token 时逐字保留不重复补；需要兜底时去掉旧 Connection（含续行）再补一条。
- **interim 1xx（审查修复）**：`readResponseHead(stream, output)` 对 `100 Continue` / `103 Early Hints` 等（101 除外）把原始头
  字节原样写给浏览器（不改写、不补 Connection: close，计入 bytesDown 并 markDelivered），继续解析下一个响应头直到终态；
  `consumedSinceMark` 只累计尚未交给浏览器的字节，供终态头/body 的 markDelivered 使用。响应头逐行校验（非续行必须有冒号）
  失败 → abort + 502。
- **limits 严格解析（审查修复）**：`WebTunnelLimits.fromJson` 只接受 JSON 整数（`JsonPrimitive && !isString` + `longOrNull`）：
  `chunkBytes/windowBytes/maxInFlightBytes/maxStreams/maxHeadBytes` ∈ `1..Int.MAX_VALUE`，超时三项 ∈ `0..Long.MAX_VALUE`；
  字符串 `"262144"`、小数 `262144.9`、溢出 `4294967297`、负数、boolean、缺字段全部 malformed。
- **markDelivered 夹取（审查修复）**：`deliveredPending += min(bytes, recvPending)`，消费方多报不会多发 `tunnel.credit`。
- **`rejectedPaths` 口径**：去重、再次出现移到最新、最多 16 条（按最近出现顺序）；`gateRejected` 含 404 与 400，且两个分支都
  记 `rejectedPaths`（只到 `?` 之前，绝不记 query/头/body/bearer）。
- **gate**：只绑 `127.0.0.1:0`；要求恰好一个 `Host: 127.0.0.1:<port>` 且路径匹配 `/<prefix>/`（`/<prefix>` 视为 `/`）；
  `CONNECT`（**大小写不敏感**）/ Host 不符 / 无前缀 / `//` 开头（含绝对形式归一化后、剥前缀后）→ **404**；
  畸形请求头（缺冒号 / obs-fold / 非法头名 / 冲突或非数字 Content-Length / 畸形请求行 / 超长头 431）与非 chunked 的
  `Transfer-Encoding`（chunked 必须是最后一个/唯一编码，`gzip, chunked` 允许，`gzip` / `chunked, gzip` 拒绝）→ **400**；
  **被拒不转发、不开流、不计 `requests`**（`requests` 在 `prepareRequest` 成功后才递增）。
  所有拒绝（handleConnection 的畸形头/超长头、gateRequest、processRequest 的 prepareRequest 400/431）都 `gateRejected++`
  并把路径（`rejectedPathOf`/`recordRejectedPathFromRawHead`：绝对形式归一化为 pathname、截到 `?` 之前、过滤控制字符、
  200 字符上限）记入 `rejectedPaths`；完全无法解析出含 `/` 的请求行则只计 `gateRejected`。
  `stats().rejectedPaths` 是被拒路径的小环形缓冲（最多 16 条、去重、再次出现移到最新、**只到 `?` 之前**、
  截断 200 字符），用于真机诊断 DSH Web 壳是否发根绝对路径请求——**绝不**记 query/头/body/bearer。
  `gateRejected` 计数含 404 与 400。
- **maxStreams 排队**：本地名额（按当前会话 `limits.maxStreams`）满 → 请求线程排队（`stats().queued`），不向宿主硬开流；
  排队数达到 `queueLimit`（默认 32）→ 立即 503；流结束释放名额。
- **请求体**：chunked 逐字节原样（块大小行/扩展、数据、CRLF、结束块、trailer 都不重编码）流式转发；Content-Length 原样；
  头行保持浏览器原始顺序与大小写（只改请求行目标并规范为 HTTP/1.1）。`Expect: 100-continue` 未处理（WebView fetch 不发）。
  宿主提前结束流时停止转发但继续读完浏览器请求体捕获（见 401 重放）；`http` 流从不发 `tunnel.eof`。
- **生命周期 / `stop()`**：`closeSession()` 发 `web.close`（volatile）→ 本地销毁全部流（不发 per-stream abort）。
  `proxy.stop()`（幂等）= 拆全部流 + 发 `web.close` + 关 ServerSocket 与全部浏览器连接；旧端口后续连接失败。
  链路断/重连/stop/peer-left → `WebTunnel` 清会话、销毁流（不发消息）并回调 `addResetListener`；代理随后自动停止监听并关
  浏览器连接，UI 需在重连后重新 `openSession()` + `start()`（新前缀/端口，旧连接显示「连接已断开」）。
- **Secret 不进日志/统计**：bearer 只在 `WebTunnelSession.auth`（不要在日志打印）；stats 只有计数、reason、流 id、被拒路径；
  测试断言 `rejectedPaths` 不含 bearer/query。
- **Kotlin 块注释嵌套**：新文件已避开 `/*`、`*/`（注释正文里别写通配路径如 `image/*`）；改完仍要跑
  `python tools/scan-kotlin-comments.py .`（0 issues）。
- **测试进程安全**：`WebTunnelIntegrationTest` 只 spawn `node e2e/tunnel-host-harness.mjs --json` 这一个 child，
  结束时关 stdin（harness 约定 stdin EOF 退出）等待退出，超时才 `destroy()`/`destroyForcibly()` 自己的 child；
  禁止按端口/进程名强杀。

### 验收（2026-12-25 实际执行）

```bash
cd app-android
export JAVA_HOME="D:/Application/JetBrains/Toolbox/Android Studio 2/jbr"
export ANDROID_HOME="C:/Users/wwhby/AppData/Local/Android/Sdk"
./gradlew :core:clean :core:test --rerun-tasks --no-build-cache   # 全量 200 例 / 0 失败 / 0 跳过
# 测试类：WebTunnelTest 35、LoopbackProxyTest 40、WebTunnelIntegrationTest 1（harness 已存在，真跑）
python tools/scan-kotlin-comments.py .             # issues: 0
```

## 2026-12-25：v1.4.0 Web 隧道 Phase 2 **Android UI**（WebRemoteScreen + 首页入口，契约 §4 / §5.15.6 / §5.15.7）

**范围**：只改 `app-android/app`（`ui/WebRemoteScreen.kt` 新增、`vm/PocketViewModel.kt`、`ui/SessionsScreen.kt`、
`MainActivity.kt`）与本文件；`core/` 未改；不 bump 版本、不提交、不发版。core 公开 API 以 [CORE_API.md](CORE_API.md) §4 为准。
**不安装/启动模拟器或真机**——以下只有构建级验证，真机行为见「真机待验」。

### 新文件 / 改动与职责

| 文件 | 改动 | 职责 |
|---|---|---|
| `app/src/main/kotlin/dsh/rc/pocket/ui/WebRemoteScreen.kt` | 新增 | Compose `AndroidView` 承载 `WebView`（实例只创建一次、URL 变化才 `loadUrl`）；状态机 UI（加载 / 失败 / 断开 / 重试）；`BackHandler` 先 `canGoBack()→goBack()` 否则退出；`WebRemoteClient` / `WebRemoteChromeClient`；安全设置 |
| `app/src/main/kotlin/dsh/rc/pocket/vm/PocketViewModel.kt` | 新增「v1.4.0 网页遥控」段 + import + `onCleared` | VM 层持有 `WebTunnel` / `LoopbackProxy`（只在页面前台会话期间存在）；`webRemoteState` / `webPageError` / `webPageLoading` / `webRemoteEntryVisible` StateFlow；`webRemoteOnForeground/OnBackground/Retry/Leave`；安全统计日志；WebView 回调入口 |
| `app/src/main/kotlin/dsh/rc/pocket/ui/SessionsScreen.kt` | 顶栏 + `onOpenWebRemote` 参数 | 链路在线且本代次未判不可用时显示「网页遥控」胶囊；不可用隐藏 + Snackbar 一次性提示原因 + 回落原生 UI |
| `app/src/main/kotlin/dsh/rc/pocket/MainActivity.kt` | `Routes.WEB_REMOTE` + NavHost 路由 | 首页入口 → `WebRemoteScreen(vm, onExit = popBackStack)` |

### 状态机口径（`WebRemoteState`，`StateFlow` + `collectAsState`）

```
Idle → Starting（openSession + proxy.start）→ Ready(url)（WebView loadUrl）
     ├─ web-unavailable 六种 / proxy.unavailable=="unauthorized" → Failed(reason)（原因 + 「返回原生界面」；入口隐藏）
     ├─ 其它启动失败（超时 / 本机代理启动失败）→ Failed(reason)（原因 + 「重试」/「返回原生界面」）
     └─ 链路 reset / 退后台 → Disconnected（「连接已断开」+「重试」）
```
- 只有 `WebTunnel.openSession()` 成功且 `LoopbackProxy.start()` 成功才进入 `Ready`；`Ready.url` 是
  `proxy.baseUrl`（`http://127.0.0.1:<port>/<prefix>/`），只在内存与 WebView 之间传递，**不写日志**。
- 控制命令走**单消费者 Channel**（`WebCmd`: FOREGROUND / RETRY / BACKGROUND / LEAVE），保证「先停旧（web.close）
  再开新（web.session）」——旧代理的 `web.close` 不会误关新会话；所有阻塞操作（`proxy.start/stop`、`tunnel.dispose`）
  在 `Dispatchers.IO` / `NonCancellable + IO` 执行。
- 运行期 `tunnel.unavailable` / `proxy.unavailable` 用子协程 `collect`：非空即 `markWebUnavailable(reason)` →
  `Failed(reason)` + 记录到**本链路代次** + 一次性 `notify("网页遥控不可用：…（reason）")`。
- **非** web-unavailable 的失败（如超时）允许页面内「重试」；不可用原因只给「返回原生界面」（入口按代次重新判定）。

### 首页入口可见性规则（`webRemoteEntryVisible`）

`linkState == ONLINE && link.relayCaps 含 "volatile" && !(unavailableReason != null && unavailableGen == link.generation)`
- 不可用原因记录在 `_webUnavailableGen/_webUnavailableReason`；**链路重置后 `link.generation` 递增，旧代次标记自然不再命中**
  → 换连接 / 重连后允许再次尝试（`peer-left` 不递增代次，故保留本代次判定）。
- 不可用（六种 `web-unavailable` 或 `unauthorized`）→ 隐藏入口；原因经现有 `vm.messages` Channel 在首页 Snackbar
  一次性提示（在 WebRemoteScreen 失败后返回首页时仍会补收）；原生 UI 始终兜底。
- 旧中继（caps 无 volatile）也直接隐藏入口（`openSession` 本来也会抛 `relay-no-volatile`、不发帧）。

### 前后台生命周期（契约 §5.15.6「仅前台运行」）

`WebRemoteScreen` 用 `LocalLifecycleOwner`（NavBackStackEntry）+ `LifecycleEventObserver`：
- **ON_START / 首次进入已 STARTED** → `vm.webRemoteOnForeground()`：`openSession()` → `LoopbackProxy.start()` →
  `Ready(proxy.baseUrl)` → `loadUrl`（每次都是**新端口 + 新随机前缀**，旧连接一律视为已死）。
- **ON_STOP（切后台或离开页面）** → `vm.webRemoteOnBackground()`：`proxy.stop()`（拆全部流 + `web.close` + 关连接/监听）
  + `tunnel.closeSession()` + `tunnel.dispose()`（摘链路监听、停定时线程），页面置 `Disconnected`，清 `pageError/loading`。
- **onDispose（离开页面）** → `vm.webRemoteLeave()`：同上并置 `Idle`；`DisposableEffect` 移除 lifecycle observer 并
  `WebView.destroy()`。`PocketViewModel.onCleared()` 再做一次同步兜底（停代理/释放隧道）。
- **`tunnel.addResetListener`**（每个 `WebTunnel` 实例注册 `webUiResetListener`，失败/停止/离开时摘掉）：链路断开 / 重连 /
  配对轮换 → 立即 `Disconnected`（core 已自动停代理），记 `web-remote reset: reason=…`；重连后由下次前台回调或「重试」重新开会话。
- 幂等：重复 FOREGROUND（addObserver 同步 + 显式补一次）在 `Starting/Ready` 时忽略。

### WebView 安全设置清单（契约 §5.15.7）

- `WebView.setWebContentsDebuggingEnabled(false)`：在创建 WebView **之前**调用（factory 内）。
- **不注入任何 JS 桥**：没有 `addJavascriptInterface` 调用。
- `allowFileAccess=false`、`allowContentAccess=false`、`allowFileAccessFromFileURLs=false`、
  `allowUniversalAccessFromFileURLs=false`、`mixedContentMode=MIXED_CONTENT_NEVER_ALLOW`。
- 只开 `javaScriptEnabled=true` + `domStorageEnabled=true`；`javaScriptCanOpenWindowsAutomatically=false`、
  `setSupportMultipleWindows(false)`、`setGeolocationEnabled(false)`；不启用 database。
- `shouldOverrideUrlLoading`：只允许 `http://127.0.0.1:<proxyPort>/<prefix>/…`（`isAllowedWebRemoteUrl`：scheme=http、
  host 恰为 `127.0.0.1`、port == 当前代理端口、encodedPath 以 `/<prefix>/` 开头或等于 `/<prefix>`）；其它一律返回 `true`
  拦截（不导航、不外跳），只记 `web-remote blocked navigation: count=N kind=<loopback-other|external-http|scheme=…|empty>`
  ——**不含 URL/path/query**。
- **额外加固**：`shouldInterceptRequest` 对非回环代理的 `http(s)` 子资源直接回 403 空响应（只记类别/计数，不记 URL）；
  非 http(s)（`data:`/`blob:` 等）不拦截。
- `onReceivedError` / `onReceivedHttpError`：只记错误类别（`webErrorCategory`）或 HTTP 状态码；主帧失败（HTTP ≥400）→
  `webPageError="net-<类别>" / "http-<状态码>"` → 页面覆盖层「页面加载失败」+「重新加载」+「返回原生界面」；
  子资源只记一行类别/状态码。
- `BackHandler`（及顶栏返回）：`state is Ready && webView.canGoBack()` → `goBack()`，否则 `onExit()` 返回原生。
- 不在 UI 层拼 `tunnel.*` JSON、不接触 bearer；UI 只调 core API。

### console 日志口径（`WebChromeClient.onConsoleMessage`）

- **只**在 `ConsoleMessage.MessageLevel.ERROR` / `WARNING` 级别记日志：`web-remote console <ERROR|WARNING>: <消息>`；
  其它级别不记。消息先单行化并兜底脱敏 `Bearer …` / `X-DSH-Pocket-Auth…` 形态，再**截断到 200 字符**；不记 sourceId / 行号
  （可能含回环 URL 与前缀）。**返回 `true`** 阻止系统默认把完整消息/sourceId 打进 logcat。
- **页面 console 可能含用户内容**：日志里**不得**出现 bearer、请求头原文、请求体、响应体、query——新增日志一律遵守此口径。

### 可观测性日志（Lead 端到端诊断 DSH Web 壳是否发根绝对路径请求；Logcat tag `DSHPocket`）

- 固定格式（只在当前有代理时输出；`rejectedPaths` 来自 core，只到 `?` 之前，UI 再过滤为可打印单行、≤200 字符）：
  `web-remote stats: requests=… gateRejected=… replays=… aborts={reason:count,…} bytesUp=… bytesDown=… activeStreams=… queued=… activeConnections=… rejectedPaths=[…]`
  （不预留/不输出 core 没有的 `responses` / `wsUpgrades` 字段；`aborts` 为空记 `-`；`rejectedPaths` 为空记 `-`）。
- 触发点：**首次主文档加载成功**（`onPageFinished` 且无主文档错误，只记一次直到下次启动/失败）、**页面加载失败**、
  **重试**（消费者停旧前）、**重开会话 / Ready**、退后台停止、离开页面、启动失败。
- 另记：`web-remote reset: reason=…`（tunnel reset listener）、`web-remote tunnel unavailable: reason=…`、
  `web-remote proxy unavailable: reason=…`、`web-remote unavailable: reason=…`（只记经 `logToken` 脱敏的原因串）。
- **绝不**记 bearer、请求头原文、请求体、响应体、query、代理 port/prefix/baseUrl。

### 已知边界（与契约 / core 对齐，不改契约）

- **宿主 reset 时在途旧流不会立刻收到通知**：宿主 `web.session`/`web.close` 重置不发流级消息；新开的流收到
  `unknown-stream` 会被代理按「刷新一次会话 + 重放」兜底；在途 http 流由 core 的 `client-idle`（`httpIdleMs`）兜底，
  旧 `ws` 流无空闲兜底，等浏览器/连接断开。
- **401 重放会拆掉全部并发流**（含其它并发请求，契约 §5.15.6 要求）→ 其它请求收到 502/断开，由页面重试；
  重放后仍 401 → `proxy.unavailable="unauthorized"` → `Failed("unauthorized")`、隐藏入口、回落原生 UI。
- **退后台/离开时若 `openSession` 尚在途**：取消协程后若宿主已建立会话但响应未回，`web.close` 无法对应发出
  （`WebTunnel.closeSession` 此时 `_session == null`），宿主侧会话要等下次 `web.session` 或空闲 10 分钟自动关闭
  （与 HarmonyOS 版同一边界；插件对审批/提问是 fail-open，不会阻塞桌面）。
- **`onConsoleMessage` 返回 true**：系统默认的 `chromium: [INFO:CONSOLE]` 日志被抑制，只保留本 App 的截断日志；
  排查页面问题时也不要临时放宽为记录完整 console 文本/sourceId（可能含用户内容与回环前缀）。
- `shouldInterceptRequest` 的跨域子资源 403 属额外加固：若 DSH Web 壳引用外网 CDN 资源会缺资源（同源页面不受影响）。

### 验收（2026-12-25 实际执行）

```bash
cd app-android
export JAVA_HOME="D:/Application/JetBrains/Toolbox/Android Studio 2/jbr"
export ANDROID_HOME="C:/Users/wwhby/AppData/Local/Android/Sdk"
./gradlew :app:assembleDebug --console=plain          # BUILD SUCCESSFUL
./gradlew :core:clean :core:test --rerun-tasks --no-build-cache --console=plain
# 全量 175 例 / 0 失败 / 0 错误 / 0 跳过（XML 汇总；core 子代理已把 core 扩到 175 例，任务书 165 为此前基线）
python tools/scan-kotlin-comments.py .                # issues: 0
```

**子代理阶段只做构建级验证**（按约束未启动模拟器/真机）；**设备端到端由 Lead 补做**，见下一节。

### 设备验收与两个新坑（2026-12-25，Lead，模拟器 `dshrc_smoke`）

环境：Android 16 模拟器（AVD `dshrc_smoke`，dpr 2.625，屏 412×915，WebView 133.0.6943.137）+
隔离的临时宿主（`node e2e/device-live-host.mjs --json --relay-port 18788`）+ `adb reverse tcp:18788 tcp:18788`。
**装的是仓库正式 APK**（不是调试副本）。已实测：

- DSH Web 壳完整渲染（`100vh`=786、`#root` 412×786、1288 个节点中 516 个可见）；
  `web-remote stats: requests=21 gateRejected=0 replays=0 aborts={-} bytesUp=3521 bytesDown=3.4MB
  rejectedPaths=[-]`；WS 升级直穿（`[connection] connection lost, retry #N` 是页面自己的重连日志）。
- 输入并发送 prompt → `api/session/prompt` 回 `{"ok":true,"value":{"accepted":true}}`，会话页正常渲染
  （模型步因临时宿主没有可用 key 报 `API key is invalid / AUTH`，属环境）。
- 退后台拆流（`requests=0 … activeStreams=0`）→ 回前台新会话重载 → 返回键回原生列表。

#### 坑 1：WebView 直接挂在 Compose `AndroidView` 下 → 主框架布局视口高度 = 0 → 白屏

- **症状**：隧道链路完全正常（21 请求全 200、≈3.4MB、`gateRejected=0`），但 `html` / `body` / `#root`
  高度都是 0，页面塌成白屏。
- **已证事实**（CDP + 临时调试副本）：不是 DSH 壳的 CSS——同一 WebView 里 `document.write` 的极简文档
  同样 `100vh`=0、`html,body{height:100%}`=0、`matchMedia('(min-height: 1px)')`=false；
  而 `window.innerHeight` / `clientHeight`（786）、`position:fixed; inset:0`、**iframe 内的 vh** 都正常
  → 只有**主框架的初始包含块高度**为 0。`Page.getLayoutMetrics` 的 cssLayoutViewport 正常（412×786），
  `Emulation.setDeviceMetricsOverride` 无效；`useWideViewPort` / `loadWithOverviewMode` / `layoutAlgorithm=NORMAL` /
  GONE→VISIBLE / `requestLayout` / 尺寸抖动 / 消费 `WindowInsets` 全部无效。
- **对照实验**：`setContentView(webView)` 纯 View 宿主 ✅；Compose `AndroidView` 直接承载 WebView ❌；
  `AndroidView` 里先放 `FrameLayout(MATCH_PARENT)` 再放 WebView ✅。两种容器下
  `getGlobalVisibleRect` / `getWindowVisibleDisplayFrame` / `onApplyWindowInsets` 完全一致。
  外部佐证：真机也有同类报告（WebView 把 CSS 视口高度当 0）。
- **修法**（`WebRemoteScreen.kt` 的 `AndroidView` factory）：`WebView.setWebContentsDebuggingEnabled(false)`
  仍必须在创建 WebView **之前**；WebView 建好后包进 `FrameLayout(ctx)`（`MATCH_PARENT`）再作为 factory
  返回值；`DisposableEffect` 里 destroy 前先把 WebView 从父容器摘掉。**别为了「少一层」把它去掉。**

#### 坑 2：回前台重开会话后，返回键会退回已失效的旧会话 URL

- 每次重开会话都是**新端口 + 新随机前缀**，旧 URL 必然失效（`net::ERR_HTTP_RESPONSE_CODE_FAILURE`）。
  WebView 常驻挂载，前进/后退栈里留着旧 URL → 返回键先 `goBack()` 到它。
- **修法**：新 URL `loadUrl` 时置 `clearHistoryOnFinish`，首帧 `onPageFinished` 后 `clearHistory()` 一次
  （`WebRemoteClient` 多带一个 `onPageCommitted` 回调）。**同一会话内**的页面跳转不清栈，返回键仍可逐级后退。

#### 其它记录

- 模拟器 `persist.sys.timezone=GMT` 时 `Intl.DateTimeFormat().resolvedOptions().timeZone` 是 `"+00:00"`，
  DSH 壳发 prompt 会被宿主拒：`session/invalid-time-zone`（`clientTimeZone must be UTC or a valid IANA
  Area/Location name`）。**宿主侧校验、不是本 App 的问题**；验证发送链路时要么用带 IANA 时区的设备，
  要么临时在页面里把 `resolvedOptions()` 的 `timeZone` 改成 `Asia/Shanghai`（本次用后者确认了
  `accepted:true`）。
- 软键盘弹出时 WebView 布局上移，`adb shell input tap` 用旧的按钮坐标会点到键盘上；
  自动化里先收键盘再点，或直接按元素位置换算。
- **仍未覆盖**：401 重放后页面自愈、宿主 `reset()` 后的 `unknown-stream` 恢复（只由 core 单测 /
  `e2e/proxy-test.mjs` 覆盖）；真机。

## 2026-12-28：同步鸿蒙真机三项修复（资源缓存 / 网络状态 / 外观）

HarmonyOS 真机（Mate 70）验证过的三项修复同步到 Android，**口径与契约 §5.15.6 一致**；随 v1.4.0 一同发版（2026-12-28）。

### ① 不可变静态资源缓存（core `WebAssetCache.kt` + `LoopbackProxy.kt` + VM 接线）

- **为什么**：契约要求端口 + 前缀每次随机（§5.15.6）→ WebView 缓存键是完整 URL，永远不命中；壳首屏 5.6MB gzip。
  修法是回环代理侧有界缓存，**不改契约**（端口 / 前缀仍每次随机、仍仅前台运行、浏览器可观察行为不变）。
- **纯 JVM**（无 `android.*`）：`WebAssetCache(storageDir: File? = null, totalCapBytes = 32MiB, perEntryCapBytes = 12MiB, maxEntries = 256)`；
  `lookup / store / clear / stats`；纯规则与记录编解码在 `companion object`（单测直接用）。键 = 配对 channel（宿主身份）+
  剥前缀后的 target（path+query）+ `Accept-Encoding`；**宿主身份为空则禁用**（不拿 port/origin 兜底）。
- **落盘** `<filesDir>/web-asset-cache/`：`<16hex>.bin`（CRC32(key) + DJB2(key) 各 8 hex），记录 magic `DAC1` + version 1 +
  小端定长整数 + UTF-8 key + storedAtMs + immutable + maxAgeSeconds + head + body + payload CRC32（**与鸿蒙 `webassetcache-plan.ts`
  逐字节一致**，Kotlin 侧用固定向量断言）；写 `<final>.tmp` → rename；坏 magic/version/截断/尾随字节/CRC32/文件名 hash 不符即删除；
  **首次 lookup/store 才懒加载**；加载按 storedAtMs 新→旧强制同一上限并删除超限文件；任何 fs 错误**静默降级内存缓存**。
- **接入**（`LoopbackProxy`）：gate + `prepareRequest` 通过后查缓存；命中**不开流、不占 maxStreams 名额、不计 `bytesDown`**
  （`requests` 照常 +1），用缓存的**上游原始响应头**走同一个 `buildClientResponseHead` 回放；只在**完整 eof**（且 flush 成功、
  `Content-Length` 与实收一致）时存；401 / interim 1xx / ws 101 不存；单项超 12MiB 立即放弃捕获（浏览器继续收流）。
  `LoopbackStats` 增 `cacheHits / cacheStores / cacheBytes`（只有计数与字节数）。
- **VM 接线**（`PocketViewModel`）：`webAssetCache` 由 VM 持有（跨页面会话 + 落盘），构造代理时传
  `assetCache = …, hostIdentity = activeRemote.value?.channel?.trim().orEmpty()`；`logWebProxyStats` 输出 `cacheHits/cacheStores/cacheBytes`。
- **实测**（模拟器 `dshrc_smoke`，Android 16，宿主在本机回环）：冷启动 21 请求 / `bytesDown` 3.36MB / 2.78s（`cacheStores=9`）→
  **重启进程后首次** 157KB / 2.16s（`cacheHits=9`）→ 进程内再次进入 157KB / 2.02s。磁盘 9 个 `.bin` 共约 3.2MB。
  （宿主同机回环所以耗时差不大；真机 Wi-Fi 下收益接近鸿蒙的 25s → 1.6s。）

### ② 网络状态以隧道为准（`WebRemoteScreen.kt`）

- 与鸿蒙 `WebRemotePage.ets` 同口径：固定常量脚本 `JS_NET_PROBE`（装一次 online/offline 计数监听，返回 `navigator.onLine|offline 数|online 数`）
  与 `JS_DISPATCH_ONLINE`；`onPageFinished` 后每 2s 轮询，`onPageStarted` / ON_STOP / 离开页面即停；只在 `Ready` 时探测与派发。
- ⚠️ **`evaluateJavascript` 的回调值是 JSON 编码文本**（字符串带外层双引号；无返回值 / 抛错是 `null`）→ 用
  `JSONTokener(raw).nextValue()` 解码后再比较，否则会把 `"false"` 误判成在线（鸿蒙端踩过）。
- 派发条件：首次无条件一次 / 每出现新的 `offline` 事件 / 自报离线按启动窗口 20s（每 2s）+ 之后每 30s 安全网。
  日志只记布尔与计数（`web navigator online=… offlineEvents=… onlineEvents=…` / `web navigator synced online with tunnel reason=…`）。
- **实测**：Android WebView（模拟器）`navigator.onLine` 本来就是 `true`，侧边栏展开（`wide`）时**没有**连接指示器；派发确实送达
  （页面 `online` 事件计数 +1）。这条在 Android 上是兜底。

### ③ 外观（`WebRemoteScreen.kt` / `Theme.kt` / `res/values*/themes.xml`）

- **去掉原生顶栏**（壳自带头部，否则双标题栏）；返回走系统返回键（`BackHandler`：WebView 可后退则 `goBack()`，否则退出页面）。
- **深浅色跟随系统**：DSH 壳靠 `matchMedia('(prefers-color-scheme: dark)')`，WebView 默认恒 light。**不加依赖**：
  API 33+ `WebSettings.setAlgorithmicDarkeningAllowed(isDark)`（需主题声明 `android:isLightTheme`：values=true / values-night=false）；
  API 29–32 `setForceDark(FORCE_DARK_ON/OFF)`；API < 29 恒 light。`isDark = isSystemInDarkTheme()`，变化时在 `AndroidView(update)` 重新应用
  （不重建 WebView）。本页用 `WindowInsetsControllerCompat` 同步系统栏图标明暗（不改 `MainActivity`）。
- **状态栏色带**：根容器与 WebView 背景用新 token `webShellBg`（浅 `#FFFFFF` / 深 `#151517` = 壳 body 底色；WebView 不再 `TRANSPARENT`）；
  有覆盖层时覆盖层用 `bgBase`。
- **实测**（模拟器 API 36）：`cmd uimode night yes` 后页面**免重载**切到壳深色主题，状态栏区域与页面同色、图标转浅色；浅色下同样无色带、无原生顶栏。

### 门禁与验证（2026-12-28 实际执行）

```bash
cd app-android
export JAVA_HOME="D:/Application/JetBrains/Toolbox/Android Studio 2/jbr"
export ANDROID_HOME="C:/Users/wwhby/AppData/Local/Android/Sdk"
./gradlew :core:test --rerun-tasks --no-build-cache --console=plain   # 227 例 / 0 失败 / 0 错误 / 0 跳过
./gradlew :app:assembleDebug --console=plain                          # BUILD SUCCESSFUL
python tools/scan-kotlin-comments.py .                                # issues: 0
```

- 新增用例：`WebAssetCacheTest` 16 例；`LoopbackProxyTest` 40 → 51 例（缓存命中不开流 / 不计 `bytesDown` / 回放头逐字节一致 /
  不可缓存请求响应不存 / `hostIdentity` 空禁用 / 命中不占名额）。
- 设备端到端：模拟器 `dshrc_smoke`（无窗口）+ `node e2e/device-live-host.mjs --json --relay-port 18788` + 新建远程档案
  （`ws://10.0.2.2:18788`，或 `ws://127.0.0.1:18788` + `adb reverse`）。配对表单可用 `adb shell input text` 逐字段输入 + `KEYCODE_TAB` 跳字段
  （本次实测能进 Compose state），点远程行即激活并重连。debug 包 applicationId 是 `dsh.rc.pocket.debug`。
- **未覆盖**：Android 真机；API 29–32 的 `setForceDark` 分支（只跑了 API 36）；同 key 替换写盘（rename 覆盖既有文件）未触发；冷加载写盘约 3.2MB 的卡顿未量化。

### 清理注意

- `device-live-host.mjs` 被 `job_kill` 结束后，它自己 spawn 的**中继与临时 DSH 子进程会留下**（脚本的 SIGTERM 清理没跑到）：
  按脚本打印的 `relay pid=…` / `dsh pid=…` 逐个核验命令行后停掉，并删除脚本打印的 `dshHome` 临时目录；
  **绝不**按进程名 / 端口批量杀（用户的 DSH 是另一个进程）。模拟器用 `adb -s emulator-5554 emu kill` 正常关机。
