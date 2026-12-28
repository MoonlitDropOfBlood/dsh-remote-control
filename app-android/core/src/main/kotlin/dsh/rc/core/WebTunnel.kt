/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— Web 隧道客户端（契约 §4 v1.4.0 / §5.15，纯 JVM）。
 *
 * 职责：在 [DshrcLink] 的加密业务帧之上实现 §5.15 的会话与多路流：
 *  - `web.session` / `web.close`（仅当 `relayCaps` 含 `volatile` 时标 volatile；否则直接
 *    返回不可用 `relay-no-volatile` 且**不发**请求，契约 §4 / §5.15.1）。
 *  - 流：`tunnel.open` / `tunnel.head` / `tunnel.data` / `tunnel.credit` / `tunnel.eof` /
 *    `tunnel.abort`（§5.15.2）；`data` 为 canonical 标准 base64，明文 ≤ `chunkBytes`。
 *  - 流控（§5.15.4）：每流每方向窗口 `windowBytes`、跨流在途 ≤ `maxInFlightBytes`、
 *    多流轮转调度；接收方把字节交给目标 socket 后（[TunnelStream.markDelivered]）
 *    累计 ≥ 窗口一半再回 `tunnel.credit`。
 *  - 完整性：入站 seq 缺口/重复/非整数 → 立即 `tunnel.abort{reason:"seq-gap"}`；
 *    窗口耗尽且 `stallMs` 内无任何入站帧 → `tunnel.abort{reason:"client-stall"}`；
 *    每条 http 流另按会话 `limits.httpIdleMs` 做无进展兜底：httpIdleMs 内既无任何入站帧
 *    （credit/data/eof/abort）也无本流出站进展（head 已发 / pump 又发出一块 data）
 *    → `tunnel.abort{reason:"client-idle"}`（双向口径；ws 流不设此兜底，契约 §5.15.6）。
 *  - `http` 流**不得**发 `tunnel.eof`（§5.15.2 补订）：只有 `ws` 流保留半关闭语义；
 *    中止 http 流一律用 `tunnel.abort`。
 *  - 生命周期（§5.15.5）：链路断开/重连/peer-left、`web.close`、重新 `web.session`
 *    → 立即销毁全部流且**不发消息**（本地 reset 事件交给消费方）。
 *
 * 本文件不做任何 Android 依赖，也不起回环代理（那是 LoopbackProxy 的职责）。
 * 日志绝不打印 bearer、请求头原文或响应体。
 */
package dsh.rc.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.security.SecureRandom
import java.util.ArrayDeque
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.Condition
import java.util.concurrent.locks.ReentrantLock
import kotlin.math.max
import kotlin.math.min

/** Web 隧道客户端异常（协议/状态错误）。 */
open class TunnelException(message: String) : Exception(message)

/** 隧道流已结束 / 会话已重置时对阻塞发送方的通知。 */
class TunnelStreamClosedException(reason: String) : TunnelException("stream closed: $reason")

/**
 * `web.session` 失败（契约 §5.15.1 `web-unavailable`）。
 * `reason` ∈ [WebTunnelUnavailable] 的六种取值之一。
 */
class WebTunnelUnavailableException(val reason: String) : TunnelException("web-unavailable: $reason")

/** `web-unavailable` 的六种原因（契约 §5.15.1）。 */
object WebTunnelUnavailable {
    const val NO_WEBSERVER: String = "no-webserver"
    const val NO_CONNECTION: String = "no-connection"
    const val DISABLED: String = "disabled"
    const val NO_AUTH_PROVIDER: String = "no-auth-provider"
    const val NOT_READY: String = "not-ready"
    const val RELAY_NO_VOLATILE: String = "relay-no-volatile"

    /** 客户端已知的六种原因（宿主理论上只会回其中一种）。 */
    val ALL: Set<String> = setOf(
        NO_WEBSERVER, NO_CONNECTION, DISABLED, NO_AUTH_PROVIDER, NOT_READY, RELAY_NO_VOLATILE
    )
}

/**
 * 宿主在 web.session 里下发的限额（契约 §5.15.1）。**严格按回包使用，不写死常量**；
 * 任一字段缺失 / 非正数 → 视为 malformed value。
 */
data class WebTunnelLimits(
    val chunkBytes: Int,
    val windowBytes: Int,
    val maxInFlightBytes: Int,
    val maxStreams: Int,
    val maxHeadBytes: Int,
    val connectTimeoutMs: Long,
    val headTimeoutMs: Long,
    val httpIdleMs: Long
) {
    companion object {
        /**
         * 严格的整数字段：必须是 JSON 数字（**非字符串**）、整数（无小数/指数）、
         * 且落在 `1..Int.MAX_VALUE`。字符串 "262144"、262144.9、4294967297（溢出 Int）都判 malformed。
         */
        private fun strictPositiveInt(o: JsonObject, key: String): Int? {
            val el = o[key] as? JsonPrimitive ?: return null
            if (el.isString) return null
            val v = el.longOrNull ?: return null
            if (v < 1L || v > Int.MAX_VALUE.toLong()) return null
            return v.toInt()
        }

        /** 严格的非负超时字段：JSON 整数（非字符串），范围 `0..Long.MAX_VALUE`。 */
        private fun strictNonNegativeLong(o: JsonObject, key: String): Long? {
            val el = o[key] as? JsonPrimitive ?: return null
            if (el.isString) return null
            val v = el.longOrNull ?: return null
            if (v < 0L) return null
            return v
        }

        fun fromJson(o: JsonObject): WebTunnelLimits {
            val chunkBytes = strictPositiveInt(o, "chunkBytes")
                ?: throw TunnelException("web.session: malformed limits (chunkBytes)")
            val windowBytes = strictPositiveInt(o, "windowBytes")
                ?: throw TunnelException("web.session: malformed limits (windowBytes)")
            val maxInFlightBytes = strictPositiveInt(o, "maxInFlightBytes")
                ?: throw TunnelException("web.session: malformed limits (maxInFlightBytes)")
            val maxStreams = strictPositiveInt(o, "maxStreams")
                ?: throw TunnelException("web.session: malformed limits (maxStreams)")
            val maxHeadBytes = strictPositiveInt(o, "maxHeadBytes")
                ?: throw TunnelException("web.session: malformed limits (maxHeadBytes)")
            val connectTimeoutMs = strictNonNegativeLong(o, "connectTimeoutMs")
                ?: throw TunnelException("web.session: malformed limits (connectTimeoutMs)")
            val headTimeoutMs = strictNonNegativeLong(o, "headTimeoutMs")
                ?: throw TunnelException("web.session: malformed limits (headTimeoutMs)")
            val httpIdleMs = strictNonNegativeLong(o, "httpIdleMs")
                ?: throw TunnelException("web.session: malformed limits (httpIdleMs)")
            return WebTunnelLimits(
                chunkBytes = chunkBytes,
                windowBytes = windowBytes,
                maxInFlightBytes = maxInFlightBytes,
                maxStreams = maxStreams,
                maxHeadBytes = maxHeadBytes,
                connectTimeoutMs = connectTimeoutMs,
                headTimeoutMs = headTimeoutMs,
                httpIdleMs = httpIdleMs
            )
        }
    }
}

/** 一次成功的 Web 会话（契约 §5.15.1）。`auth` 是 bearer，**绝不写日志**。 */
data class WebTunnelSession(
    val origin: String,
    val auth: String,
    val dshVersion: String,
    val limits: WebTunnelLimits
)

/** 宿主→客户端 abort reason（契约 §5.15.4）；客户端只把它原样暴露给消费方。 */
object TunnelAbortReason {
    const val CONNECT_FAILED: String = "connect-failed"
    const val HEAD_TIMEOUT: String = "head-timeout"
    const val HEAD_TOO_LARGE: String = "head-too-large"
    const val BAD_HEAD: String = "bad-head"
    const val TOO_MANY_STREAMS: String = "too-many-streams"
    const val UNKNOWN_STREAM: String = "unknown-stream"
    const val SEQ_GAP: String = "seq-gap"
    const val WINDOW_EXCEEDED: String = "window-exceeded"
    const val IDLE_TIMEOUT: String = "idle-timeout"
    const val UPSTREAM_RESET: String = "upstream-reset"
    const val BAD_PAYLOAD: String = "bad-payload"
    const val NO_WEBSERVER: String = "no-webserver"

    // 客户端→宿主（契约 §5.15.6）
    const val CLIENT_ABORT: String = "client-abort"
    const val CLIENT_STALL: String = "client-stall"
    /** http 流在 httpIdleMs 内没有任何入站帧（契约 §5.15.6「http 无进展兜底」）；ws 不设。 */
    const val CLIENT_IDLE: String = "client-idle"
    const val CLIENT_RESET: String = "client-reset"
}

/** 隧道流事件（由 [TunnelStream.takeEvent] / [TunnelStream.pollEvent] 取走）。 */
sealed class TunnelEvent {
    /** 宿主发来的一块有序数据（已校验 seq 与 canonical base64）。 */
    class Data(val bytes: ByteArray) : TunnelEvent()

    /** 宿主半关闭（`tunnel.eof`）；此前排队的 Data 事件仍按序可取。 */
    object Eof : TunnelEvent()

    /** 该流被 abort（宿主原因原样给出，或本地 seq-gap / client-stall / client-abort）。 */
    class Abort(val reason: String) : TunnelEvent()

    /** 链路/session 重置（契约 §5.15.5，不发消息）：流已死。 */
    class Reset(val reason: String) : TunnelEvent()
}

/**
 * WebTunnel 依赖的最小链路面（便于纯 JVM 单测注入假链路；生产实现是 [DshrcLink]）。
 * 见 `LinkTunnelTransport`。
 */
interface WebTunnelTransport {
    val relayCaps: StateFlow<Set<String>>
    fun sendMessage(type: String, payload: JsonObject, volatile: Boolean): Boolean
    suspend fun request(type: String, payload: JsonObject, timeoutMs: Long, volatile: Boolean): JsonObject
    fun addMessageListener(l: (DshrcMsg) -> Unit)
    fun removeMessageListener(l: (DshrcMsg) -> Unit)
    fun addResetListener(l: (String) -> Unit)
    fun removeResetListener(l: (String) -> Unit)
}

/** DshrcLink → WebTunnelTransport 适配器（只有它会碰 Link 的 volatile/原始监听 API）。 */
internal class LinkTunnelTransport(private val link: DshrcLink) : WebTunnelTransport {
    override val relayCaps: StateFlow<Set<String>> get() = link.relayCaps
    override fun sendMessage(type: String, payload: JsonObject, volatile: Boolean): Boolean =
        link.sendMessage(type, payload, volatile)
    override suspend fun request(type: String, payload: JsonObject, timeoutMs: Long, volatile: Boolean): JsonObject =
        link.request(type, payload, timeoutMs, volatile)
    override fun addMessageListener(l: (DshrcMsg) -> Unit) = link.addMessageListener(l)
    override fun removeMessageListener(l: (DshrcMsg) -> Unit) = link.removeMessageListener(l)
    override fun addResetListener(l: (String) -> Unit) = link.addResetListener(l)
    override fun removeResetListener(l: (String) -> Unit) = link.removeResetListener(l)
}

/**
 * Web 隧道客户端（契约 §5.15.1 / §5.15.2 / §5.15.4 / §5.15.5）。
 *
 * 用法（UI / 回环代理）：
 * ```
 * val tunnel = WebTunnel(link)              // 自动挂上 link 的原始消息监听与代次失效通知
 * val session = tunnel.openSession()        // 失败抛 WebTunnelUnavailableException / LinkException
 * val stream = tunnel.openStream("http")    // 一条请求一条 http 流；Upgrade 用 "ws"
 * tunnel.closeSession()                     // 发 web.close 并销毁全部本地流
 * ```
 *
 * @param link   已建立的 [DshrcLink]（纯 JVM 单测可用 internal 构造器注入假 transport）
 * @param stallMs 停滞检测阈值（契约 §5.15.6，默认 15000ms）
 */
class WebTunnel internal constructor(
    private val transport: WebTunnelTransport,
    val stallMs: Long
) {
    constructor(link: DshrcLink, stallMs: Long = DEFAULT_STALL_MS) : this(LinkTunnelTransport(link), stallMs)

    companion object {
        const val DEFAULT_STALL_MS: Long = 15_000L
        const val DEFAULT_SESSION_TIMEOUT_MS: Long = 15_000L
        const val KIND_HTTP: String = "http"
        const val KIND_WS: String = "ws"
    }

    private val lock = ReentrantLock()

    /** 活流表（含已开未结束的流；eof/abort/reset 后立刻移出）。 */
    private val streams = LinkedHashMap<String, TunnelStream>()

    private var globalInFlight = 0L
    private var rrCursor = 0
    private var pumping = false
    private var pumpAgain = false
    private var nextStreamCounter = 0L
    private val idSalt: String = randomHex(4)

    /** 待通知的外部 reset（在释放锁之后派发，避免锁内回调）。 */
    private val pendingResets = ArrayDeque<String>()

    private val timer: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "dsh-web-tunnel-timer").apply { isDaemon = true }
    }

    private var disposed = false

    @Volatile private var sessionEpochValue = 0L

    private val _session = MutableStateFlow<WebTunnelSession?>(null)

    /** 当前 Web 会话；null = 没有会话（未打开 / 已关闭 / 链路重置）。 */
    val session: StateFlow<WebTunnelSession?> = _session.asStateFlow()

    private val _unavailable = MutableStateFlow<String?>(null)

    /** 最近一次 `web-unavailable` 原因（六种之一）；null = 正常 / 尚未失败。 */
    val unavailable: StateFlow<String?> = _unavailable.asStateFlow()

    /** 会话纪元：每次成功 openSession / closeSession / 链路重置时递增（401 重放去重用）。 */
    val sessionEpoch: Long get() = sessionEpochValue

    private val sessionResetListeners = CopyOnWriteArrayList<(String) -> Unit>()

    private val rawListener: (DshrcMsg) -> Unit = { msg -> onTransportMessage(msg) }
    private val linkResetListener: (String) -> Unit = { reason -> onTransportReset(reason) }

    init {
        transport.addMessageListener(rawListener)
        transport.addResetListener(linkResetListener)
    }

    /**
     * 注册「链路级重置」回调（链路断开/重连/stop/peer-left）：此时 session 已失效、
     * 全部流已销毁（不发消息），回调方（回环代理）应停代理并关掉浏览器连接。
     * 注意：`openSession` / `closeSession` 不触发此回调。
     */
    fun addResetListener(l: (String) -> Unit) {
        sessionResetListeners.addIfAbsent(l)
    }

    fun removeResetListener(l: (String) -> Unit) {
        sessionResetListeners.remove(l)
    }

    /** 当前活流数。 */
    val activeStreamCount: Int get() = locked { streams.size }

    private fun volatileFlag(): Boolean =
        transport.relayCaps.value.contains(Protocol.CAP_VOLATILE)

    private fun notifySessionReset(reason: String) {
        for (l in sessionResetListeners) {
            try {
                l(reason)
            } catch (e: Exception) {
                // 回调异常不能破坏隧道状态机
            }
        }
    }

    /**
     * 在锁内执行；释放锁之后统一派发由本次操作触发的链路级 reset 通知。
     * 流事件入队（LinkedBlockingQueue）是非阻塞的，可以在锁内完成。
     */
    private inline fun <T> locked(block: () -> T): T {
        var resets: List<String> = emptyList()
        lock.lock()
        try {
            return block()
        } finally {
            if (pendingResets.isNotEmpty()) {
                resets = pendingResets.toList()
                pendingResets.clear()
            }
            lock.unlock()
            for (r in resets) notifySessionReset(r)
        }
    }

    // ---- 会话（契约 §5.15.1） ----

    /**
     * 打开/刷新 Web 会话。
     *
     * 1. 先销毁本地全部流（不发消息；宿主侧收到 `web.session` 也会重置全部流）。
     * 2. `relayCaps` 不含 `volatile` → 直接抛 [WebTunnelUnavailableException]（reason=relay-no-volatile），
     *    **不发** `web.session`。
     * 3. 发送 `web.session`（volatile=true，因为上面已确认 caps 含 volatile），解析
     *    `{origin, auth, dshVersion, limits}`；limits 严格按回包。
     * 4. 宿主回 `error.code = "web-unavailable"` → `_unavailable` 记录 message（六种之一）
     *    并抛 [WebTunnelUnavailableException]。
     */
    suspend fun openSession(timeoutMs: Long = DEFAULT_SESSION_TIMEOUT_MS): WebTunnelSession {
        if (disposed) throw TunnelException("web tunnel disposed")
        locked {
            destroyAllStreamsLocked("web.session", sendAbort = false)
            _session.value = null
            sessionEpochValue += 1
        }
        if (!volatileFlag()) {
            _unavailable.value = WebTunnelUnavailable.RELAY_NO_VOLATILE
            throw WebTunnelUnavailableException(WebTunnelUnavailable.RELAY_NO_VOLATILE)
        }
        val value = try {
            transport.request(Protocol.MSG_WEB_SESSION, JsonObject(emptyMap()), timeoutMs, true)
        } catch (e: LinkException) {
            if (e.code == Protocol.ERR_WEB_UNAVAILABLE) {
                val reason = e.detail.ifEmpty { (e.message ?: "").substringAfter(": ", "") }
                _unavailable.value = reason
                throw WebTunnelUnavailableException(reason)
            }
            throw e
        }
        val origin = value.strOrNull("origin")
        val auth = value.strOrNull("auth")
        val limitsObj = value.objOrNull("limits")
        if (origin.isNullOrEmpty() || auth.isNullOrEmpty() || limitsObj == null) {
            throw TunnelException("web.session: malformed value")
        }
        val limits = WebTunnelLimits.fromJson(limitsObj)
        val sess = WebTunnelSession(
            origin = origin,
            auth = auth,
            dshVersion = value.str("dshVersion"),
            limits = limits
        )
        locked {
            _session.value = sess
            _unavailable.value = null
            sessionEpochValue += 1
        }
        return sess
    }

    /**
     * 关闭 Web 会话（契约 §5.15.1）：先发 `web.close`（volatile，无回包），再销毁本地全部流
     * （不发 abort 消息）。没有会话时是 no-op。
     */
    fun closeSession() {
        locked {
            val had = _session.value != null
            if (had) {
                transport.sendMessage(Protocol.MSG_WEB_CLOSE, JsonObject(emptyMap()), volatileFlag())
            }
            destroyAllStreamsLocked("web.close", sendAbort = false)
            _session.value = null
            if (had) sessionEpochValue += 1
        }
    }

    /**
     * 401 重放前调用（契约 §5.15.6）：拆掉全部本地流，并逐流发 `tunnel.abort{client-reset}`。
     * 之后由调用方重新 `openSession()`。
     */
    internal fun tearDownForReplay() {
        locked {
            destroyAllStreamsLocked(TunnelAbortReason.CLIENT_RESET, sendAbort = true)
        }
    }

    /** 完全释放：关闭会话、摘掉链路监听、停掉定时线程（之后不可再用）。 */
    fun dispose() {
        closeSession()
        transport.removeMessageListener(rawListener)
        transport.removeResetListener(linkResetListener)
        locked {
            disposed = true
            destroyAllStreamsLocked("dispose", sendAbort = false)
        }
        timer.shutdownNow()
    }

    // ---- 流（契约 §5.15.2） ----

    /**
     * 开一条流（发送 `tunnel.open{id, kind}`）。`kind` ∈ "http" | "ws"。
     * 没有会话 / 链路已断 → 抛 [TunnelException] / [TunnelStreamClosedException]。
     * 流 id 由客户端生成：`s<计数>-<随机盐>`，满足 `[A-Za-z0-9_-]{1,64}`，
     * 在本实例（同一链路代次内）唯一。
     */
    fun openStream(kind: String): TunnelStream {
        if (kind != KIND_HTTP && kind != KIND_WS) throw TunnelException("bad stream kind: $kind")
        return locked {
            if (disposed) throw TunnelException("web tunnel disposed")
            val sess = _session.value ?: throw TunnelException("no web session")
            nextStreamCounter += 1
            val id = "s$nextStreamCounter-$idSalt"
            if (!STREAM_ID_REGEX.matches(id)) throw TunnelException("bad stream id")
            val stream = TunnelStream(this, id, kind, sess.limits, lock.newCondition())
            streams[id] = stream
            val payload = buildJsonObject {
                put("id", id)
                put("kind", kind)
            }
            val ok = transport.sendMessage(Protocol.MSG_TUNNEL_OPEN, payload, volatileFlag())
            if (!ok) {
                streams.remove(id)
                stream.active = false
                handleLinkFailureLocked()
                throw TunnelStreamClosedException("link-down")
            }
            // 契约 §5.15.6：http 流从建立起就按 httpIdleMs 做无进展兜底（ws 不设）。
            rescheduleHttpIdleLocked(stream)
            stream
        }
    }

    internal fun isStreamActive(s: TunnelStream): Boolean = locked { s.active }

    internal fun streamSendHead(s: TunnelStream, head: String) {
        locked {
            if (!s.active) throw TunnelStreamClosedException(s.closedReason ?: "closed")
            if (s.headSent) throw TunnelException("tunnel.head already sent")
            if (!head.endsWith("\r\n\r\n")) throw TunnelException("bad-head")
            // 契约 §5.15.3：整段 head ≤ maxHeadBytes（客户端预检，避免白开流后被宿主 abort）。
            if (head.toByteArray(Charsets.UTF_8).size > s.limits.maxHeadBytes) throw TunnelException("head-too-large")
            s.headSent = true
            val payload = buildJsonObject {
                put("id", s.id)
                put("head", head)
            }
            val ok = transport.sendMessage(Protocol.MSG_TUNNEL_HEAD, payload, volatileFlag())
            if (!ok) {
                handleLinkFailureLocked()
                throw TunnelStreamClosedException("link-down")
            }
            // 契约 §5.15.6 补订：出站进展（tunnel.head 已发）也刷新 httpIdleMs 计时。
            s.lastOutboundAt = System.currentTimeMillis()
            rescheduleHttpIdleLocked(s)
        }
    }

    /**
     * 把字节按 `chunkBytes` 切块后排队发送（受每流窗口 / 全局在途 / 轮转调度约束）。
     * **阻塞**直到这些字节全部交给链路（或流结束抛 [TunnelStreamClosedException]）。
     */
    internal fun streamSend(s: TunnelStream, data: ByteArray) {
        if (data.isEmpty()) return
        locked {
            if (!s.active) throw TunnelStreamClosedException(s.closedReason ?: "closed")
            if (!s.headSent) throw TunnelException("tunnel.data before tunnel.head")
            var off = 0
            while (off < data.size) {
                val n = min(s.limits.chunkBytes, data.size - off)
                s.outQueue.addLast(data.copyOfRange(off, off + n))
                off += n
            }
            s.enqueuedBytes += data.size
            val target = s.enqueuedBytes
            pumpLocked()
            while (s.sentBytes < target) {
                if (!s.active) throw TunnelStreamClosedException(s.closedReason ?: "closed")
                s.drainCondition.await()
            }
        }
    }

    /**
     * 本方向半关闭（`tunnel.eof`，无回包）。之后不再发 data。
     *
     * 契约 §5.15.2 补订：**只有 `ws` 流**保留半关闭语义；`http` 流一律**不发** `tunnel.eof`
     * （请求体由 Content-Length / chunked 定界；对端 Node HTTP 上游在响应前收到 FIN 会直接
     * 结束连接导致 0 字节响应 → 502）。因此对 http 流调用本方法是 no-op；中止 http 流用 abort。
     */
    internal fun streamEof(s: TunnelStream) {
        if (s.kind != KIND_WS) return
        locked {
            if (!s.active || s.eofSent) return
            s.eofSent = true
            val ok = transport.sendMessage(Protocol.MSG_TUNNEL_EOF, jsonOf("id" to s.id), volatileFlag())
            if (!ok) handleLinkFailureLocked()
        }
    }

    /** 客户端主动 abort（契约 §5.15.6：client-abort / client-reset 等短串）。 */
    internal fun streamAbort(s: TunnelStream, reason: String) {
        val r = reason.ifEmpty { TunnelAbortReason.CLIENT_ABORT }
        locked {
            if (!s.active) return
            failStreamLocked(s, r, sendAbort = true)
        }
    }

    /**
     * 消费方把收到的字节真正交给目标 socket 之后调用（契约 §5.15.4）：累计到
     * ≥ windowBytes 的一半（向上取整）时回一次 `tunnel.credit`，避免逐块 ack。
     */
    internal fun streamMarkDelivered(s: TunnelStream, bytes: Int) {
        if (bytes <= 0) return
        locked {
            if (!s.active) {
                s.deliveredPending = 0
                return
            }
            val taken = min(bytes.toLong(), s.recvPending)
            s.recvPending -= taken
            // 只按真实收到过的字节记账：消费方多报（bytes > recvPending）不会多发 credit。
            s.deliveredPending += taken
            val threshold = max(1, (s.limits.windowBytes + 1) / 2)
            if (s.deliveredPending >= threshold) {
                val n = s.deliveredPending
                s.deliveredPending = 0
                val ok = transport.sendMessage(
                    Protocol.MSG_TUNNEL_CREDIT,
                    jsonOf("id" to s.id, "bytes" to n),
                    volatileFlag()
                )
                if (!ok) handleLinkFailureLocked()
            }
        }
    }

    // ---- 轮转调度 / 窗口（契约 §5.15.4） ----

    /**
     * 轮转发送：每一轮给每条有待发数据的流各发一块（≤ chunkBytes），受
     * `windowBytes - sendOutstanding` 与 `maxInFlightBytes - globalInFlight` 约束。
     * 大流占满自己的窗口后不会阻塞小流（小流仍可用剩余全局额度）。
     * @return false = 发送时发现链路已断（已重置全部流）
     */
    private fun pumpLocked(): Boolean {
        if (pumping) {
            pumpAgain = true
            return true
        }
        if (streams.isEmpty()) return true
        pumping = true
        try {
            do {
                pumpAgain = false
                var progressed = true
                while (progressed) {
                    progressed = false
                    val list = streams.values.toList()
                    val n = list.size
                    if (n == 0) break
                    var k = 0
                    while (k < n) {
                        val idx = (rrCursor + k) % n
                        val s = list[idx]
                        if (!s.active || s.outQueue.isEmpty()) {
                            k++
                            continue
                        }
                        val lim = s.limits
                        val windowRoom = lim.windowBytes.toLong() - s.sendOutstanding
                        val globalRoom = lim.maxInFlightBytes.toLong() - globalInFlight
                        val room = min(min(windowRoom, globalRoom), lim.chunkBytes.toLong())
                        if (room <= 0) {
                            k++
                            continue
                        }
                        val head = s.outQueue.first()
                        val take = min(room, head.size.toLong()).toInt()
                        val slice: ByteArray
                        if (take == head.size) {
                            s.outQueue.removeFirst()
                            slice = head
                        } else {
                            slice = head.copyOfRange(0, take)
                            s.outQueue.removeFirst()
                            s.outQueue.addFirst(head.copyOfRange(take, head.size))
                        }
                        s.sendSeq += 1
                        val seq = s.sendSeq
                        s.sendOutstanding += take
                        globalInFlight += take
                        s.sentBytes += take
                        s.bytesSent += take
                        rrCursor = (idx + 1) % n
                        val payload = buildJsonObject {
                            put("id", s.id)
                            put("seq", seq)
                            put("data", Base64.getEncoder().encodeToString(slice))
                        }
                        val ok = transport.sendMessage(Protocol.MSG_TUNNEL_DATA, payload, volatileFlag())
                        if (!ok) {
                            handleLinkFailureLocked()
                            return false
                        }
                        if (s.outQueue.isEmpty()) s.drainCondition.signalAll()
                        // 契约 §5.15.6 补订：调度器又发出一块 tunnel.data 也是出站进展（刷新 httpIdleMs）。
                        s.lastOutboundAt = System.currentTimeMillis()
                        rescheduleHttpIdleLocked(s)
                        // 契约 §5.15.6：已发未归还 ≥ 窗口时启用停滞检测。
                        rescheduleStallLocked(s)
                        progressed = true
                        k++
                    }
                }
            } while (pumpAgain && streams.isNotEmpty())
            return true
        } finally {
            pumping = false
        }
    }

    /** 入站帧到达（credit / data）：刷新停滞计时与 http 空闲计时并重排。 */
    private fun touchInboundLocked(s: TunnelStream) {
        s.lastInboundAt = System.currentTimeMillis()
        rescheduleStallLocked(s)
        rescheduleHttpIdleLocked(s)
    }

    /**
     * 契约 §5.15.6「http 无进展兜底」（补订：**双向**）：每条 **http** 流镜像宿主空闲口径——
     * `limits.httpIdleMs` 内既没有收到任何入站帧（credit / data / eof / abort），
     * 本流也没有出站进展（`tunnel.head` 已发 / 调度器又发出一块 `tunnel.data`）→
     * `tunnel.abort{reason:"client-idle"}` 并销毁该流。出站也算进展与宿主 idle-timeout
     * （双向无数据）对称：慢速上传期间宿主会续期，客户端不得因迟迟收不到 credit 而误杀健康流。
     * `ws` 流不设（长连接可长时间静默）。该计时与 client-stall 独立：stall 只在窗口耗尽时计时。
     */
    private fun rescheduleHttpIdleLocked(s: TunnelStream) {
        s.idleFuture?.cancel(false)
        s.idleFuture = null
        if (!s.active || disposed) return
        if (s.kind != KIND_HTTP) return
        val idleMs = s.limits.httpIdleMs
        if (idleMs <= 0L) return
        val wait = idleMs - (System.currentTimeMillis() - max(s.lastInboundAt, s.lastOutboundAt))
        if (wait <= 0L) {
            failStreamLocked(s, TunnelAbortReason.CLIENT_IDLE, sendAbort = true)
            return
        }
        try {
            s.idleFuture = timer.schedule({ onHttpIdleTimer(s) }, wait, TimeUnit.MILLISECONDS)
        } catch (e: Exception) {
            // timer 已关闭（dispose）→ 忽略
        }
    }

    private fun onHttpIdleTimer(s: TunnelStream) {
        locked {
            if (!s.active) return@locked
            if (s.kind != KIND_HTTP) return@locked
            val idleMs = s.limits.httpIdleMs
            if (idleMs <= 0L) return@locked
            val elapsed = System.currentTimeMillis() - max(s.lastInboundAt, s.lastOutboundAt)
            if (elapsed + 5 < idleMs) {
                rescheduleHttpIdleLocked(s)
                return@locked
            }
            failStreamLocked(s, TunnelAbortReason.CLIENT_IDLE, sendAbort = true)
        }
    }

    /**
     * 停滞检测（契约 §5.15.6）：某流已发未归还 ≥ 窗口，且 `stallMs` 内没有任何
     * credit / data / eof / abort → `tunnel.abort{reason:"client-stall"}` 并销毁该流。
     */
    private fun rescheduleStallLocked(s: TunnelStream) {
        s.stallFuture?.cancel(false)
        s.stallFuture = null
        if (!s.active || disposed) {
            s.stallSince = 0L
            return
        }
        if (s.sendOutstanding < s.limits.windowBytes.toLong()) {
            s.stallSince = 0L
            return
        }
        val now = System.currentTimeMillis()
        // 计时从「窗口变满」与「最近一次入站帧」两者中较晚的时刻起算：
        // 流可能因全局额度/排队等待很久才发出第一块，不能拿建流时间当超时起点。
        if (s.stallSince == 0L) s.stallSince = now
        val base = max(s.stallSince, s.lastInboundAt)
        val wait = stallMs - (now - base)
        if (wait <= 0) {
            failStreamLocked(s, TunnelAbortReason.CLIENT_STALL, sendAbort = true)
            return
        }
        try {
            s.stallFuture = timer.schedule({ onStallTimer(s) }, wait, TimeUnit.MILLISECONDS)
        } catch (e: Exception) {
            // timer 已关闭（dispose）→ 忽略
        }
    }

    private fun onStallTimer(s: TunnelStream) {
        locked {
            if (!s.active) return@locked
            if (s.sendOutstanding < s.limits.windowBytes.toLong()) return@locked
            val now = System.currentTimeMillis()
            val base = max(s.stallSince, s.lastInboundAt)
            if (now - base + 5 < stallMs) {
                rescheduleStallLocked(s)
                return@locked
            }
            failStreamLocked(s, TunnelAbortReason.CLIENT_STALL, sendAbort = true)
        }
    }

    // ---- 入站消息（宿主 → 客户端，契约 §5.15.2） ----

    private fun onTransportMessage(msg: DshrcMsg) {
        val type = msg.type
        if (!type.startsWith("tunnel.")) return
        val payload = msg.payload
        val id = payload.strOrNull("id") ?: return
        locked {
            // 未知 / 已结束 id：忽略（宿主会对未知 id 回 unknown-stream，客户端不再回应）。
            val s = streams[id] ?: return@locked
            when (type) {
                Protocol.MSG_TUNNEL_DATA -> onDataLocked(s, payload)
                Protocol.MSG_TUNNEL_CREDIT -> onCreditLocked(s, payload)
                Protocol.MSG_TUNNEL_EOF -> onEofLocked(s)
                Protocol.MSG_TUNNEL_ABORT -> onHostAbortLocked(s, payload)
                else -> Unit // 未知 tunnel.* 子类型：消费但忽略（前向兼容）
            }
        }
    }

    private fun strictLong(el: JsonElement?): Long? {
        val p = el as? JsonPrimitive ?: return null
        // 只接受 JSON 数字且为整数（字符串 "1" / 小数 1.0 都算非整数 → seq-gap）。
        if (p.isString) return null
        return p.longOrNull
    }

    private fun onDataLocked(s: TunnelStream, payload: JsonObject) {
        val seq = strictLong(payload["seq"])
        if (seq == null || seq <= 0 || seq != s.recvSeq + 1) {
            // 契约 §5.15.4 / §5.15.6：缺口 / 重复 / 非整数 → 立即 seq-gap 并销毁该流。
            failStreamLocked(s, TunnelAbortReason.SEQ_GAP, sendAbort = true)
            return
        }
        val dataEl = payload["data"]
        if (dataEl !is JsonPrimitive || !dataEl.isString) {
            failStreamLocked(s, TunnelAbortReason.CLIENT_ABORT, sendAbort = true)
            return
        }
        val data = dataEl.content
        val decoded: ByteArray? = try {
            val b = Base64.getDecoder().decode(data)
            // canonical 标准 base64：重新编码必须逐字相等（无省略填充 / 无多余位）。
            if (Base64.getEncoder().encodeToString(b) != data) null else b
        } catch (e: IllegalArgumentException) {
            null
        }
        if (decoded == null || decoded.size > s.limits.chunkBytes) {
            failStreamLocked(s, TunnelAbortReason.CLIENT_ABORT, sendAbort = true)
            return
        }
        if (s.recvPending + decoded.size > s.limits.windowBytes.toLong()) {
            // 宿主越过接收窗口（协议违例）；防御性销毁。
            failStreamLocked(s, TunnelAbortReason.CLIENT_ABORT, sendAbort = true)
            return
        }
        s.recvSeq = seq
        s.bytesReceived += decoded.size
        s.recvPending += decoded.size
        s.events.add(TunnelEvent.Data(decoded))
        touchInboundLocked(s)
    }

    private fun onCreditLocked(s: TunnelStream, payload: JsonObject) {
        // 任何入站 credit 帧都算「有入站进展」（重置 httpIdleMs / stallMs 计时）。
        touchInboundLocked(s)
        val bytes = strictLong(payload["bytes"])
        if (bytes == null || bytes <= 0) return // 非法归还：忽略，不破坏记账
        val actual = min(bytes, s.sendOutstanding)
        s.sendOutstanding -= actual
        globalInFlight = max(0, globalInFlight - actual)
        pumpLocked()
    }

    private fun onEofLocked(s: TunnelStream) {
        if (!s.active) return
        s.recvEnded = true
        s.closedReason = "eof"
        s.events.add(TunnelEvent.Eof)
        finishStreamLocked(s)
        // 结束的流释放了全局在途额度 → 让其它被全局额度挡住的流继续发送。
        pumpLocked()
    }

    private fun onHostAbortLocked(s: TunnelStream, payload: JsonObject) {
        if (!s.active) return
        // 宿主 abort reason 原样暴露（connect-failed / bad-head / too-many-streams / …）。
        val reason = payload.strOrNull("reason") ?: "unknown"
        s.closedReason = reason
        s.events.add(TunnelEvent.Abort(reason))
        finishStreamLocked(s)
        // 释放该流的全局在途额度并唤醒其它流。
        pumpLocked()
    }

    /** 本地主动中止（seq-gap / client-stall / 代理 abort）：先记 inactive，再发 abort 帧。 */
    private fun failStreamLocked(s: TunnelStream, reason: String, sendAbort: Boolean) {
        if (!s.active) return
        s.closedReason = reason
        finishStreamLocked(s)
        s.events.add(TunnelEvent.Abort(reason))
        if (sendAbort) {
            val ok = transport.sendMessage(
                Protocol.MSG_TUNNEL_ABORT,
                jsonOf("id" to s.id, "reason" to reason),
                volatileFlag()
            )
            if (!ok) {
                handleLinkFailureLocked()
                return
            }
        }
        // 该流释放的全局在途额度要立刻给其它流使用（否则被全局额度挡住的流会饿死）。
        pumpLocked()
    }

    /** 把流移出活流表、唤醒等待中的发送方；不发任何消息、不追加事件。 */
    private fun finishStreamLocked(s: TunnelStream) {
        s.active = false
        if (streams[s.id] === s) streams.remove(s.id)
        s.stallFuture?.cancel(false)
        s.stallFuture = null
        s.idleFuture?.cancel(false)
        s.idleFuture = null
        if (s.sendOutstanding > 0) {
            globalInFlight = max(0, globalInFlight - s.sendOutstanding)
            s.sendOutstanding = 0
        }
        s.outQueue.clear()
        s.drainCondition.signalAll()
    }

    /**
     * 销毁全部活流（契约 §5.15.5）：默认**不发消息**；`sendAbort=true` 仅用于 401 重放前的
     * `client-reset` 拆除。每个流收到一个 [TunnelEvent.Reset]。
     */
    private fun destroyAllStreamsLocked(reason: String, sendAbort: Boolean) {
        val list = streams.values.toList()
        if (sendAbort) {
            for (s in list) {
                transport.sendMessage(
                    Protocol.MSG_TUNNEL_ABORT,
                    jsonOf("id" to s.id, "reason" to reason),
                    volatileFlag()
                )
            }
        }
        for (s in list) {
            if (!s.active) continue
            s.closedReason = reason
            finishStreamLocked(s)
            s.events.add(TunnelEvent.Reset(reason))
        }
        streams.clear()
        globalInFlight = 0
    }

    /** 链路级失效（发送失败兜底 / 链路 reset）：销毁全部流、清会话、排队外部 reset 通知。 */
    private fun handleLinkFailureLocked(reason: String = "link-down") {
        val had = _session.value != null || streams.isNotEmpty()
        destroyAllStreamsLocked(reason, sendAbort = false)
        if (_session.value != null) {
            _session.value = null
            sessionEpochValue += 1
        }
        if (had && reason != "connect") pendingResets.add(reason)
    }

    /** 来自 Link 的代次失效通知（重连/断线/stop/peer-left）。 */
    private fun onTransportReset(reason: String) {
        locked {
            handleLinkFailureLocked(reason)
        }
    }

    private fun randomHex(bytes: Int): String {
        val b = ByteArray(bytes)
        SecureRandom().nextBytes(b)
        val sb = StringBuilder(bytes * 2)
        for (x in b) {
            val v = x.toInt() and 0xFF
            sb.append("0123456789abcdef"[v ushr 4])
            sb.append("0123456789abcdef"[v and 0x0F])
        }
        return sb.toString()
    }
}

/**
 * 一条隧道流（契约 §5.15.2 / §5.15.4）。
 *
 * 消费方（回环代理）：
 *  - 用 [sendHead] → [send]（可多次）发送请求；[eof] 只对 `ws` 流有效（http 流 no-op，§5.15.2）；
 *  - 用 [takeEvent] / [pollEvent] 取宿主数据，把每块 Data 写进目标 socket 后调用
 *    [markDelivered] 归还接收窗口；
 *  - [abort] 主动中止；[Eof]/[Abort]/[Reset] 表示流已结束。
 *
 * 线程安全：所有方法可在任意线程调用；[send] 会阻塞直到字节交给链路或流结束。
 */
class TunnelStream internal constructor(
    private val owner: WebTunnel,
    val id: String,
    val kind: String,
    internal val limits: WebTunnelLimits,
    internal val drainCondition: Condition
) {
    internal var active: Boolean = true
    internal var headSent: Boolean = false
    internal var eofSent: Boolean = false
    internal var recvEnded: Boolean = false
    internal var sendSeq: Long = 0L
    internal var recvSeq: Long = 0L
    internal var sendOutstanding: Long = 0L
    /** 已收到但尚未由消费方交给目标 socket 的字节（接收窗口占用）。 */
    internal var recvPending: Long = 0L
    /** 已交给目标 socket、尚未回 credit 的累计字节（≥ 窗口一半时归还）。 */
    internal var deliveredPending: Long = 0L
    internal var enqueuedBytes: Long = 0L
    internal var sentBytes: Long = 0L
    internal var bytesSent: Long = 0L
    internal var bytesReceived: Long = 0L
    internal var lastInboundAt: Long = System.currentTimeMillis()
    /** 最近一次出站进展（tunnel.head 发出 / pump 发出一块 tunnel.data）的时刻；0 = 尚无。 */
    internal var lastOutboundAt: Long = 0L
    /** 窗口变满（sendOutstanding ≥ windowBytes）的起始时刻；0 = 当前未满窗。 */
    internal var stallSince: Long = 0L
    internal var closedReason: String? = null
    internal var stallFuture: ScheduledFuture<*>? = null
    internal var idleFuture: ScheduledFuture<*>? = null
    internal val outQueue = ArrayDeque<ByteArray>()
    internal val events = LinkedBlockingQueue<TunnelEvent>()

    /** 流是否仍活着（在 WebTunnel 活流表里）。 */
    val isActive: Boolean get() = owner.isStreamActive(this)

    /**
     * 发送 `tunnel.head{id, head}`（每流一次；必须在 data 之前）。head 必须是以
     * CRLFCRLF 结尾的完整请求头，UTF-8 字节数 ≤ `limits.maxHeadBytes`。
     */
    fun sendHead(head: String) = owner.streamSendHead(this, head)

    /** 发送字节（按 chunkBytes 切块、受窗口/全局/轮转调度约束；阻塞直到交给链路）。 */
    fun send(data: ByteArray) = owner.streamSend(this, data)

    /** 本方向半关闭：发 `tunnel.eof`。仅 `ws` 流有效；`http` 流为 no-op（§5.15.2 补订，中止用 [abort]）。 */
    fun eof() = owner.streamEof(this)

    /** 主动中止该流：发 `tunnel.abort{id, reason}`（默认 client-abort）并销毁。 */
    fun abort(reason: String = TunnelAbortReason.CLIENT_ABORT) = owner.streamAbort(this, reason)

    /** 收到的数据交给目标 socket 后调用：累计到窗口一半再回 `tunnel.credit`（§5.15.4）。 */
    fun markDelivered(bytes: Int) = owner.streamMarkDelivered(this, bytes)

    /** 阻塞取下一个事件（流结束后仍有排队的 Data / 终止事件可取）。 */
    fun takeEvent(): TunnelEvent = events.take()

    /** 取下一个事件，最多等 `timeoutMs` 毫秒；超时返回 null。 */
    fun pollEvent(timeoutMs: Long): TunnelEvent? = events.poll(timeoutMs, TimeUnit.MILLISECONDS)

    /** 非阻塞取事件；没有返回 null。 */
    fun pollEvent(): TunnelEvent? = events.poll()
}

/** 流 id 形状（契约 §5.15.2）：1–64 位 `[A-Za-z0-9_-]`。 */
internal val STREAM_ID_REGEX: Regex = Regex("^[A-Za-z0-9_-]{1,64}$")
