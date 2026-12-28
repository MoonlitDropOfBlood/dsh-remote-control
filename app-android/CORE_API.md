# app-android/core Kotlin API 契约（**两端共同遵守**）

> 本文是 `app-android/core` 模块对外 API 的**契约**。写 core 的人与写 UI 的人**都以此为准**，
> 不要各自另立名字。契约语义源自 `docs/PROTOCOL.md` v1.2.0（唯一事实源）与
> HarmonyOS 版 `app/entry/src/main/ets/model/*`（已验证实现）。

包名：`dsh.rc.core`；模块 `:core`（**纯 JVM，无 Android 依赖**）。

---

## 1. 已有（Lead 已写，勿改）

| 文件 | 内容 |
|---|---|
| `Protocol.kt` | 全部协议常量 + KAT 字面量（`object Protocol`） |
| `Crypto.kt` | `object Crypto`：`deriveKey` / `hmacSha256` / `hkdf` / `helloSig` / `helloSig2` / `aadOf` / `seal` / `open` / `assertKat` / base64url / hex |
| `Models.kt` | 业务数据类（`SessionSummary` / `ChatMessage` / `StepRecord` / `HistoryPage` / `Capabilities` / `ModelSelection` / `ModelOption` / `ImageRef` / `FileRef` / `QueueItem` / `SubagentInfo` / `Question` / `ApprovalRequest` / `QuestionRequest` / `PromptResult` / `CreateResult` / `UploadBegin` / `UploadedAttachment` / `FetchedImage` / `AttachmentCaps` / `DshrcMsg`） |
| `Json.kt` | `DshrcJson`（kotlinx Json）+ `JsonObject` 读取助手（`str` / `bool` / `long` / `int` / `obj` / `arr` / `strList` / `jsonOf` / `mapToJson`） |
| `Link.kt` | `class DshrcLink(scope, httpClient, listener)`：链路 + 握手 + 纪元 + 收发（v1.4.0 增 `relayCaps` / `volatile` / `sendMessage` / `addMessageListener` / `addResetListener`，见 §4.1） |
| `WebTunnel.kt` | **v1.4.0** Web 隧道客户端：`web.session` / 多路 `tunnel.*` 流 / 窗口与轮转 / seq-gap / 停滞检测（见 §4.2） |
| `LoopbackProxy.kt` | **v1.4.0** 回环代理：gate / HTTP keep-alive / WebSocket 直穿 / 响应头三处改动 / 401 重放 / maxStreams 排队（见 §4.3） |

`DshrcLink` 对外 API：

```kotlin
enum class LinkState { IDLE, DERIVING, CONNECTING, HANDSHAKING, ONLINE, RECONNECTING, STOPPED, ERROR }
data class EpochState(val self: Long, val peer: Long, val peerSid: String)
data class LinkConfig(
    val relayUrl: String, val channel: String, val secret: String,
    val relayToken: String = "", val clientName: String, val appVersion: String,
    val epoch: EpochState = EpochState(0, -1, ""),
    val onEpoch: ((EpochState) -> Unit)? = null
)
data class HostInfo(val hostName: String, val dshVersion: String, val pluginVersion: String)
interface LinkListener {
    fun onState(state: LinkState) {}
    fun onEvent(msg: DshrcMsg) {}
    fun onPeers(hostOnline: Boolean, clientOnline: Boolean) {}
    fun onHello(info: HostInfo) {}
    fun onLog(line: String) {}
}
class DshrcLink(scope: CoroutineScope, httpClient: OkHttpClient = defaultHttpClient(), listener: LinkListener = ...) {
    fun getState(): LinkState
    fun isHostOnline(): Boolean
    fun start(cfg: LinkConfig)
    fun stop()
    fun kickReconnect()
    suspend fun request(type: String, payload: JsonObject, timeoutMs: Long = 15_000): JsonObject
}
```

---

## 2. 待实现：会话仓（`SessionStore`）

文件：`core/src/main/kotlin/dsh/rc/core/Store.kt`。
**移植来源**：`app/entry/src/main/ets/model/sessionstore.ets`（2252 行）+ `attachment-plan.ts` +
`process-activity.ts` + `timeline-reconcile.ts`。

### 2.1 时间线条目（sealed）

```kotlin
sealed interface TimelineItem { val key: String }

data class TimelineMessage(
    override val key: String,          // 稳定键：历史消息用 id；直播消息用 "live-<turn>-<role>"
    val id: String,
    val role: String,                  // "user" | "assistant" | "reasoning"
    val text: String,
    val ts: Long,
    val seq: Long,                     // 持久序号；直播项 = -1
    val images: List<ImageRef> = emptyList(),
    val files: List<FileRef> = emptyList(),
    val streaming: Boolean = false,    // 是否仍在流式
    val local: Boolean = false         // 乐观上屏（本机发出、宿主还没回执）
) : TimelineItem

data class TimelineStep(
    override val key: String,          // "s<callId>"
    val callId: String,
    val name: String,
    val arguments: String,
    val status: String,                // "running" | "ok" | "error"
    val resultText: String,
    val errorText: String,
    val ts: Long,
    val seq: Long = -1,
    val expanded: Boolean = false
) : TimelineItem

data class TimelineReasoning(
    override val key: String,
    val id: String,
    val text: String,
    val ts: Long,
    val seq: Long = -1,
    val expanded: Boolean = false
) : TimelineItem
```

### 2.2 过程分组（对齐桌面端 DSH）

```kotlin
/** 时间线分组条目：过程分组 = 连续 reasoning/step；消息打断分组。 */
class TimelineEntry(
    val key: String,
    val isProcess: Boolean,
    val head: TimelineItem,
    val members: List<TimelineItem>,
    val groupExpanded: Boolean
)
```

分组规则（HarmonyOS `groupTimeline()`，**必须一致**）：
- 连续 `reasoning` / `step` 归一组，遇到 message 断开；
- key 不含成员数（新增成员不换 key）；默认折叠。

### 2.3 会话仓

```kotlin
class SessionStore(
    private val link: DshrcLink,
    private val scope: CoroutineScope
) {
    // ---- 会话列表 ----
    val sessions: StateFlow<List<SessionSummary>>          // 只含根会话且非 blank（按 updatedAt 降序）
    val archivedSessionIds: StateFlow<Set<String>>
    val linkState: StateFlow<LinkState>
    val hostInfo: StateFlow<HostInfo?>
    val busyEnter: StateFlow<String>                       // "queue" | "steer"（只读）

    // ---- 当前会话 ----
    val activeSessionId: StateFlow<String?>
    val lastPromptMode: StateFlow<String>                     // 最近一次 prompt 的**实际**投递模式（queue/steer，空 = 未发过）
    val timeline: StateFlow<List<TimelineItem>>             // 详情页唯一数据源
    val entries: StateFlow<List<TimelineEntry>>             // 分组后的时间线
    val queueItems: StateFlow<List<QueueItem>>              // 只显示 target=="next-turn"
    val subagents: StateFlow<List<SubagentInfo>>
    val sessionModel: StateFlow<ModelSelection?>            // null = 插件无记录 → 回退目录默认
    val sessionPermission: StateFlow<String?>               // "custom" 仅展示
    val capabilities: StateFlow<Capabilities?>
    val attachmentCaps: StateFlow<AttachmentCaps?>          // null = 宿主不支持 → 隐藏附件入口

    // ---- 审批 / 提问 ----
    val approvals: StateFlow<List<ApprovalRequest>>
    val questions: StateFlow<List<QuestionRequest>>

    // ---- 历史错误（归属具体会话，不写全局 lastError） ----
    val historyError: StateFlow<SessionHistoryError?>      // sessionId + 文案；null = 无
    fun historyErrorFor(sessionId: String): String          // 非本会话的错误返回 ""
    fun retryHistory(sessionId: String)                    // 重新拉该会话最新一页历史

    // ---- 操作 ----
    suspend fun loadSessions()
    suspend fun openSession(sessionId: String)              // 拉 history + queue + subagents + model + permission
    suspend fun closeSession()
    /**
     * 发送提示词。
     * 上屏口径：空闲 → 乐观气泡**在发请求之前**落位；繁忙 → 不插主时间线；
     * 宿主拒收 / 请求失败 → 回滚气泡（口径 #6、#11）。
     */
    suspend fun sendPrompt(sessionId: String, text: String, uploads: List<String> = emptyList()): Boolean
    suspend fun cancelTurn(sessionId: String): Boolean
    suspend fun createSession(title: String, agentPreset: String?, permission: String?, cwd: String?, model: ModelSelection?): CreateResult
    suspend fun setArchived(sessionId: String, archived: Boolean): Boolean
    suspend fun selectModel(sessionId: String, model: ModelSelection): ModelSelection
    suspend fun selectPermission(sessionId: String, permission: String): String
    suspend fun answerApproval(askId: String, decision: String, note: String = ""): Boolean
    suspend fun answerQuestion(askId: String, answers: Map<String, String>, freeText: String = ""): Boolean
    suspend fun fetchImage(imageId: String, maxEdge: Int = 1600): FetchedImage
    suspend fun loadQueue(sessionId: String)
    suspend fun subagentPrompt(parentSessionId: String, childSessionId: String, text: String): Boolean
    suspend fun subagentCancel(parentSessionId: String, childSessionId: String): Boolean

    /** 断线恢复（契约 §5：宿主会话日志是唯一事实源）。 */
    suspend fun onLinkOnline()
}
```

**必须遵守的行为口径**（来自 HarmonyOS 版实测结论，逐条照搬）：

1. 列表只显示**根会话**（无 parentSessionId 且 origin != "subagent"）且非 blank，updatedAt 降序。
2. `session.archives` 事件是**归档全集快照**，据此覆盖各行 `archived`，不做增量猜测。
3. 时间线 **durable 在前（seq 升序）、直播项（seq = -1）在后（到达顺序）**；
   历史 `steps` 与直播 `tool.call`/`tool.result` 按 `callId` 配对去重。
4. `mergeHistory` **绝不能给同 key 换新实例**（旧实例复用 + 原地搬字段）——
   否则列表刷新后卡片绑旧实例、再也不更新。
5. 交付物图片（`ImageRef.source == "deliverable"`）**独立成条**，不挂到正在流式的 assistant 消息；
   历史去重用 `imagesCoveredByPage()`（只对「正文为空」的图片消息生效）。
6. 附件-only（正文空）消息合法，不画空气泡；**乐观气泡在发请求之前落位**（顺序铁律，见 #11），
   宿主拒收 / 请求失败 → **回滚**该气泡（宿主不收就不留重复气泡）。
7. 断线恢复 = 权威拉取：`onLinkOnline()` 对活动会话重拉 history + queue + subagents + model + permission。
8. 排队列表**只显示 `target == "next-turn"`**（`next-step` 已被当前 turn 持有）。
9. 发送模式由宿主决定：手机端**不发** `mode`；`session.capabilities.busyEnter` 只读展示。
10. `session.create` 返回 `modelError` 时**不得重复创建**（sessionId 照常使用）。
11. **发送顺序铁律**：宿主回 `accepted` 之前可能已经把本轮的 `assistant.delta` 推到手机
    （插件端 `#rSessionPrompt` 先 await 宿主 prompt、**之后**才回包）→ 客户端**必须**在发请求
    **之前**把乐观气泡落位。否则气泡会落在流式回复**中间**，把一条回复切成两个气泡。
    ArkTS 的 `Promise.then` 是**微任务**（必早于下一帧）所以不犯；Kotlin 的 `await` 恢复是
    **派发**的 → 会犯（Android 2026-11-08 P0；回归用例 `TimelineOrderTest`，用 mock host 的
    `MOCK_PROMPT_RESULT_LAST=1` 复现插件端真实顺序）。
    繁忙时（发请求**之前**快照 `running=true`）**不插**主时间线——宿主可能正在输出当前 turn，
    插进去会切开当前回复；排队消息由宿主 `session.queue` 展示，被消费后由权威历史展示。
12. **幽灵 process group 的根因在「对账」，不在「分组」**：分组只是把真实残留的 reasoning/step 归组，
    不是凭空多画节点。最终助手消息之后偶尔多出一个分组、重启 App 才消失 → 是历史/直播竞态把
    `seq=-1` 的迟到 reasoning 或 orphan step 留在尾部。修法（对齐 ArkTS 2026-11-08）：
    - `mergeHistory` 在「**非 prepend 的最新页 + 宿主已空闲**」时，这页已是最终权威投影 →
      **所有 `seq<0` 的直播步骤都必须退出**（含没进本页的 orphan step）；
      宿主还忙时只按 `callId` 去重，运行中的直播步骤不消失。
    - `turn.end` 把会话置空闲后**立刻**用最新权威页对账一次；
      `session.status` 的 `running:true→false` 是 `turn.end` 丢失时的兜底，同样补一次对账。
13. **历史错误归属会话**：`session.history` 失败**不得**写全局 `lastError`（首页会抢走、
    还会串到别的会话）。错误记在会话自己身上（`historyError`），只在它的详情页展示并给「重新加载」。
    离线时也要给出「加载历史失败：未连接主机」，不要静默。
14. **新建会话首发**：线协议顺序是 **create → 串行上传附件 → 带 `uploads` 发 prompt**（契约 §5.11）。
    create 成功即**不得重复 create**（模型设置失败只提示「已用默认模型」并继续）；
    上传/prompt 失败时把正文 + 附件（含已 commit 的 `uploadId`）**移交详情页**重试，
    表单不留在原地诱导重复创建。

### 2.4 附件分块（`AttachmentPlan.kt`）

移植 `app/entry/src/main/ets/model/attachment-plan.ts`（纯 TS，node 回归共用）：

```kotlin
object AttachmentPlan {
    const val DEFAULT_CHUNK_BYTES = 256 * 1024
    fun clampChunkBytes(hostChunkBytes: Int): Int          // ≤256KiB，且 ≥1
    fun planChunks(totalBytes: Long, chunkBytes: Int): List<IntRange>  // 每块的字节偏移区间
    fun attachmentFileName(name: String?): String
    fun formatAttachmentSize(bytes: Long): String
    fun normalizeAttachmentCaps(caps: AttachmentCaps?): AttachmentCaps?
    fun checkAttachmentDraft(items: List<DraftAttachment>, caps: AttachmentCaps?): String?  // 返回错误文案，null = 通过
}
```

上传流程（`begin → chunk* → commit`，串行）：
- `attachment.upload.begin` → `{uploadId, chunkBytes}`
- 每个分块 **标准 base64（canonical，有填充）**，index 从 0 连续递增
- `attachment.upload.commit` → 附件元数据；commit 成功即写回 `uploadId`（prompt 失败重试**复用**，不重复上传）
- `attachment.upload.abort` → 放弃（幂等）

---

### 2.5 v1.3.0 增补：待答交互 / Todo / Goal（契约 §5.12 / §5.13 / §5.14）

```kotlin
// ---- Protocol.kt ----
const val CONTRACT_VERSION = "v1.3.0"
const val MSG_PENDING_INTERACTIONS = "pending.interactions"
const val MSG_SESSION_TODOS = "session.todos"
const val MSG_SESSION_GOAL = "session.goal"
const val MSG_SESSION_GOAL_ACTION = "session.goalAction"
const val TOPIC_SESSION_TODOS_CHANGED = "session.todosChanged"
const val TOPIC_SESSION_GOAL_CHANGED = "session.goalChanged"
const val TOPIC_SESSION_GOAL_ACTIVATION_CHANGED = "session.goalActivationChanged"
const val FEATURE_SESSION_STATE_V1 = "session-state-v1"   // hello.features 声明
val CLIENT_FEATURES: List<String>                          // = ["session-state-v1"]

// ---- Models.kt ----
data class TodoItem(val content: String, val status: String)   // pending | in_progress | completed
data class TodoState(val supported: Boolean, val todos: List<TodoItem>?)
data class GoalWire(
    val id: String, val revision: Long, val objective: String, val phase: String,
    val blockedReason: GoalBlockedReason?, val maxGoalRounds: Int, val roundsStarted: Int,
    val createdAt: Long, val updatedAt: Long, val activation: String?   // armed | disarmed | null
)
data class GoalActivation(val id: String, val revision: Long, val activation: String)
enum class GoalAction(val wire: String) { CREATE, EDIT, PAUSE, RESUME, COMPLETE, CLEAR }
data class PendingQuestion(...)   // askId/sessionId/callId/questions/state/answerable/source/expiresAt/timeoutMs/multiSelect
data class PendingApproval(...)   // askId/sessionId/toolName/reason/argsPreview/answerable/source/expiresAt

// ---- SessionStore 新增成员 ----
val todos: StateFlow<TodoState?>          // null = 宿主不支持 / 未拉；supported + todos=null = 暂无任务
val goal: StateFlow<GoalWire?>            // null = 当前没有目标
val goalActivation: StateFlow<String?>    // armed | disarmed | null（读不到 → 不得显示「自动续跑中」）
val goalSupported: StateFlow<Boolean>     // 宿主是否支持 Goal
val goalActions: StateFlow<List<String>>  // 宿主允许的人类操作子集（空 = 不限制）

suspend fun loadPendingInteractions(sessionId: String? = null)  // 只读、绝不阻塞；失败回空数组
suspend fun loadSessionTodos(sessionId: String)                  // 手机只读
suspend fun loadSessionGoal(sessionId: String)
suspend fun goalAction(
    sessionId: String, action: GoalAction,
    objective: String? = null, maxGoalRounds: Int? = null
): Boolean
fun canOperateGoal(sessionId: String): Boolean                    // 子代理只读
```

**行为口径（v1.3.0）**

15. **队列快照是全量**：整表替换 + 按 `itemId` 去重；空数组 = 清空（契约 §5.2 v1.3.0）。
16. **待答按 `askId` 幂等**：同 `askId` 的事件/快照是**状态更新**（open → continued），
    原地替换而非叠加第二张卡；`question.resolved` **不得**删掉仍 `continued` 且可答的卡片。
17. **`pending.interactions` 是只读恢复通道**：读取失败回空数组、**不阻塞**瀑布；
    `applied:false` 之后必须重拉一次快照。
18. **Todo**：`supported:false`（宿主不支持）→ **隐藏 UI**；`todos:null` → 显示「暂无任务」。
    事件 `session.todosChanged` 整表覆盖（`todo/write` 覆盖；`turn/start` 清为 `null`）。
19. **Goal**：除 `create` 外每个操作都带手机当前看到的 `expected{id,revision}`（Host CAS）；
    `GOAL_STALE_REVISION` → **重拉** `session.goal` 并把错误透出，**不得**自动覆盖；
    `block` 不属于手机人类操作；子代理会话**只读**。
20. **`hello.features` 必须声明 `session-state-v1`**（契约 §5.1 v1.3.0）：
    未声明的旧客户端，插件按旧语义发 `question.resolved` 且不重发 `continued`。

---

## 3. UI 模块（`:app`）依赖的 core 公共面

- `DshrcLink` / `LinkState` / `LinkConfig` / `EpochState` / `HostInfo` / `LinkListener`
- `SessionStore`（上面 2.3 的全部成员）
- `Models.kt` 的全部数据类
- `Crypto.assertKat()`（About 页展示自检结果）
- `Protocol.CONTRACT_VERSION` / `Protocol.PROTO_VERSION`

---

## 4. v1.4.0 Web 隧道（契约 §4 / §5.15）：Link 扩展 + WebTunnel + LoopbackProxy

> 线协议见 `docs/PROTOCOL.md` §4（`volatile` 帧 / `welcome.caps` / 中继背压）与 §5.15（5.15.1–5.15.7）。
> 全部新代码在 `:core`（**纯 JVM，无 android 依赖**）；UI 不直接拼 `tunnel.*` JSON、不直接碰 bearer。

### 4.1 `DshrcLink` 扩展（`Link.kt`，既有调用点**零改动**）

```kotlin
// Protocol.kt 新增常量
const val FEATURE_WEB_TUNNEL_V1 = "web-tunnel-v1"   // 已加入 CLIENT_FEATURES（§5.15.1，信息性）
const val CAP_VOLATILE = "volatile"
const val MSG_WEB_SESSION = "web.session"
const val MSG_WEB_CLOSE = "web.close"
const val ERR_WEB_UNAVAILABLE = "web-unavailable"
const val MSG_TUNNEL_OPEN = "tunnel.open"
const val MSG_TUNNEL_HEAD = "tunnel.head"
const val MSG_TUNNEL_DATA = "tunnel.data"
const val MSG_TUNNEL_CREDIT = "tunnel.credit"
const val MSG_TUNNEL_EOF = "tunnel.eof"
const val MSG_TUNNEL_ABORT = "tunnel.abort"

// LinkException 增两个只读字段（旧构造 unchanged）
class LinkException(message: String, val code: String = "", val detail: String = "")

// DshrcLink 新增成员
val relayCaps: StateFlow<Set<String>>        // welcome.caps（缺省空集）；断线/重连/stop 清空
val generation: Long                          // 连接代次（每次重连/stop 递增）
suspend fun request(
    type: String, payload: JsonObject,
    timeoutMs: Long = 15_000, volatile: Boolean = false
): JsonObject                                  // 带 result 信封；volatile 默认 false
fun sendMessage(type: String, payload: JsonObject, volatile: Boolean = false): Boolean
                                              // 无回包 fire-and-forget（web.close / tunnel.*）；
                                              // 返回是否已交给链路（离线/对端 pv 未知 → false）
fun addMessageListener(l: (DshrcMsg) -> Unit) // 每条解密后原始消息（含 result 信封）；异常被吞
fun removeMessageListener(l: (DshrcMsg) -> Unit)
fun addResetListener(l: (String) -> Unit)     // 连接代次失效（restart/connect/断线原因/stopped/peer-left/终局错误）
fun removeResetListener(l: (String) -> Unit)
```

- `volatile=true` 只在中继 `frame` 顶层加 `"volatile": true`；明文与 AAD 口径**不变**。
- 发送保序不变：`request` / `sendMessage` 共用 `sendLock`（seq 分配 → 加密 → `ws.send` 严格递增）。
- 原始监听器在 `deliverResult` / `LinkListener.onEvent` **之前**同步调用；去重、解密、result 关联、Store 分发均不变。
- `relayCaps` 只有在 `welcome.caps` 出现后才非空；`peer-left` 只通知 reset listener（不改代次号）。

### 4.2 `WebTunnel`（`WebTunnel.kt`）

```kotlin
class WebTunnel(
    link: DshrcLink,
    val stallMs: Long = 15_000L                 // §5.15.6 停滞检测阈值
) {
    val session: StateFlow<WebTunnelSession?>   // null = 无会话（未开/已关/链路重置）
    val unavailable: StateFlow<String?>         // 最近一次 web-unavailable 原因（六种之一）
    val sessionEpoch: Long                      // 每次 openSession 成功 / closeSession / 链路重置递增
    val activeStreamCount: Int

    suspend fun openSession(timeoutMs: Long = 15_000L): WebTunnelSession
    fun closeSession()                          // 发 web.close（volatile，无回包）+ 销毁全部本地流（不发 abort）
    fun openStream(kind: String): TunnelStream   // "http" | "ws"
    fun addResetListener(l: (String) -> Unit)   // 仅链路级重置（断连/重连/stop/peer-left）触发；session 已清空、流已销毁
    fun removeResetListener(l: (String) -> Unit)
    fun dispose()                               // closeSession + 摘监听 + 停定时线程；之后不可再用
}

data class WebTunnelSession(val origin: String, val auth: String, val dshVersion: String, val limits: WebTunnelLimits)
data class WebTunnelLimits(
    val chunkBytes: Int, val windowBytes: Int, val maxInFlightBytes: Int, val maxStreams: Int,
    val maxHeadBytes: Int, val connectTimeoutMs: Long, val headTimeoutMs: Long, val httpIdleMs: Long
)   // 8 个字段全部来自 web.session 回包；缺任何字段 → TunnelException（不写死常量）

open class TunnelException(message: String) : Exception(message)
class TunnelStreamClosedException(reason: String) : TunnelException(...)
class WebTunnelUnavailableException(val reason: String) : TunnelException("web-unavailable: $reason")

object WebTunnelUnavailable {
    const val NO_WEBSERVER = "no-webserver"
    const val NO_CONNECTION = "no-connection"
    const val DISABLED = "disabled"
    const val NO_AUTH_PROVIDER = "no-auth-provider"
    const val NOT_READY = "not-ready"
    const val RELAY_NO_VOLATILE = "relay-no-volatile"   // 客户端本地判定：不发 web.session
}

object TunnelAbortReason {
    // 宿主→客户端（原样暴露）
    const val CONNECT_FAILED = "connect-failed"; const val HEAD_TIMEOUT = "head-timeout"
    const val HEAD_TOO_LARGE = "head-too-large"; const val BAD_HEAD = "bad-head"
    const val TOO_MANY_STREAMS = "too-many-streams"; const val UNKNOWN_STREAM = "unknown-stream"
    const val SEQ_GAP = "seq-gap"; const val WINDOW_EXCEEDED = "window-exceeded"
    const val IDLE_TIMEOUT = "idle-timeout"; const val UPSTREAM_RESET = "upstream-reset"
    const val BAD_PAYLOAD = "bad-payload"; const val NO_WEBSERVER = "no-webserver"
    // 客户端→宿主（§5.15.6）
    const val CLIENT_ABORT = "client-abort"; const val CLIENT_STALL = "client-stall"
    const val CLIENT_IDLE = "client-idle"      // http 流 httpIdleMs 内既无入站帧也无出站进展（ws 不设）
    const val CLIENT_RESET = "client-reset"
}

sealed class TunnelEvent {
    class Data(val bytes: ByteArray) : TunnelEvent()
    object Eof : TunnelEvent()
    class Abort(val reason: String) : TunnelEvent()      // 宿主原因原样 / 本地 seq-gap、client-stall、client-idle、client-abort
    class Reset(val reason: String) : TunnelEvent()      // 链路/web.close/web.session 重置（不发消息）
}

class TunnelStream {
    val id: String                                       // 客户端生成，[A-Za-z0-9_-]{1,64}，本链路代次唯一
    val kind: String                                     // "http" | "ws"
    val isActive: Boolean
    fun sendHead(head: String)                           // 仅一次，须在 data 前；完整请求头以 CRLFCRLF 结尾；≤ maxHeadBytes
    fun send(data: ByteArray)                            // 阻塞：按 chunkBytes 切块并受窗口/全局/轮转约束，直到字节交给链路或流结束
    fun eof()                                            // 本方向半关闭：tunnel.eof。仅 ws 流有效；http 流为 no-op（§5.15.2 补订）
    fun abort(reason: String = "client-abort")           // 客户端主动 tunnel.abort 并销毁本地流
    fun markDelivered(bytes: Int)                        // 消费方把 Data 字节交给目标 socket 后调用；累计 ≥ window/2 回 credit
    fun takeEvent(): TunnelEvent                         // 阻塞取事件（流结束后仍有排队 Data/终止事件）
    fun pollEvent(timeoutMs: Long): TunnelEvent?         // 超时返回 null
    fun pollEvent(): TunnelEvent?
}
```

**行为口径（全部已实现并测试）**

1. **volatile 门控（§4 / §5.15.1）**：`openSession()` 先看 `link.relayCaps` 是否含 `"volatile"`；不含 → 直接
   抛 `WebTunnelUnavailableException("relay-no-volatile")`、`unavailable = "relay-no-volatile"`，**不发**任何帧。
   含 volatile → `web.session` 请求（及之后所有 `tunnel.*` 帧）`volatile=true`。运行期 caps 清空后帧退回普通帧（不再标 volatile）。
2. **web.session 失败**：宿主 `error.code == "web-unavailable"` → `unavailable = error.message`（六种之一），抛
   `WebTunnelUnavailableException(reason)`；UI 据此**隐藏网页入口并回落原生 UI**。`LinkException.code/detail` 保留原始错误。
   其他错误（超时/链路）原样抛 `LinkException`。
3. **会话打开即重置**：`openSession()` 先本地销毁全部流（`Reset("web.session")`，不发 abort）；宿主收到 `web.session` 同样销毁全部流并轮换 bearer。
4. **流控（§5.15.4）**：每流每方向 `windowBytes`（`sendOutstanding = 已发未归还`）；跨流 `globalInFlight ≤ maxInFlightBytes`；
   多流轮转（每次轮转给每条有待发数据的流发一块 ≤ `chunkBytes`）。`data` 用 **canonical 标准 base64**，明文 ≤ `chunkBytes`。
5. **credit 归还**：消费方 `markDelivered(n)` 累计交给目标 socket 的字节 ≥ `max(1, ceil(windowBytes/2))` → 发 `tunnel.credit{bytes}`。
   （`WebTunnel` 不会在收到 Data 时自动回 credit，避免未交给 socket 就释放窗口。）
6. **完整性（§5.15.6）**：入站 `seq` 必须为 JSON 整数且严格等于 `recvSeq + 1`（缺口/重复/非整数（含字符串/小数））→ 立即
   `tunnel.abort{reason:"seq-gap"}` 并销毁该流；非法 base64 / 块超 `chunkBytes` / 越接收窗口 → `tunnel.abort{reason:"client-abort"}`。
   停滞检测：`sendOutstanding ≥ windowBytes` 且 `stallMs` 内无任何入站 `credit`/`data`/`eof`/`abort` → `tunnel.abort{reason:"client-stall"}`；
   任意入站帧刷新计时并重排；窗口不再满则取消。
   **http 无进展兜底（`client-idle`，2026-12-25 契约补订，双向）**：每条 `http` 流另按会话 `limits.httpIdleMs`（来自 web.session
   回包，不写死）计时——httpIdleMs 内既没有收到任何入站帧（`data`/`credit`/`eof`/`abort` 都没有），本流也没有出站进展
   （`tunnel.head` 已发 / 调度器又发出一块 `tunnel.data`）→ `tunnel.abort{reason:"client-idle"}` 并销毁该流，
   `TunnelEvent.Abort("client-idle")`。任意入站帧（含 `credit`、`data`）与任意出站进展都重置计时；建流即起步。
   `ws` 流**不设**这个兜底。它与 `client-stall` 独立：stall 只在窗口耗尽时计时，idle 不看窗口。
   与 `unknown-stream` 不冲突：收到 `unknown-stream` 即结束该流并取消 idle 计时，不会再发 `client-idle`。
   **http 流不发 `tunnel.eof`（§5.15.2 补订）**：`TunnelStream.eof()` 对 `http` 流是 no-op（只有 `ws` 流保留半关闭）；
   中止 http 流一律用 `abort`（浏览器连接已关时用 `client-abort`）。
7. **宿主 abort / 未知 id**：宿主 abort reason 原样进 `TunnelEvent.Abort(reason)`；未知/已结束 id 的宿主消息忽略（不再回应）。
8. **生命周期（§5.15.5）**：链路断线/重连/stop/peer-left → `Reset(reason)` 事件、`session = null`、`sessionEpoch++`、**不发消息**；
   `addResetListener` 回调通知。`closeSession()` 先发 `web.close`（volatile）再本地销毁流。
9. **测试缝**：`internal constructor(transport: WebTunnelTransport, stallMs)` 可注入内存假链路（仅 `:core` 测试用）。
   生产代码只用 `WebTunnel(link)` / `LoopbackProxy(tunnel)`。

### 4.3 `LoopbackProxy`（`LoopbackProxy.kt`）

```kotlin
class LoopbackProxy(
    tunnel: WebTunnel,
    queueLimit: Int = 32,                  // maxStreams 满时的排队上限；超出 503
    replayBufferLimit: Int = 256 * 1024,   // 401 重放可缓冲的最大请求体（含原样 chunked 原始字节）
    assetCache: WebAssetCache? = null,     // 不可变静态资源缓存（§5.15.6 可选优化，2026-12-28）；null = 不启用
    hostIdentity: String = ""              // 配对 channel（宿主身份）；空串 = 禁用缓存（不拿 port/origin 兜底）
) {
    val port: Int                          // start() 后有效（127.0.0.1:0 临时端口）
    val prefix: String                     // 每次 start() 随机（32 字节 → base64url 无填充，43 字符，256 bit）
    val baseUrl: String                    // "http://127.0.0.1:<port>/<prefix>/"（WebView 加载它）
    val isRunning: Boolean
    val unavailable: StateFlow<String?>    // "unauthorized"（401 重放后仍 401）/ 六种 web-unavailable reason /
                                           // "reauth-failed"（重开会话其它失败）；置非空即已停代理
    fun start()                            // 需要 tunnel.session != null，否则抛 TunnelException
    fun stop()                             // 拆全部流 + 发 web.close + 关 ServerSocket 与全部浏览器连接（幂等）
    fun stats(): LoopbackStats
}

data class LoopbackStats(
    val requests: Long,                    // 过 gate、进入转发的请求数（含排队/503/重放/502）
    val gateRejected: Long,                // 被 gate 拒绝（Host 不符 / CONNECT / 无前缀 / 非法目标；含 400 与 404）
    val replays: Long,                     // 请求重放次数（401 或 unknown-stream 会话恢复）
    val aborts: Map<String, Long>,         // 按 reason 的流中止计数（宿主 reason 原样 + client-stall/seq-gap/...）
    val bytesUp: Long,                     // 浏览器→隧道的请求体字节（不含头；重放不计）
    val bytesDown: Long,                   // 隧道→浏览器的响应字节（含响应头 + 响应体）
    val activeStreams: Int, val queued: Int, val activeConnections: Int,
    val rejectedPaths: List<String>,       // 诊断：被拒路径（只到 ? 之前），最多 16 条、去重、再次出现移到最新（按最近出现顺序）
    val cacheHits: Long = 0,               // 缓存命中次数（命中回放不计 bytesDown）
    val cacheStores: Long = 0,             // 成功写入缓存次数
    val cacheBytes: Long = 0               // 当前缓存常驻字节（head + body）
)
```

```kotlin
// WebAssetCache.kt（纯 JVM，无 android.*）
class WebAssetCache(
    val storageDir: java.io.File? = null,      // null = 纯内存；目录不存在时懒创建
    val totalCapBytes: Long = 32L * 1024 * 1024,
    val perEntryCapBytes: Long = 12L * 1024 * 1024,
    val maxEntries: Int = 256
) {
    fun lookup(key: String, nowMs: Long): WebAssetCacheEntry?   // 命中更新 LRU 并计 hits；过期删除内存 + 磁盘
    fun store(key: String, head: ByteArray, body: ByteArray, storedAtMs: Long,
              immutable: Boolean, maxAgeSeconds: Long): Boolean
    fun clear()
    fun stats(): WebAssetCacheStats                            // hits / stores / bytes（只有计数与字节数）
    // companion object 纯函数（单测直接用）：analyzeWebAssetRequest / deriveWebAssetCacheKey /
    // decideWebAssetResponseCacheability / isWebAssetCacheFresh / planWebAssetCacheEviction /
    // encodeWebAssetCacheRecord / decodeWebAssetCacheRecord / webAssetCacheFileName
}
```

**行为口径**

1. **gate（§5.15.6，强制）**：只监听 `127.0.0.1` 临时端口；只接受恰好一个 `Host: 127.0.0.1:<port>`；路径必须为
   `/<prefix>/…`（`/<prefix>` 视为 `/`，`/<prefix>?q` → `/?q`）；`CONNECT` / Host 不符 / 无前缀 → **404**；
   `CONNECT` 大小写不敏感；`//` 开头（含绝对形式归一化后、剥前缀后）→ **404**；畸形请求头（缺冒号/obs-fold/非法头名/
   冲突或非数字 Content-Length/畸形请求行/超长头）与非 chunked 的 `Transfer-Encoding`（chunked 必须是最后一个/唯一编码）→ **400**。
   被拒不转发、不开流、不计 `requests`，只计 `gateRejected`；
   404 与 400 分支都会把被拒路径（到 `?` 之前）记入 `rejectedPaths` 诊断环形缓冲（去重、再次出现移到最新、最多 16 条）。
2. **请求头/体**：请求行规范成 `METHOD SP <剥前缀后的 origin-form> SP HTTP/1.1`，头行按浏览器原始顺序与大小写逐行保留
   （Host/Origin 不改，由插件 §5.15.3 重写）。请求体按 `Transfer-Encoding: chunked`（逐字节原样含块大小行、CRLF、结束块、trailer）
   或 `Content-Length` 流式转发，**不重新分帧**；`http` 流**绝不**发 `tunnel.eof`（请求体由 CL/TE 定界）。浏览器在请求体
   未发完时关闭 → `tunnel.abort{reason:"client-abort"}` 中止仍活着的流（已结束则 no-op）。转发途中宿主提前结束/中止该流
   （如提前回 401 / `unknown-stream`）→ 停止转发、继续从浏览器读完剩余请求体并捕获原始字节（≤ 256 KiB）再走重放流程；
   捕获超限或浏览器中途关闭 → 回 502。
3. **响应头**：**逐字节**回传（ISO-8859-1 往返；非 UTF-8 头字节原样保留，绝不替换为 U+FFFD），只允许三处改动——
   ① 删 `Set-Cookie`/`Set-Cookie2`（**连带其 obs-fold 续行一起删**；其它头的续行原样保留）；② 把指向 `session.origin` 的绝对
   `Location` 改写成 `http://127.0.0.1:<port>/<prefix>/<原路径+query+fragment>`（其他 origin/相对 URL 原样）；
   ③ 响应无 `Content-Length` 且无 `Transfer-Encoding` 且非 `HEAD`/`101` → 补 `Connection: close` 并在 eof 后关闭浏览器连接。
   原响应已带 `Connection: close` token 时逐字保留原行不重复补；需要兜底时去掉旧的 `Connection` 行后补一条 `Connection: close`。
   绝不改 `Content-Length`/`Transfer-Encoding`/`Content-Encoding`、不重新分帧。响应体一直写到 `tunnel.eof`。
   **interim 1xx**（100 Continue / 103 Early Hints 等，101 除外）：原样透传给浏览器（不改写、不补 `Connection: close`），
   然后继续解析下一个响应头，直到终态响应才做上述改写与 keep-alive 判定（对齐 Node 参考实现）。
4. **abort**：响应头之前 abort → 回 `502`（`Connection: close`）；响应头之后 body 中途 abort → **直接关闭浏览器侧连接**。
   `client-idle`（http 流 `httpIdleMs` 双向无进展，WebTunnel 发出）同此口径：未回头部回 502，已回头部关闭浏览器连接；
   计入 `stats().aborts["client-idle"]`。
5. **401 重放**：收到 401 → 拆全部流（`client-reset`）、重新 `web.session` 一次、重放该请求（同一 head + 缓冲的原始 body）；
   并发 401 只会刷新一次会话（`sessionEpoch` 去重）。重放要求请求体已收完且原始字节 ≤ `replayBufferLimit`（默认 256 KiB，
   含 chunked 原始分帧）。`401` / `unknown-stream` 到达时请求体尚未收完 → 先停止转发、继续从浏览器读完并捕获原始请求体再重放；
   超限或浏览器连接已关 → 回 **502** 让浏览器重试。重放后仍 401 → `unavailable = "unauthorized"` 并 `stop()`。
   **恢复窗口期**：会话恢复进行中（session 已置空、`web.session` 在途）新到的请求与 `maxStreams` 队列中被唤醒的请求
   **排队等待恢复完成**（与 Node `authTask` 语义一致；恢复等待者上限 `queueLimit`，超出回 503），不会立刻 502。
   **重开失败**：`WebTunnelUnavailableException` → `unavailable` 取其六种 reason 之一；其它失败（超时 / malformed / 异常）→
   `unavailable = "reauth-failed"`；两种都 `stop()` 代理（触发请求回 502，其余连接关闭）。
6. **会话过期兜底（宿主 reset / 空闲关闭）**：此类场景宿主对新建流回 `tunnel.abort{reason:"unknown-stream"}` 而不是 401；
   代理同样视为会话失效：刷新 `web.session` 一次并重放该请求（仅一次；失败同上置 `unavailable` + `stop()`，不可重放 → 502）；
   重放后再次 `unknown-stream` 按普通 abort 处理回 502（不循环）。
7. **maxStreams 排队**：活流名额 = 当前会话 `limits.maxStreams`；满时请求线程在本地排队（`stats.queued`），**不向宿主硬开流**；
   排队数 ≥ `queueLimit`（默认 32）→ 立即 `503`。名额在流结束/失败后释放。
8. **WebSocket**：`Connection` token 含 `upgrade` 且 `Upgrade` token 含 `websocket` → `ws` 流；写出 101 响应头后原始字节
   双向直穿（不解析 WS 帧）；浏览器关闭 → `tunnel.eof` 半关闭；任一侧 eof/abort/reset → 结束并关浏览器连接。
9. **生命周期**：链路级重置（`WebTunnel.addResetListener`）→ 立即销毁流（WebTunnel 已做）、停代理（不再接受连接）、关浏览器连接；
   UI 需在重连后重新 `openSession()` + `start()`（新前缀/端口）。`stop()` 幂等：发 `web.close`（volatile）、拆全部本地流、关
   ServerSocket 与全部浏览器连接；代理停止后旧端口连接失败。`closeSession` 不再发送 per-stream abort。
 10. **安全（§5.15.7）**：`stats` 与日志只含计数/流 id/reason/被拒路径（≤16 条、去 `?` 后），**绝不**含 bearer、请求头原文、
     请求体/响应体、query；不建立任何外部连接；WebView 侧不得开远程调试、不得暴露 JS 桥/文件访问（UI 职责）。
 11. **不可变静态资源缓存（§5.15.6 可选优化，2026-12-28，与鸿蒙端同口径）**：`assetCache != null` 且 `hostIdentity` 非空时启用；
     端口 / 前缀仍每次随机、代理仍仅前台运行、门禁与响应头改写不变，浏览器可观察行为不变。
     - 键 = `hostIdentity`（配对 channel）+ 剥前缀后的上游 target（path + query）+ `Accept-Encoding`。
     - 只在 gate + `prepareRequest` 通过后查；命中时**不开流、不占 maxStreams 名额、不计 `bytesDown`**（`requests` 照常 +1），
       用缓存里保存的**上游原始响应头**走同一个 `buildClientResponseHead`（删 Set-Cookie / Location 改写 / `Connection: close` 兜底）回放，body 原样写出。
     - 只缓存：GET（非 ws、无 Range、无 `Cache-Control: no-cache|no-store`、无 `Pragma: no-cache`、无请求体）且响应 200、
       无 `Set-Cookie`/`Set-Cookie2`、`Cache-Control` 含 `immutable` 或 `max-age>=3600` 且不含 `no-store|no-cache|private|max-age=0`、
       内容类型 JS/CSS/font/image/wasm、**完整 eof**（且 `Content-Length` 与实收字节一致）的响应；401 / interim 1xx / ws 101 不缓存。
       单项超过 `perEntryCapBytes` 立即放弃捕获（浏览器继续正常收流）。
     - 落盘：`<storageDir>/<16hex>.bin`（CRC32(key) 8 hex + DJB2(key) 8 hex），记录 = magic `DAC1` + version 1 + 小端定长整数 +
       UTF-8 key + storedAtMs + immutable + maxAgeSeconds + head + body + payload CRC32（与鸿蒙 `webassetcache-plan.ts` 逐字节一致）；
       写 `<final>.tmp` → rename；读时校验 magic/version/长度/尾随字节/CRC32/文件名 hash，任一不符删除；首次 lookup/store 才懒加载；
       加载按 storedAtMs 新→旧强制同一上限并删除超限文件；任何 fs 错误**静默降级内存缓存**。
     - 上限：总 32MiB / 单项 12MiB / 256 项，LRU；键 / URL / 头 / 体 / 磁盘路径绝不进日志或统计。

### 4.4 UI 接线（ViewModel / WebView）

```kotlin
// 链路在线后（建议在 link.addListener onState == ONLINE 且 relayCaps 含 volatile 时）：
val tunnel = WebTunnel(link)
tunnel.addResetListener { /* 链路断/重连/stop：页面显示「连接已断开」，清空 WebView，隐藏网页入口或回原生 */ }
val session = try {
    tunnel.openSession()
} catch (e: WebTunnelUnavailableException) {
    // e.reason ∈ no-webserver / no-connection / disabled / no-auth-provider / not-ready / relay-no-volatile
    // → 隐藏「网页遥控」入口并回落原生 UI；入口按链路代次重新判定
    null
}
if (session != null) {
    // 可选：不可变静态资源缓存（跨会话持有 + 落盘）；hostIdentity 用当前活动远程档案的 channel
    val proxy = LoopbackProxy(tunnel, assetCache = cache, hostIdentity = profile.channel.trim())
    proxy.start()
    webView.loadUrl(proxy.baseUrl)      // 只加载回环地址；不要开启 WebView 远程调试 / addJavascriptInterface / 文件访问
    // 退后台：proxy.stop()（= 拆全部流 + web.close + 关浏览器连接）；回前台：重新 openSession() + 新建/重启 proxy + 重载页面
    // 401 重放后仍 401：proxy.unavailable == "unauthorized"（代理已自动停）→ 隐藏入口、回原生 UI
}
// 退出 Web 模式：proxy.stop(); tunnel.closeSession(); tunnel.dispose()
```

**已知边界（已与契约对齐，不改契约）**

- 请求侧的 `Expect: 100-continue` 握手未处理（不主动向浏览器提前回 100；WebView `fetch` 不发 `Expect`）；
  上游主动发来的 interim 1xx 响应已支持（原样透传后继续解析终态响应）。
- 请求体在 401 / unknown-stream 到达时尚未收完：≤ 256 KiB 会先读完并捕获再重放；超限或浏览器中途断开 → 502。
- 401 重放会拆掉**全部**流（含其它并发请求，契约 §5.15.6 要求）→ 其它请求的浏览器连接会收到 502/断开，由页面重试。
- 宿主 `reset()`（配对轮换 / 空闲关闭）不发流级消息（§5.15.5）：reset 时已在途的 **http** 旧流由 `client-idle` 兜底——
  最长 `limits.httpIdleMs` 后发 `tunnel.abort{reason:"client-idle"}`，代理回 502（已回头部则断浏览器连接）；
  之后新开的流会收到 `unknown-stream` 并被恢复（一次 `web.session` + 重放）。**ws** 旧流按契约不设空闲兜底，只能等浏览器/连接自身断开。
- 响应格式非法（非 `HTTP/1.x` 状态行）/响应头 > 256 KiB → 该流按 `client-abort` 结束并回 502。

### 4.5 测试覆盖（`:core:test`，纯 JVM 无设备）

- `WebTunnelTest`（`FakeTransport`，35 例）：volatile 门控、六种 `web-unavailable`、limits 严格解析（仅 JSON 整数：拒绝字符串/小数/溢出，
  超时 0..Long.MAX；正整数字段 1..Int.MAX）、markDelivered 按实际已收字节夹取（多报不多发 credit）、流 id/seq/canonical base64、
  每流窗口、全局在途 + 轮转调度、credit 半窗阈值、seq-gap（缺口/重复/非整数）、停滞 `client-stall` 与取消、
  http `client-idle`（触发 / 双向无进展 / inbound credit 重置 / inbound data 重置 / 仅出站进展的慢速上传不误杀 / ws 豁免 /
  与 unknown-stream、client-stall 不冲突）、http 流 `eof()` 为 no-op 而 ws 流仍发 `tunnel.eof`、`CLIENT_FEATURES` 含 `web-tunnel-v1`、
  宿主 abort 原样、未知 id 忽略、`web.close`/链路重置/`openSession` 重置/`tearDownForReplay`。
- `LoopbackProxyTest`（`FakeHost` + 原始 Socket 浏览器，51 例）：gate（无前缀/Host 不符/CONNECT 大小写不敏感/`//`→404/
  非 chunked TE 与畸形头→400/被拒路径环形缓冲 16 条去重、全部计入 gateRejected 且不开流）、
  请求头顺序与大小写、前缀剥离、绝对形式归一化、chunked 与 Content-Length 原样转发、`Set-Cookie`/`Set-Cookie2` 剥离、
  `Location` 改写、`Connection: close` 兜底与 HEAD 例外、`maxStreams` 排队/503、401 重放（同 head+body）/不可重放 502/
  仍 401 unauthorized 停代理、`unknown-stream` 会话恢复（一次）/重复 502 且不被 client-idle 抢占、
  `client-idle` 未回头部→502 / 已回头部→断浏览器连接 / ws 豁免、abort→502 与中途 abort 断连、`stop()` 拆流+web.close、
  WebSocket 101 原始双向直穿；链路 reset 自动停代理（不发帧）、stop 幂等与 stop 后重启、并发 401 只刷新一次会话、
  401 重放 GET 空 body / chunked 原始 body / WS 握手、恢复期新请求排队、重开失败→unavailable（disabled / reauth-failed）+ stop、
  非 UTF-8 与 UTF-8 响应头逐字节回传、Set-Cookie 连带 obs-fold 续行删除、interim 1xx 原样透传后解析终态、已有 Connection: close 不重复补、
  `Transfer-Encoding: gzip, chunked` 接受、http 流从不发 `tunnel.eof`（浏览器中途关连接 → abort client-abort）、
  慢速仅出站进展的上传不被 client-idle 误杀、提前 401 / 提前 unknown-stream 时先读完捕获请求体再重放、提前 401 且请求体超限 → 502。
- `WebAssetCacheTest`（16 例，临时目录）：key 稳定性与区分度、请求/响应可缓存性矩阵、新鲜度、LRU 淘汰规划、记录 round-trip +
  损坏矩阵（坏 magic / 坏 version / 截断 / 长度不符 / 尾随字节 / checksum 不符 / 文件名 hash 不符）、落盘往返、坏文件删除、
  加载强制上限、残留 `.tmp` 删除、fs 不可用静默降级、统计只含计数与字节数。
- `LoopbackProxyTest` 追加的缓存用例：命中不开隧道流且 `bytesDown` 不变、命中不占 maxStreams 名额、未命中时存、
  不可缓存的请求/响应不存、`hostIdentity` 空串禁用、回放响应头与正常路径逐字节一致（含 Set-Cookie 剥离 / Location 改写 / `Connection: close` 兜底）。
- `WebTunnelIntegrationTest`：spawn `node e2e/tunnel-host-harness.mjs --json`（临时中继 + 仓库插件 WebTunnel + 假 DSH Web +
  控制面；随机合法 channel，不碰真实配置/channel），走**真实 Link 加密/volatile 帧**：index、资源、combo（chunked 大响应）、
  `POST /api`、WS 原始回声、gate 404（上游零请求）、Set-Cookie 剥离、Location 改写、无 CL/TE 兜底、`/fail-next 401` 重放 200、
  `/rotate-auth` 后重开会话成功、`stop()` 后请求失败且子进程按 stdin EOF 退出。harness 文件不存在时 `Assume` 跳过（标注 skipped）。
