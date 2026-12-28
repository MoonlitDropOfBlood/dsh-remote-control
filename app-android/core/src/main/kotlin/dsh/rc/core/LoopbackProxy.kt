/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— Web 隧道回环代理（契约 §5.15.6 / §5.15.7，纯 JVM）。
 *
 * 结构（契约 §5.15 图）：
 *   手机 WebView ─HTTP/WS─▶ 本类（127.0.0.1:<随机端口>/<随机前缀>/）
 *        ─tunnel.*（E2E，volatile）─▶ 中继 ─▶ 插件 ─TCP─▶ DSH Web 监听器
 *
 * 职责与硬性规则（§5.15.6）：
 *  - 只监听 127.0.0.1 的临时端口（port 0）；前缀每次 start() 随机（256 bit，字符集 [A-Za-z0-9_-]）。
 *  - gate：只接受 `Host: 127.0.0.1:<port>` 且路径以 `/<prefix>/` 开头（`/<prefix>` 视为 `/`）；
 *    其余一律 404（CONNECT / Host 不符 / 无前缀），不做任何转发。`//` 开头视为 400。
 *  - HTTP/1.1 keep-alive 服务端：剥掉前缀后**原样**送出请求头（保留顺序与大小写）与请求体
 *    （Content-Length / Transfer-Encoding: chunked 原样流式转发，不重新分帧）；每个请求
 *    一条 http 流。`Connection: Upgrade` + `Upgrade: websocket` → `ws` 流，升级响应与后续
 *    字节双向原样直穿（不解析 WS 帧）。
 *  - 响应头逐字回传，只允许三处改动：删 Set-Cookie / Set-Cookie2；把指向 session.origin
 *    的绝对 Location 改写成代理前缀 URL（http://127.0.0.1:<port>/<prefix>/…）；响应既无
 *    Content-Length 又无 Transfer-Encoding 且不是 HEAD/101 时补 Connection: close 并在 eof
 *    后关闭浏览器连接。绝不改 Content-Length / Transfer-Encoding / Content-Encoding。
 *  - 宿主在响应头之前 abort → 回 502；body 中途 abort → 直接断开浏览器侧连接。
 *  - 401 重放：拆掉全部流（client-reset）、重新 web.session 一次并重放该请求；请求体超过
 *    重放缓冲上限（默认 256 KiB，含原样 chunked 原始字节）时视为不可重放 → 回 502 让浏览器
 *    重试；仍 401 → 标记 unavailable("unauthorized") 并停代理。
 *    会话恢复（401 / unknown-stream）期间新到的请求排队等待恢复完成；重开失败 →
 *    unavailable（WebTunnelUnavailableException 用其 reason；其它失败用 "reauth-failed"）并停代理。
 *  - 会话过期兜底：宿主会话空闲关闭 / 宿主重置（如配对轮换）后，新流的 `tunnel.open` 会收到
 *    `tunnel.abort{reason:"unknown-stream"}`（不是 401）——同样视为「bearer/会话已失效」，
 *    拆流 + 重新 web.session 一次 + 重放该请求（仅一次；不可重放 → 502）。
 *  - 响应头逐字节回传（ISO-8859-1 往返，非 UTF-8 字节不替换）；interim 1xx（100/103 等，
 *    101 除外）原样透传给浏览器后继续解析下一个响应头。
 *  - 活流数达 maxStreams 时排队（FIFO 等待名额，排队上限 queueLimit=32，超出回 503），
 *    绝不向宿主硬开超过上限的流。
 *  - start()/stop()：仅前台运行；stop() = 销毁全部流 + 发 web.close + 关 ServerSocket 与
 *    全部浏览器连接。链路级重置（WebTunnel.addResetListener）同样立即拆流并停代理。
 *
 * 安全（§5.15.7）：日志（含 stats）不出现 bearer、请求头原文、响应体；代理不连接任何
 * 外部地址（所有字节只经 WebTunnel 的 E2E 隧道）。
 */
package dsh.rc.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URI
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ThreadFactory
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.math.max
import kotlin.math.min

/**
 * 回环代理统计快照（只含计数与 reason 键，**不含任何敏感数据**）。
 *
 * - `requests`    通过 gate、进入转发的请求数（含排队 / 503 / 重放 / 502）
 * - `gateRejected` 被 gate 拒绝（Host 不符 / CONNECT / 无前缀 / 非法目标，含 400 与 404）的请求数
 * - `replays`     因 401 触发的请求重放次数
 * - `aborts`      按 reason 统计的流中止次数（宿主 abort reason 原样作键；本地 client-stall /
 *                 seq-gap / client-abort / client-reset 与 link reset 原因也在此）
 * - `bytesUp`     从浏览器读入并转发到隧道的请求体字节数（不含请求头；401 重放不再计一次）
 * - `bytesDown`   从隧道写回浏览器的响应字节数（含响应头与响应体）
 * - `rejectedPaths` 诊断用：最近被 gate 拒绝的请求路径（只到 `?` 之前，不含 query / 头 /
 *                 body；最多 16 条、去重，再次出现移到最新，按最近出现顺序）。用于真机确认 DSH Web 壳是否
 *                 会发根绝对路径请求（按契约代理回 404）。
 * - `cacheHits`    不可变静态资源缓存命中次数（命中回放不计 `bytesDown`）
 * - `cacheStores`  成功写入缓存的次数（内存成功即计；磁盘失败静默降级）
 * - `cacheBytes`   当前缓存常驻字节数（head + body 总量）
 */
data class LoopbackStats(
    val requests: Long = 0,
    val gateRejected: Long = 0,
    val replays: Long = 0,
    val aborts: Map<String, Long> = emptyMap(),
    val bytesUp: Long = 0,
    val bytesDown: Long = 0,
    val activeStreams: Int = 0,
    val queued: Int = 0,
    val activeConnections: Int = 0,
    val rejectedPaths: List<String> = emptyList(),
    val cacheHits: Long = 0,
    val cacheStores: Long = 0,
    val cacheBytes: Long = 0
)

/**
 * 回环代理（契约 §5.15.6）。
 *
 * 典型接线（UI）：
 * ```
 * val tunnel = WebTunnel(link)
 * val session = tunnel.openSession()       // web-unavailable → 隐藏入口、回落原生 UI
 * val proxy = LoopbackProxy(tunnel)
 * proxy.start()
 * webView.loadUrl(proxy.baseUrl)           // http://127.0.0.1:<port>/<prefix>/
 * // 退后台 / 退出 Web 模式：
 * proxy.stop()
 * ```
 *
 * @param tunnel       已打开会话的 [WebTunnel]
 * @param queueLimit   maxStreams 已满时的排队上限（默认 32，超出 503）
 * @param replayBufferLimit 401 重放可缓冲的最大请求体字节数（默认 256 KiB；含原样 chunked
 *        原始字节；超出或请求体未收完则无法重放 → 回 502 让浏览器重试）
 * @param assetCache 不可变静态资源缓存（契约 §5.15.6 可选优化；null = 不启用缓存）。
 *        由上层跨会话持有；代理自身不创建缓存。
 * @param hostIdentity 配对 channel（宿主身份）；空串 = 禁用缓存（不得用 port / origin / 随机值兜底）
 */
class LoopbackProxy(
    private val tunnel: WebTunnel,
    private val queueLimit: Int = QUEUE_LIMIT,
    private val replayBufferLimit: Int = REPLAY_BUFFER_LIMIT,
    private val assetCache: WebAssetCache? = null,
    private val hostIdentity: String = ""
) {
    companion object {
        /** 排队上限（契约 §5.15.6：排队上限 32）。 */
        const val QUEUE_LIMIT: Int = 32

        /** 401 重放缓冲上限（请求体超过它就无法重放 → 502 让浏览器重试；含 chunked 原始字节）。 */
        const val REPLAY_BUFFER_LIMIT: Int = 256 * 1024

        /** 被拒路径诊断环形缓冲的最大条数（去重）。 */
        const val REJECTED_PATH_LIMIT: Int = 16

        /** 不可用原因：401 重放后仍 401（契约 §5.15.6）。 */
        const val UNAUTHORIZED: String = "unauthorized"

        /** 不可用原因：会话重开失败且不是 WebTunnelUnavailableException（超时 / malformed / 其它）。 */
        const val REAUTH_FAILED: String = "reauth-failed"

        private const val KEEPALIVE_IDLE_MS: Int = 120_000
        private const val RESPONSE_HEAD_LIMIT: Int = 256 * 1024
        private const val MAX_CHUNK_LINE: Int = 16 * 1024
        private const val HEAD_EXTRA: Int = 8192
        private const val IO_BUFFER: Int = 16 * 1024

        private val CRLFCRLF = byteArrayOf(13, 10, 13, 10)
    }

    @Volatile private var running = false
    @Volatile private var server: ServerSocket? = null
    @Volatile private var acceptThread: Thread? = null
    @Volatile private var workers: ExecutorService? = null
    @Volatile private var portValue = 0
    @Volatile private var prefixValue = ""

    /** 当前监听的端口（start() 后有效）。 */
    val port: Int get() = portValue

    /** 本次启动随机生成的前缀（字符集 [A-Za-z0-9_-]，≥128 bit）。 */
    val prefix: String get() = prefixValue

    /** WebView 应加载的入口 URL：`http://127.0.0.1:<port>/<prefix>/`。 */
    val baseUrl: String get() = if (portValue > 0 && prefixValue.isNotEmpty()) "http://127.0.0.1:$portValue/$prefixValue/" else ""

    /** 代理是否在运行。 */
    val isRunning: Boolean get() = running

    private val _unavailable = MutableStateFlow<String?>(null)

    /**
     * 代理级不可用原因；null = 正常。取值：
     *  - `"unauthorized"`：401 重放后仍 401；
     *  - 六种 `web-unavailable` reason（重开会话失败且是 WebTunnelUnavailableException）；
     *  - `"reauth-failed"`：重开会话其它失败（超时 / malformed / 异常）。
     */
    val unavailable: StateFlow<String?> = _unavailable.asStateFlow()

    private val connections = ConcurrentHashMap.newKeySet<Socket>()

    // ---- 活流名额（maxStreams 排队） ----
    private val slotsLock = ReentrantLock()
    private val slotsAvailable = slotsLock.newCondition()
    private var activeSlots = 0
    private var waitingSlots = 0

    // ---- 会话恢复（401 / unknown-stream → 重新 web.session 一次） ----
    // 语义对齐 Node 参考实现的 authTask：同一时刻只有一个恢复任务；恢复期间新到的请求排队等待
    // （排队上限 queueLimit，超出 503）；恢复成功后统一放行；失败则置 unavailable 并 stop()。
    private val recoveryLock = ReentrantLock()
    private val recoveryCondition = recoveryLock.newCondition()
    private var recoveryActive = false
    private val recoveryWaiters = AtomicInteger(0)

    // ---- 统计（只有计数，无任何敏感数据） ----
    private val requests = AtomicLong()
    private val gateRejected = AtomicLong()
    private val replays = AtomicLong()
    private val bytesUp = AtomicLong()
    private val bytesDown = AtomicLong()
    private val aborts = ConcurrentHashMap<String, AtomicLong>()
    private val rejectedPathsLock = Any()
    private val rejectedPaths = ArrayList<String>()
    private val threadSeq = AtomicLong()

    private val tunnelResetListener: (String) -> Unit = { _ -> onTunnelReset() }
    @Volatile private var resetListenerRegistered = false

    private val threadFactory = ThreadFactory { r ->
        Thread(r, "dsh-loopback-${threadSeq.incrementAndGet()}").apply { isDaemon = true }
    }

    /** 统计快照。 */
    fun stats(): LoopbackStats {
        slotsLock.lock()
        val active: Int
        val waiting: Int
        try {
            active = activeSlots
            waiting = waitingSlots
        } finally {
            slotsLock.unlock()
        }
        val ab = LinkedHashMap<String, Long>()
        for ((k, v) in aborts) ab[k] = v.get()
        val rejectedSnapshot = synchronized(rejectedPathsLock) { rejectedPaths.toList() }
        val cacheStats = assetCache?.stats()
        return LoopbackStats(
            requests = requests.get(),
            gateRejected = gateRejected.get(),
            replays = replays.get(),
            aborts = ab,
            bytesUp = bytesUp.get(),
            bytesDown = bytesDown.get(),
            activeStreams = active,
            queued = waiting,
            activeConnections = connections.size,
            rejectedPaths = rejectedSnapshot,
            cacheHits = cacheStats?.hits ?: 0L,
            cacheStores = cacheStats?.stores ?: 0L,
            cacheBytes = cacheStats?.bytes ?: 0L
        )
    }

    private fun recordAbort(reason: String) {
        aborts.computeIfAbsent(reason) { AtomicLong() }.incrementAndGet()
    }

    /**
     * 诊断：记下被 gate 拒绝的请求路径（只到 `?` 之前；不含 query / 头 / body）。
     * 小环形缓冲最多 [REJECTED_PATH_LIMIT] 条、去重；再次出现移到末尾（按最近出现顺序）；绝不记录 bearer。
     */
    private fun recordRejectedPath(rawTarget: String) {
        val path = rejectedPathOf(rawTarget)
        if (path.isEmpty()) return
        synchronized(rejectedPathsLock) {
            // 去重；再次出现视为最新（移到末尾），超过 16 条淘汰最旧。
            rejectedPaths.remove(path)
            rejectedPaths.add(path)
            while (rejectedPaths.size > REJECTED_PATH_LIMIT) rejectedPaths.removeAt(0)
        }
    }

    private fun rejectedPathOf(rawTarget: String): String {
        var t = rawTarget
        if (t.startsWith("http://", ignoreCase = true) || t.startsWith("https://", ignoreCase = true)) {
            val schemeEnd = t.indexOf("://") + 3
            var cut = -1
            for (i in schemeEnd until t.length) {
                val c = t[i]
                if (c == '/' || c == '?' || c == '#') {
                    cut = i
                    break
                }
            }
            t = when {
                cut < 0 -> "/"
                t[cut] == '/' -> t.substring(cut)
                else -> "/"
            }
        }
        val q = t.indexOf('?')
        if (q >= 0) t = t.substring(0, q)
        val h = t.indexOf('#')
        if (h >= 0) t = t.substring(0, h)
        // 过滤控制字符并截断到 200 字符，避免异常输入撑大诊断缓冲。
        val cleaned = t.filter { it.code >= 0x20 && it.code != 0x7f }
        return if (cleaned.length > 200) cleaned.substring(0, 200) else cleaned
    }

    // ---- 生命周期 ----

    /**
     * 启动代理：绑定 127.0.0.1:0（临时端口），随机生成前缀，开始 accept。
     * 要求 [WebTunnel] 已有会话（否则抛 [TunnelException]）。
     */
    @Synchronized
    fun start() {
        if (running) return
        if (tunnel.session.value == null) throw TunnelException("no web session")
        _unavailable.value = null
        val ss = ServerSocket()
        try {
            ss.reuseAddress = true
            ss.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 64)
        } catch (e: Exception) {
            runCatching { ss.close() }
            throw e
        }
        prefixValue = randomPrefix()
        portValue = ss.localPort
        server = ss
        workers = Executors.newCachedThreadPool(threadFactory)
        running = true
        if (!resetListenerRegistered) {
            tunnel.addResetListener(tunnelResetListener)
            resetListenerRegistered = true
        }
        val t = Thread({ acceptLoop(ss) }, "dsh-loopback-accept-$portValue").apply { isDaemon = true }
        acceptThread = t
        t.start()
    }

    /**
     * 停止代理（前台生命周期结束 / 退后台 / 401 仍失败）：
     * 拆全部流 + 发 `web.close`（volatile）+ 关 ServerSocket 与全部浏览器连接。
     * 幂等。
     */
    @Synchronized
    fun stop() {
        running = false
        slotsLock.lock()
        try {
            slotsAvailable.signalAll()
        } finally {
            slotsLock.unlock()
        }
        // 唤醒等待会话恢复的请求（它们醒来后会看到 running=false 并退出）。
        recoveryLock.lock()
        try {
            recoveryActive = false
            recoveryCondition.signalAll()
        } finally {
            recoveryLock.unlock()
        }
        // 契约 §5.15.1 / §5.15.6：closeSession 先发 web.close（无回包，volatile），
        // 再本地销毁全部流（不发 abort 帧；宿主收到 web.close 即销毁全部流）。
        runCatching { tunnel.closeSession() }
        runCatching { server?.close() }
        server = null
        for (s in connections) closeQuietly(s)
        connections.clear()
        val at = acceptThread
        acceptThread = null
        if (at != null && at !== Thread.currentThread()) {
            runCatching { at.join(500) }
        }
        val ex = workers
        workers = null
        runCatching { ex?.shutdownNow() }
        if (resetListenerRegistered) {
            tunnel.removeResetListener(tunnelResetListener)
            resetListenerRegistered = false
        }
    }

    /** 链路级重置：WebTunnel 已销毁全部流并清会话 → 停代理、关浏览器连接。 */
    private fun onTunnelReset() {
        if (!running) return
        stop()
    }

    /** 随机前缀：32 字节 → base64url(无填充) 43 字符，256 bit ≥ 128 bit，字符集 [A-Za-z0-9_-]。 */
    private fun randomPrefix(): String {
        val b = ByteArray(32)
        SecureRandom().nextBytes(b)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(b)
    }

    private fun acceptLoop(ss: ServerSocket) {
        while (running) {
            val sock: Socket = try {
                ss.accept()
            } catch (e: Exception) {
                if (!running || e is SocketException) break
                continue
            }
            try {
                sock.tcpNoDelay = true
            } catch (e: Exception) {
                // ignore
            }
            connections.add(sock)
            val ex = workers
            if (ex == null || !running) {
                connections.remove(sock)
                closeQuietly(sock)
                break
            }
            try {
                ex.execute { handleConnection(sock) }
            } catch (e: Exception) {
                connections.remove(sock)
                closeQuietly(sock)
            }
        }
    }

    // ---- 浏览器连接（HTTP/1.1 keep-alive 服务端） ----

    private fun handleConnection(socket: Socket) {
        try {
            socket.soTimeout = KEEPALIVE_IDLE_MS
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream())
            var keepAlive = true
            while (keepAlive && running) {
                val limit = (tunnel.session.value?.limits?.maxHeadBytes ?: 65_536) + HEAD_EXTRA
                val headBytes: ByteArray? = try {
                    readRequestHead(input, limit)
                } catch (e: HeadTooLargeException) {
                    gateRejected.incrementAndGet()
                    recordRejectedPathFromRawHead(e.partial)
                    writeSimple(socket, 431, "Request Header Fields Too Large")
                    break
                } catch (e: SocketTimeoutException) {
                    break
                } catch (e: IOException) {
                    break
                }
                if (headBytes == null) break
                val req: ParsedRequest = try {
                    parseRequestHead(headBytes)
                } catch (e: Exception) {
                    gateRejected.incrementAndGet()
                    // 畸形请求头 → 400，同样计入 gateRejected 并记录路径（只到 ? 之前）。
                    recordRejectedPathFromRawHead(headBytes)
                    writeSimple(socket, 400, "Bad Request")
                    break
                }
                val gate = gateRequest(req)
                if (gate is GateResult.Reject) {
                    gateRejected.incrementAndGet()
                    // 诊断：只记路径（到 ? 之前），绝不记 query / 头 / body / bearer。
                    recordRejectedPath(req.rawTarget)
                    writeSimple(socket, gate.status, gate.reason)
                    break
                }
                val target = (gate as GateResult.Allowed).target
                keepAlive = try {
                    processRequest(socket, input, output, req, target)
                } catch (e: InterruptedException) {
                    false
                } catch (e: Exception) {
                    false
                }
                if (!keepAlive) break
            }
        } catch (e: Exception) {
            // 连接级异常：静默关闭（不打印请求内容）
        } finally {
            connections.remove(socket)
            closeQuietly(socket)
        }
    }

    /** 逐字节读到 CRLFCRLF，返回包含结尾空行的原始请求头（保留字节以原样转发头行）。 */
    private fun readRequestHead(input: InputStream, limit: Int): ByteArray? {
        val buf = ByteArrayOutputStream(1024)
        var state = 0
        while (true) {
            val b = input.read()
            if (b < 0) {
                if (buf.size() == 0) return null
                throw IOException("eof in request head")
            }
            buf.write(b)
            state = when {
                b == 13 -> if (state == 2) 3 else 1
                b == 10 -> if (state == 1) 2 else if (state == 3) 4 else 0
                else -> 0
            }
            if (state == 4) return buf.toByteArray()
            if (buf.size() > limit) throw HeadTooLargeException(buf.toByteArray())
        }
    }

    /**
     * 从畸形/过大的原始请求头里尽力取出请求目标（第一行第二个 token），交给
     * [recordRejectedPath] 只记录到 `?` 之前的路径；取不到有效路径（不含 `/`）则不记。
     * 绝不记录头/body/query/bearer。
     */
    private fun recordRejectedPathFromRawHead(raw: ByteArray) {
        val text = String(raw, StandardCharsets.ISO_8859_1)
        val firstLine = text.substringBefore("\r\n").substringBefore("\n")
        val parts = firstLine.split(" ")
        val rawTarget = when {
            parts.size >= 2 -> parts[1]
            parts.size == 1 -> parts[0]
            else -> return
        }
        if (!rawTarget.contains('/')) return
        recordRejectedPath(rawTarget)
    }

    private fun parseRequestHead(raw: ByteArray): ParsedRequest {
        val text = String(raw, StandardCharsets.UTF_8)
        if (!text.endsWith("\r\n\r\n")) throw BadRequestException("head terminator")
        val lines = text.substring(0, text.length - 4).split("\r\n")
        if (lines.isEmpty()) throw BadRequestException("empty head")
        val parts = lines[0].split(" ")
        if (parts.size != 3) throw BadRequestException("request line")
        val method = parts[0]
        val rawTarget = parts[1]
        val version = parts[2]
        if (method.isEmpty() || rawTarget.isEmpty() || !version.startsWith("HTTP/")) {
            throw BadRequestException("request line")
        }
        val headers = ArrayList<Pair<String, String>>()
        val rawHeaderLines = ArrayList<String>()
        for (i in 1 until lines.size) {
            val line = lines[i]
            if (line.isEmpty()) continue
            if (line[0] == ' ' || line[0] == '\t') throw BadRequestException("obs-fold")
            val colon = line.indexOf(':')
            if (colon <= 0) throw BadRequestException("header line")
            val name = line.substring(0, colon)
            if (name.any { it == ' ' || it == '\t' || it == '\r' || it == '\n' || it == '\u0000' }) {
                throw BadRequestException("header name")
            }
            val value = line.substring(colon + 1).trim()
            headers.add(name to value)
            rawHeaderLines.add(line)
        }
        return ParsedRequest(method, rawTarget, version, headers, rawHeaderLines)
    }

    /** 请求头 token 列表（逗号拆分、去空白、小写）。 */
    private fun ParsedRequest.headerTokens(name: String): List<String> {
        val out = ArrayList<String>()
        for ((n, v) in headers) {
            if (!n.equals(name, ignoreCase = true)) continue
            for (part in v.split(',')) {
                val t = part.trim().lowercase()
                if (t.isNotEmpty()) out.add(t)
            }
        }
        return out
    }

    // ---- gate（契约 §5.15.6） ----

    private sealed class GateResult {
        class Allowed(val target: String) : GateResult()
        class Reject(val status: Int, val reason: String) : GateResult()
    }

    private sealed class TargetOutcome {
        class Ok(val target: String) : TargetOutcome()
        object NotFound : TargetOutcome()
        object Bad : TargetOutcome()
    }

    private fun gateRequest(req: ParsedRequest): GateResult {
        // CONNECT 一律拒绝（不做任何转发，契约 §5.15.6）。
        if (req.method.equals("CONNECT", ignoreCase = true)) return GateResult.Reject(404, "Not Found")
        // Host 必须恰好是 127.0.0.1:<本代理端口>（且只有一个 Host 头）。
        val hosts = req.headers.filter { it.first.equals("host", ignoreCase = true) }
        if (hosts.size != 1 || !hosts[0].second.equals("127.0.0.1:$portValue", ignoreCase = true)) {
            return GateResult.Reject(404, "Not Found")
        }
        return when (val out = resolveTarget(req.rawTarget)) {
            is TargetOutcome.Ok -> GateResult.Allowed(out.target)
            is TargetOutcome.NotFound -> GateResult.Reject(404, "Not Found")
            is TargetOutcome.Bad -> GateResult.Reject(400, "Bad Request")
        }
    }

    /**
     * 归一化请求目标并剥掉 `/<prefix>`：
     *  - 绝对形式（http:// 或 https://）先归一化成 origin-form（取路径 + 查询串）；
     *  - 必须以单个 `/` 开头，拒绝 `//` 开头与空白/控制字符；
     *  - `/<prefix>` 当作 `/`，`/<prefix>/...` 剥掉前缀，其余 → NotFound（404）。
     */
    private fun resolveTarget(rawTarget: String): TargetOutcome {
        var t = rawTarget
        if (t.startsWith("http://", ignoreCase = true) || t.startsWith("https://", ignoreCase = true)) {
            val schemeEnd = t.indexOf("://") + 3
            var cut = t.length
            for (i in schemeEnd until t.length) {
                val c = t[i]
                if (c == '/' || c == '?' || c == '#') {
                    cut = i
                    break
                }
            }
            val rest = t.substring(cut)
            t = when {
                rest.isEmpty() || rest.startsWith("#") -> "/"
                rest.startsWith("?") -> "/$rest"
                else -> rest
            }
        }
        val hash = t.indexOf('#')
        if (hash >= 0) t = t.substring(0, hash)
        if (!t.startsWith("/")) return TargetOutcome.NotFound
        // 契约 §5.15.6 补订：`//` 开头（含绝对形式归一化后、剥前缀后）一律 404。
        if (t.startsWith("//")) return TargetOutcome.NotFound
        for (c in t) {
            if (c.code <= 0x20 || c.code == 0x7f) return TargetOutcome.Bad
        }
        val qIdx = t.indexOf('?')
        val path = if (qIdx >= 0) t.substring(0, qIdx) else t
        val query = if (qIdx >= 0) t.substring(qIdx) else ""
        val prefixPath = "/$prefixValue"
        return when {
            path == prefixPath -> TargetOutcome.Ok("/" + query)
            path.startsWith("$prefixPath/") -> {
                val stripped = path.substring(prefixPath.length) + query
                if (stripped.startsWith("//")) TargetOutcome.NotFound else TargetOutcome.Ok(stripped)
            }
            else -> TargetOutcome.NotFound
        }
    }

    // ---- 请求处理（每个请求一条 http / ws 流） ----

    private class PreparedRequest(
        val method: String,
        val headText: String,
        val isWebSocketUpgrade: Boolean,
        val requestKeepAlive: Boolean,
        val chunked: Boolean,
        val contentLength: Long?
    ) {
        val hasRequestBody: Boolean
            get() = chunked || (contentLength != null && contentLength > 0)
    }

    private fun prepareRequest(req: ParsedRequest, target: String, limits: WebTunnelLimits): PreparedRequest {
        val connTokens = req.headerTokens("connection")
        val upgradeTokens = req.headerTokens("upgrade")
        val isWs = connTokens.contains("upgrade") && upgradeTokens.contains("websocket")
        val requestKeepAlive = if (req.version.equals("HTTP/1.0", ignoreCase = true)) {
            connTokens.contains("keep-alive")
        } else {
            !connTokens.contains("close")
        }
        val teTokens = req.headerTokens("transfer-encoding")
        val hasTeHeader = req.headers.any { it.first.equals("transfer-encoding", ignoreCase = true) }
        // 契约 §5.15.6 补订：非 chunked 的 Transfer-Encoding → 400（拒绝，不转发）。
        // chunked 必须是最后一个/唯一的传输编码（HTTP/1.1 要求）。
        if (hasTeHeader && (teTokens.isEmpty() || teTokens.last() != "chunked")) {
            throw BadRequestException("unsupported transfer-encoding")
        }
        val chunked = hasTeHeader
        val clValues = ArrayList<Long>()
        for ((n, v) in req.headers) {
            if (!n.equals("content-length", ignoreCase = true)) continue
            for (part in v.split(',')) {
                val p = part.trim()
                if (p.isEmpty()) continue
                if (!p.all { it in '0'..'9' }) throw BadRequestException("content-length")
                val value = p.toLongOrNull() ?: throw BadRequestException("content-length")
                if (value < 0) throw BadRequestException("content-length")
                clValues.add(value)
            }
        }
        val distinctCl = clValues.distinct()
        if (distinctCl.size > 1) throw BadRequestException("conflicting content-length")
        val contentLength = distinctCl.firstOrNull()
        // 剥离前缀后的请求行（固定 HTTP/1.1，与契约 §5.15.3 的请求行形状一致）；
        // 头行按浏览器原始顺序与大小写逐行保留。
        val sb = StringBuilder()
        sb.append(req.method).append(' ').append(target).append(" HTTP/1.1\r\n")
        for (line in req.rawHeaderLines) sb.append(line).append("\r\n")
        sb.append("\r\n")
        val headText = sb.toString()
        if (headText.toByteArray(StandardCharsets.UTF_8).size > limits.maxHeadBytes) {
            throw HeadTooLargeException()
        }
        return PreparedRequest(
            method = req.method,
            headText = headText,
            isWebSocketUpgrade = isWs,
            requestKeepAlive = requestKeepAlive,
            chunked = chunked,
            contentLength = contentLength
        )
    }

    /**
     * 处理一个已过 gate 的请求。返回 true = 浏览器连接可继续 keep-alive。
     * 调用方已持有/不持有名额：本方法负责 acquire/release 名额。
     */
    private fun processRequest(
        socket: Socket,
        input: InputStream,
        output: OutputStream,
        req: ParsedRequest,
        target: String
    ): Boolean {
        // 恢复期间新请求排队等会话就绪（与 Node authTask 语义一致），不立刻 502。
        val session = when (val w = awaitSessionForRequest()) {
            is SessionWait.Ready -> w.session
            SessionWait.QueueFull -> {
                writeSimple(socket, 503, "Service Unavailable")
                return false
            }
            SessionWait.Stopped -> return false
            SessionWait.Unavailable -> {
                writeSimple(socket, 502, "Bad Gateway")
                if (_unavailable.value != null) stop()
                return false
            }
        }
        val limits = session.limits
        val prep = try {
            prepareRequest(req, target, limits)
        } catch (e: HeadTooLargeException) {
            gateRejected.incrementAndGet()
            recordRejectedPath(req.rawTarget)
            writeSimple(socket, 431, "Request Header Fields Too Large")
            return false
        } catch (e: BadRequestException) {
            // 畸形请求头 / 非 chunked Transfer-Encoding → 400，全部计入 gateRejected 与 rejectedPaths。
            gateRejected.incrementAndGet()
            recordRejectedPath(req.rawTarget)
            writeSimple(socket, 400, "Bad Request")
            return false
        }
        // 过 gate 且请求头合法、进入转发的请求才计 requests（被拒不转发、不计 requests）。
        requests.incrementAndGet()
        // 缓存（契约 §5.15.6）：只在 gate / prepareRequest 通过后才分析并查缓存；命中时不开流、
        // 不占 maxStreams 名额、不计 bytesDown，经同一响应头改写函数回放。
        val cache = assetCache
        var cacheKey: String? = null
        if (cache != null && hostIdentity.isNotEmpty()) {
            val bodyMode = when {
                prep.isWebSocketUpgrade -> "none"
                prep.chunked -> "chunked"
                prep.contentLength != null -> "length"
                else -> "none"
            }
            val bodyRemaining = if (prep.chunked) 0L else (prep.contentLength ?: 0L)
            val requestInfo = WebAssetCache.analyzeWebAssetRequest(
                prep.headText, prep.method, target, prep.isWebSocketUpgrade, bodyMode, bodyRemaining
            )
            if (requestInfo.eligible) {
                cacheKey = WebAssetCache.deriveWebAssetCacheKey(hostIdentity, requestInfo.target, requestInfo.acceptEncoding)
            }
            if (cacheKey != null) {
                val cached = cache.lookup(cacheKey, System.currentTimeMillis())
                if (cached != null) {
                    return replayCachedResponse(output, cached, prep, session.origin)
                }
            }
        }
        if (!acquireSlot(limits)) {
            writeSimple(socket, 503, "Service Unavailable")
            return false
        }
        try {
            var attempt = 0
            var bodyConsumed = false
            var replayBody: ByteArray? = null
            var replayable = true
            while (true) {
                if (!running) return false
                val kind = if (prep.isWebSocketUpgrade) WebTunnel.KIND_WS else WebTunnel.KIND_HTTP
                val opened = openStreamForRequest(kind)
                if (opened !is OpenResult.Ok) {
                    when (opened) {
                        OpenResult.QueueFull -> writeSimple(socket, 503, "Service Unavailable")
                        OpenResult.Stopped -> return false
                        else -> {
                            writeSimple(socket, 502, "Bad Gateway")
                            if (_unavailable.value != null) stop()
                        }
                    }
                    return false
                }
                val stream = opened.stream
                val sess = opened.session
                val epoch = opened.epoch
                // 1) tunnel.head
                try {
                    stream.sendHead(prep.headText)
                } catch (e: Exception) {
                    runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                    writeSimple(socket, 502, "Bad Gateway")
                    return false
                }
                // 2) 请求体（首次边流式转发边 tee；重放时发缓冲的原始字节）
                if (!bodyConsumed) {
                    val tee = TeeBuffer(replayBufferLimit)
                    var bodyOk = true
                    var outcome = BodyOutcome.DONE
                    try {
                        outcome = forwardRequestBody(input, stream, prep, tee)
                    } catch (e: BadRequestException) {
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_RESET) }
                        writeSimple(socket, 400, "Bad Request")
                        bodyOk = false
                    } catch (e: BrowserClosedException) {
                        // 浏览器连接已关、流仍活着 → abort(client-abort)（响应已无处可送）；流已结束则 no-op。
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                        bodyOk = false
                    } catch (e: TunnelException) {
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                        writeSimple(socket, 502, "Bad Gateway")
                        bodyOk = false
                    } catch (e: IOException) {
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                        bodyOk = false
                    }
                    bodyConsumed = true
                    replayBody = tee.bytes()
                    replayable = tee.replayable
                    if (!bodyOk) return false
                    if (outcome == BodyOutcome.STREAM_CLOSED && !replayable) {
                        // 流提前结束（宿主提前回 401 / unknown-stream）且请求体超过重放上限 → 502。
                        writeSimple(socket, 502, "Bad Gateway")
                        return false
                    }
                } else {
                    if (!replayable || replayBody == null) {
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                        writeSimple(socket, 502, "Bad Gateway")
                        return false
                    }
                    try {
                        if (replayBody.isNotEmpty()) stream.send(replayBody)
                    } catch (e: Exception) {
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                        writeSimple(socket, 502, "Bad Gateway")
                        return false
                    }
                }
                // 3) 等响应头（interim 1xx 由 readResponseHead 原样透传后继续解析）
                val headRes = readResponseHead(stream, output)
                if (headRes !is ResponseHeadResult.Ok) {
                    val reason = (headRes as? ResponseHeadResult.Aborted)?.reason ?: "abort"
                    runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                    // 宿主会话已失效（空闲关闭 / 配对轮换重置）：新流被回 unknown-stream（不是 401）。
                    // 同样按「刷新一次会话 + 重放该请求」处理；恢复失败则置 unavailable + 停代理。
                    if (reason == TunnelAbortReason.UNKNOWN_STREAM && attempt == 0) {
                        val refreshed = recoverSession(epoch)
                        if (refreshed && replayable) {
                            replays.incrementAndGet()
                            attempt += 1
                            continue
                        }
                        recordAbort(reason)
                        writeSimple(socket, 502, "Bad Gateway")
                        if (!refreshed) stop()
                        return false
                    }
                    recordAbort(reason)
                    writeSimple(socket, 502, "Bad Gateway")
                    return false
                }
                // 4) 401 重放（契约 §5.15.6）
                if (headRes.status == 401) {
                    if (attempt > 0) {
                        // 重放后仍 401 → 标记不可用并停代理（回落原生 UI）。
                        _unavailable.value = UNAUTHORIZED
                        stop()
                        return false
                    }
                    val refreshed = recoverSession(epoch)
                    if (!refreshed) {
                        // 重开失败：recoverSession 已置 unavailable（六种 reason / reauth-failed），这里停代理。
                        writeSimple(socket, 502, "Bad Gateway")
                        stop()
                        return false
                    }
                    if (!replayable) {
                        // 请求体无法重放 → 502 让浏览器重试（文档已写明）。
                        recordAbort("replay-unavailable")
                        writeSimple(socket, 502, "Bad Gateway")
                        return false
                    }
                    replays.incrementAndGet()
                    attempt += 1
                    continue
                }
                // 5) WebSocket 升级成功 → 原始字节双向直穿
                if (headRes.status == 101 && prep.isWebSocketUpgrade) {
                    pumpWebSocket(socket, input, output, stream, headRes, sess.origin)
                    return false
                }
                // 6) 普通 HTTP 响应：逐字回传响应头，body 写到 eof/abort
                return writeResponseAndBody(socket, output, stream, headRes, prep, sess.origin, cacheKey)
            }
        } finally {
            releaseSlot()
        }
    }

    // ---- 活流名额：maxStreams 满则排队，排队上限 32 ----

    private fun acquireSlot(limits: WebTunnelLimits): Boolean {
        val maxStreams = limits.maxStreams
        slotsLock.lock()
        try {
            if (!running) return false
            if (activeSlots < maxStreams) {
                activeSlots += 1
                return true
            }
            if (waitingSlots >= queueLimit) return false // 排队已满 → 503
            waitingSlots += 1
            try {
                while (running && activeSlots >= maxStreams) {
                    slotsAvailable.await()
                }
                if (!running) return false
                activeSlots += 1
                return true
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            } finally {
                waitingSlots -= 1
            }
        } finally {
            slotsLock.unlock()
        }
    }

    private fun releaseSlot() {
        slotsLock.lock()
        try {
            if (activeSlots > 0) activeSlots -= 1
            slotsAvailable.signalAll()
        } finally {
            slotsLock.unlock()
        }
    }

    // ---- 请求体转发（原始字节，不重新分帧） ----

    private class TeeBuffer(private val limit: Int) {
        private var out: ByteArrayOutputStream? = ByteArrayOutputStream()
        var replayable: Boolean = true
            private set

        fun write(b: ByteArray) {
            val cur = out ?: return
            if (cur.size() + b.size > limit) {
                out = null
                replayable = false
                return
            }
            cur.write(b, 0, b.size)
        }

        fun bytes(): ByteArray? = out?.toByteArray()
    }

    private enum class BodyOutcome { DONE, STREAM_CLOSED }

    /**
     * 按 Content-Length / Transfer-Encoding: chunked 原样流式转发请求体：
     * chunked 的块大小行、块数据、块尾 CRLF、结束块与 trailer 逐字节转发，不重新分帧。
     *
     * 若转发途中宿主提前结束/中止了该流（401 响应先到、或 unknown-stream），本函数**不再**
     * 抛出：停止向旧流转发，但继续从浏览器读完剩余请求体并捕获原始字节（≤ 重放上限），
     * 返回 [BodyOutcome.STREAM_CLOSED]；调用方随后用 `readResponseHead` 读取已排队的事件
     * （401 / unknown-stream / 其它终态）并按契约重放或回 502（§5.15.6 补订：
     * 「401 / unknown-stream 到达时请求体尚未收完的，先停止转发、继续读完并捕获再重放」）。
     * 捕获超限（`tee.replayable == false`）时提前返回，调用方回 502。
     */
    private fun forwardRequestBody(
        input: InputStream,
        stream: TunnelStream,
        prep: PreparedRequest,
        tee: TeeBuffer
    ): BodyOutcome {
        if (!prep.hasRequestBody) return BodyOutcome.DONE
        var streamClosed = false
        fun emit(bytes: ByteArray) {
            tee.write(bytes)
            bytesUp.addAndGet(bytes.size.toLong())
            if (!streamClosed) {
                try {
                    stream.send(bytes)
                } catch (e: TunnelStreamClosedException) {
                    streamClosed = true // 已停止转发；继续读完并捕获剩余原始字节
                }
            }
        }
        if (prep.chunked) {
            val buf = ByteArray(IO_BUFFER)
            while (true) {
                val sizeLine = readCrlfLine(input, MAX_CHUNK_LINE)
                val lineText = String(sizeLine, StandardCharsets.ISO_8859_1)
                val hex = lineText.substringBefore('\r').substringBefore(';').trim()
                val size = hex.toLongOrNull(16)
                if (size == null || size < 0) throw BadRequestException("bad chunk size")
                emit(sizeLine)
                if (streamClosed && !tee.replayable) return BodyOutcome.STREAM_CLOSED
                if (size == 0L) {
                    // 结束块后是 trailer 行，直到空行（CRLF）。
                    while (true) {
                        val t = readCrlfLine(input, MAX_CHUNK_LINE)
                        emit(t)
                        if (streamClosed && !tee.replayable) return BodyOutcome.STREAM_CLOSED
                        if (t.size == 2) break
                    }
                    break
                }
                var remaining = size
                while (remaining > 0) {
                    val want = min(buf.size.toLong(), remaining).toInt()
                    val n = input.read(buf, 0, want)
                    if (n < 0) throw BrowserClosedException()
                    if (n == 0) continue
                    val piece = if (n == buf.size) buf.copyOf() else buf.copyOf(n)
                    emit(piece)
                    if (streamClosed && !tee.replayable) return BodyOutcome.STREAM_CLOSED
                    remaining -= n
                }
                // 块数据之后的 CRLF，原样转发。
                val crlf = readExact(input, 2)
                if (crlf[0] != 13.toByte() || crlf[1] != 10.toByte()) throw BadRequestException("bad chunk terminator")
                emit(crlf)
                if (streamClosed && !tee.replayable) return BodyOutcome.STREAM_CLOSED
            }
        } else {
            val len = prep.contentLength ?: return BodyOutcome.DONE
            if (len <= 0) return BodyOutcome.DONE
            var remaining = len
            val buf = ByteArray(IO_BUFFER)
            while (remaining > 0) {
                val want = min(buf.size.toLong(), remaining).toInt()
                val n = input.read(buf, 0, want)
                if (n < 0) throw BrowserClosedException()
                if (n == 0) continue
                val piece = if (n == buf.size) buf.copyOf() else buf.copyOf(n)
                emit(piece)
                if (streamClosed && !tee.replayable) return BodyOutcome.STREAM_CLOSED
                remaining -= n
            }
        }
        return if (streamClosed) BodyOutcome.STREAM_CLOSED else BodyOutcome.DONE
    }

    private fun readCrlfLine(input: InputStream, limit: Int): ByteArray {
        val out = ByteArrayOutputStream(64)
        while (true) {
            val b = input.read()
            if (b < 0) throw BrowserClosedException()
            out.write(b)
            if (b == 10) break
            if (out.size() > limit) throw BadRequestException("chunk line too long")
        }
        return out.toByteArray()
    }

    private fun readExact(input: InputStream, n: Int): ByteArray {
        val out = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(out, off, n - off)
            if (r < 0) throw BrowserClosedException()
            off += r
        }
        return out
    }

    // ---- 响应头读取与改写 ----

    private sealed class ResponseHeadResult {
        class Ok(
            val status: Int,
            val rawHead: ByteArray,
            val trailing: ByteArray,
            /** 为拿到响应头而从流里取走的 Data 事件总字节数（含 trailing，交给浏览器后 markDelivered）。 */
            val consumedBytes: Int
        ) : ResponseHeadResult()

        class Aborted(val reason: String) : ResponseHeadResult()
    }

    private fun indexOfPattern(data: ByteArray, pattern: ByteArray, from: Int): Int {
        val last = data.size - pattern.size
        var i = max(0, from)
        while (i <= last) {
            var k = 0
            while (k < pattern.size && data[i + k] == pattern[k]) k++
            if (k == pattern.size) return i
            i++
        }
        return -1
    }

    private fun parseStatusCode(rawHead: ByteArray): Int? {
        // ISO-8859-1 往返：响应头按原始字节处理（非 UTF-8 字节不被替换）。
        val text = String(rawHead, StandardCharsets.ISO_8859_1)
        if (!text.endsWith("\r\n\r\n")) return null
        val lines = text.substring(0, text.length - 4).split("\r\n")
        if (lines.isEmpty()) return null
        val m = Regex("^HTTP/1\\.[01] (\\d{3})(?: .*)?$").matchEntire(lines[0]) ?: return null
        for (i in 1 until lines.size) {
            val line = lines[i]
            // obs-fold 续行（以 SP / HTAB 开头）属于上一个头。
            if (line.startsWith(" ") || line.startsWith("\t")) continue
            val colon = line.indexOf(':')
            if (colon <= 0) return null
        }
        return m.groupValues[1].toIntOrNull()
    }

    /**
     * 从流里读到最终响应头结束（CRLFCRLF）；Eof / Abort / Reset / 畸形/超长都归为 Aborted。
     *
     * interim 1xx（100 Continue / 103 Early Hints 等，101 除外）：**原样透传**给浏览器
     * （不改写、不加 Connection: close；对齐 Node 参考实现），然后继续解析下一个响应头，
     * 直到终态响应才返回 [ResponseHeadResult.Ok]。
     *
     * 返回值 `consumedBytes` = 自上次 markDelivered 之后、仍待消费方写出并归还窗口的字节数
     * （interim 头的字节已在内部写出并 markDelivered / 计入 bytesDown）。
     */
    private fun readResponseHead(stream: TunnelStream, output: OutputStream): ResponseHeadResult {
        var buf = ByteArrayOutputStream(1024)
        var consumedSinceMark = 0
        var searchFrom = 0
        while (true) {
            val ev = try {
                stream.takeEvent()
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                return ResponseHeadResult.Aborted("interrupted")
            }
            when (ev) {
                is TunnelEvent.Data -> {
                    buf.write(ev.bytes)
                    consumedSinceMark += ev.bytes.size
                    while (true) {
                        val data = buf.toByteArray()
                        val idx = indexOfPattern(data, CRLFCRLF, searchFrom)
                        if (idx < 0) {
                            searchFrom = max(0, data.size - 3)
                            break
                        }
                        val headEnd = idx + 4
                        val rawHead = data.copyOfRange(0, headEnd)
                        val rest = data.copyOfRange(headEnd, data.size)
                        val status = parseStatusCode(rawHead)
                        if (status == null) {
                            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                            return ResponseHeadResult.Aborted("bad-response")
                        }
                        if (status in 100..199 && status != 101) {
                            // interim 1xx：原样透传（不做 Set-Cookie / Location / Connection 改写）。
                            try {
                                output.write(rawHead)
                                output.flush()
                            } catch (e: IOException) {
                                runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                                return ResponseHeadResult.Aborted("client-gone")
                            }
                            bytesDown.addAndGet(headEnd.toLong())
                            stream.markDelivered(headEnd)
                            consumedSinceMark -= headEnd
                            buf = ByteArrayOutputStream(max(rest.size, 64))
                            buf.write(rest)
                            searchFrom = 0
                            continue
                        }
                        return ResponseHeadResult.Ok(
                            status = status,
                            rawHead = rawHead,
                            trailing = rest,
                            consumedBytes = consumedSinceMark
                        )
                    }
                    if (buf.size() > RESPONSE_HEAD_LIMIT) {
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                        return ResponseHeadResult.Aborted("head-too-large")
                    }
                }
                is TunnelEvent.Eof -> return ResponseHeadResult.Aborted("eof-before-head")
                is TunnelEvent.Abort -> return ResponseHeadResult.Aborted(ev.reason)
                is TunnelEvent.Reset -> return ResponseHeadResult.Aborted(ev.reason)
            }
        }
    }

    private class ClientResponseHead(
        val bytes: ByteArray,
        /** 无 CL 且无 TE 且非 HEAD/101 → 已补 Connection: close，eof 后必须关浏览器连接。 */
        val forceClose: Boolean,
        /** 原响应带 Connection: close → 本响应后关浏览器连接。 */
        val responseClose: Boolean
    )

    /**
     * 逐字节回传响应头，只允许三处改动（契约 §5.15.6）：
     *  1. 删 Set-Cookie / Set-Cookie2（连带其 obs-fold 续行一起删）；
     *  2. 把指向 session.origin 的绝对 Location 改写成代理前缀 URL；
     *  3. 无 Content-Length 且无 Transfer-Encoding 且非 HEAD/101 响应补 Connection: close
     *     （原响应已带 Connection: close 时逐字保留原件，不重复补）。
     *
     * 全部按 ISO-8859-1 字节往返（非 UTF-8 头字节原样保留，绝不替换成 U+FFFD）；
     * 其余头（含 Content-Length / Transfer-Encoding / Content-Encoding）与头顺序/大小写原样保留。
     */
    private fun buildClientResponseHead(rawHead: ByteArray, origin: String, isNoBodyResponse: Boolean): ClientResponseHead {
        val text = String(rawHead, StandardCharsets.ISO_8859_1)
        val trimmed = if (text.endsWith("\r\n\r\n")) text.substring(0, text.length - 4) else text
        val lines = trimmed.split("\r\n")
        val statusLine = lines.firstOrNull() ?: "HTTP/1.1 502 Bad Gateway"
        val headerLines = if (lines.size > 1) lines.subList(1, lines.size) else emptyList()
        var hasCl = false
        var hasTe = false
        var responseClose = false
        for (line in headerLines) {
            if (line.isEmpty()) continue
            // obs-fold 续行不参与头名/ token 判定。
            if (line[0] == ' ' || line[0] == '\t') continue
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            val name = line.substring(0, colon).trim().lowercase()
            val value = line.substring(colon + 1).trim()
            when (name) {
                "content-length" -> hasCl = true
                "transfer-encoding" -> hasTe = true
                "connection" -> if (value.split(',').any { it.trim().equals("close", ignoreCase = true) }) responseClose = true
            }
        }
        val fallback = !hasCl && !hasTe && !isNoBodyResponse
        val forceClose = fallback
        val sb = StringBuilder()
        sb.append(statusLine).append("\r\n")
        var dropContinuation = false
        for (line in headerLines) {
            if (line.isEmpty()) continue
            if (line[0] == ' ' || line[0] == '\t') {
                // Set-Cookie 等被删头的续行一起删；其它头的续行原样保留。
                if (!dropContinuation) sb.append(line).append("\r\n")
                continue
            }
            dropContinuation = false
            val colon = line.indexOf(':')
            if (colon <= 0) {
                sb.append(line).append("\r\n")
                continue
            }
            val name = line.substring(0, colon)
            val lower = name.trim().lowercase()
            if (lower == "set-cookie" || lower == "set-cookie2") {
                // 契约 §5.15.6：删 Set-Cookie / Set-Cookie2（连带其续行）。
                dropContinuation = true
                continue
            }
            if (lower == "location") {
                val after = line.substring(colon + 1)
                val value = after.trim()
                val rewritten = rewriteLocation(value, origin)
                if (rewritten != null && rewritten != value) {
                    val leadLen = after.indexOf(value).coerceAtLeast(0)
                    sb.append(name).append(':').append(after, 0, leadLen).append(rewritten).append("\r\n")
                } else {
                    sb.append(line).append("\r\n")
                }
                continue
            }
            if (fallback && !responseClose && lower == "connection") {
                // 兜底例外：去掉旧的 Connection（含续行），后面统一补一条 Connection: close。
                dropContinuation = true
                continue
            }
            sb.append(line).append("\r\n")
        }
        if (fallback && !responseClose) sb.append("Connection: close\r\n")
        sb.append("\r\n")
        return ClientResponseHead(
            bytes = sb.toString().toByteArray(StandardCharsets.ISO_8859_1),
            forceClose = forceClose,
            responseClose = responseClose
        )
    }

    private fun effectivePort(uri: URI): Int {
        if (uri.port != -1) return uri.port
        return when {
            uri.scheme.equals("https", ignoreCase = true) -> 443
            else -> 80
        }
    }

    /**
     * 把指向 session.origin 的绝对 Location 改写成代理前缀 URL：
     * `http://127.0.0.1:<本代理端口>/<prefix>` + 原路径（含 query / fragment）。
     * 不是指向 origin 的绝对 URI → 返回 null（调用方原样保留）。
     */
    private fun rewriteLocation(value: String, origin: String): String? {
        if (origin.isEmpty() || value.isEmpty()) return null
        val originUri = try {
            URI(origin)
        } catch (e: Exception) {
            return null
        }
        val loc = try {
            URI(value)
        } catch (e: Exception) {
            return null
        }
        if (!loc.isAbsolute || loc.scheme == null) return null
        if (!loc.scheme.equals(originUri.scheme, ignoreCase = true)) return null
        if (loc.host == null || !loc.host.equals(originUri.host, ignoreCase = true)) return null
        if (effectivePort(loc) != effectivePort(originUri)) return null
        if (loc.rawUserInfo != null) return null
        val rawPath = loc.rawPath ?: ""
        if (rawPath.isNotEmpty() && !rawPath.startsWith("/")) return null
        val path = if (rawPath.isEmpty()) "/" else rawPath
        val query = if (loc.rawQuery != null) "?" + loc.rawQuery else ""
        val fragment = if (loc.rawFragment != null) "#" + loc.rawFragment else ""
        return "http://127.0.0.1:$portValue/$prefixValue$path$query$fragment"
    }

    // ---- 响应体转发 / keep-alive 判定 ----

    /**
     * 缓存命中回放（契约 §5.15.6）：不开隧道流、不占 stream id、不计 bytesDown。
     * 保存的是 Connection 调整前的原始上游响应头，这里走与正常路径相同的
     * [buildClientResponseHead]（删 Set-Cookie / Location 改写 / Connection: close 兜底），
     * body 原样写出；keep-alive / 关闭连接判定与正常路径一致。
     */
    private fun replayCachedResponse(
        output: OutputStream,
        entry: WebAssetCacheEntry,
        prep: PreparedRequest,
        origin: String
    ): Boolean {
        val isNoBody = prep.method.equals("HEAD", ignoreCase = true)
        val clientHead = buildClientResponseHead(entry.head, origin, isNoBody)
        try {
            output.write(clientHead.bytes)
            val body = entry.body
            var off = 0
            while (off < body.size) {
                val end = min(off + 64 * 1024, body.size)
                output.write(body, off, end - off)
                off = end
            }
            output.flush()
        } catch (e: IOException) {
            recordAbort(TunnelAbortReason.CLIENT_ABORT)
            return false
        }
        return !clientHead.forceClose && !clientHead.responseClose && prep.requestKeepAlive
    }

    private fun writeResponseAndBody(
        socket: Socket,
        output: OutputStream,
        stream: TunnelStream,
        head: ResponseHeadResult.Ok,
        prep: PreparedRequest,
        origin: String,
        cacheKey: String?
    ): Boolean {
        val isNoBody = prep.method.equals("HEAD", ignoreCase = true) || head.status == 101
        val clientHead = buildClientResponseHead(head.rawHead, origin, isNoBody)
        // 响应侧缓存捕获：仅 GET、200、无 Set-Cookie、长缓存 / immutable、静态资源类型；
        // 保存的是 Connection 调整前的原始上游响应头。边写浏览器边捕获，超单项上限立即放弃。
        val cache = assetCache
        var captureActive = false
        var captureHead: ByteArray? = null
        var captureChunks: ArrayList<ByteArray>? = null
        var captureBytes = 0L
        var captureImmutable = false
        var captureMaxAgeSeconds = 0L
        var captureStoredAtMs = 0L
        if (cache != null && cacheKey != null) {
            val decision = WebAssetCache.decideWebAssetResponseCacheability(
                prep.method, head.status, String(head.rawHead, StandardCharsets.ISO_8859_1)
            )
            if (decision.cacheable && head.rawHead.size.toLong() <= cache.perEntryCapBytes) {
                captureActive = true
                captureHead = head.rawHead.copyOf()
                captureChunks = ArrayList()
                captureBytes = 0L
                captureImmutable = decision.immutable
                captureMaxAgeSeconds = decision.maxAgeSeconds
                captureStoredAtMs = System.currentTimeMillis()
            }
        }
        val entryCap = cache?.perEntryCapBytes ?: WebAssetCache.WEB_ASSET_CACHE_ENTRY_BYTES
        fun discardCapture() {
            captureActive = false
            captureHead = null
            captureChunks = null
            captureBytes = 0L
        }
        fun appendCapture(bytes: ByteArray) {
            if (!captureActive || bytes.isEmpty()) return
            val h = captureHead ?: return
            if (h.size.toLong() + captureBytes + bytes.size.toLong() > entryCap) {
                // 超过单项上限：放弃缓存（丢弃缓冲），浏览器侧继续原样流式接收。
                discardCapture()
                return
            }
            captureChunks?.add(bytes.copyOf())
            captureBytes += bytes.size.toLong()
        }
        fun finishCapture() {
            if (!captureActive) return
            val key = cacheKey
            val h = captureHead
            val chunks = captureChunks
            val bodyBytes = captureBytes
            val immutable = captureImmutable
            val maxAgeSeconds = captureMaxAgeSeconds
            val storedAtMs = captureStoredAtMs
            discardCapture()
            if (cache == null || key == null || h == null) return
            val constraint = WebAssetCache.responseBodyLengthConstraint(String(h, StandardCharsets.ISO_8859_1))
            if (constraint == -2L) return
            if (constraint >= 0L && bodyBytes != constraint) return
            val body: ByteArray = if (chunks == null || chunks.isEmpty()) {
                ByteArray(0)
            } else if (chunks.size == 1) {
                chunks[0]
            } else {
                val out = ByteArray(bodyBytes.toInt())
                var offset = 0
                for (chunk in chunks) {
                    System.arraycopy(chunk, 0, out, offset, chunk.size)
                    offset += chunk.size
                }
                out
            }
            cache.store(key, h, body, storedAtMs, immutable, maxAgeSeconds)
        }
        try {
            output.write(clientHead.bytes)
            if (head.trailing.isNotEmpty()) output.write(head.trailing)
            output.flush()
        } catch (e: IOException) {
            recordAbort(TunnelAbortReason.CLIENT_ABORT)
            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
            return false
        }
        bytesDown.addAndGet(head.consumedBytes.toLong())
        stream.markDelivered(head.consumedBytes)
        if (head.trailing.isNotEmpty()) appendCapture(head.trailing)
        try {
            while (true) {
                val ev = try {
                    stream.takeEvent()
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    discardCapture()
                    recordAbort(TunnelAbortReason.CLIENT_ABORT)
                    runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                    return false
                }
                when (ev) {
                    is TunnelEvent.Data -> {
                        try {
                            output.write(ev.bytes)
                            output.flush()
                        } catch (e: IOException) {
                            // 浏览器侧已断：中止该流（让宿主回收）。
                            discardCapture()
                            recordAbort(TunnelAbortReason.CLIENT_ABORT)
                            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                            return false
                        }
                        bytesDown.addAndGet(ev.bytes.size.toLong())
                        stream.markDelivered(ev.bytes.size)
                        appendCapture(ev.bytes)
                    }
                    is TunnelEvent.Eof -> {
                        // body 已写完（写到 tunnel.eof）。成功响应不记 abort；仅完整 eof 才落缓存。
                        val flushed = try {
                            output.flush()
                            true
                        } catch (e: Exception) {
                            false
                        }
                        if (flushed) finishCapture() else discardCapture()
                        val keep = !clientHead.forceClose && !clientHead.responseClose && prep.requestKeepAlive
                        return keep
                    }
                    is TunnelEvent.Abort -> {
                        // body 中途 abort（或宿主 eof 前的 abort）：直接断开浏览器侧连接，不发额外字节。
                        discardCapture()
                        recordAbort(ev.reason)
                        return false
                    }
                    is TunnelEvent.Reset -> {
                        discardCapture()
                        recordAbort(ev.reason)
                        return false
                    }
                }
            }
        } catch (e: Exception) {
            discardCapture()
            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
            return false
        }
    }

    // ---- WebSocket 升级后的原始双向直穿（不解析 WS 帧） ----

    private fun pumpWebSocket(
        socket: Socket,
        input: InputStream,
        output: OutputStream,
        stream: TunnelStream,
        head: ResponseHeadResult.Ok,
        origin: String
    ) {
        val clientHead = buildClientResponseHead(head.rawHead, origin, isNoBodyResponse = true)
        try {
            output.write(clientHead.bytes)
            if (head.trailing.isNotEmpty()) output.write(head.trailing)
            output.flush()
        } catch (e: IOException) {
            recordAbort(TunnelAbortReason.CLIENT_ABORT)
            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
            closeQuietly(socket)
            return
        }
        bytesDown.addAndGet(head.consumedBytes.toLong())
        stream.markDelivered(head.consumedBytes)
        // 浏览器 → 隧道：原样读字节送 tunnel.data；浏览器关闭 → ws 流半关闭（tunnel.eof）。
        // 契约 §5.15.2 补订：http 流一律不发 tunnel.eof——若流仍活着改发 abort(client-abort)，已结束则 no-op。
        val ex = workers
        if (ex != null) {
            try {
                ex.execute {
                    try {
                        val buf = ByteArray(IO_BUFFER)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            if (n == 0) continue
                            val piece = if (n == buf.size) buf.copyOf() else buf.copyOf(n)
                            stream.send(piece)
                            bytesUp.addAndGet(n.toLong())
                        }
                        if (stream.kind == WebTunnel.KIND_WS) {
                            runCatching { stream.eof() }
                        } else {
                            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                        }
                    } catch (e: Exception) {
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                    }
                }
            } catch (e: Exception) {
                runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                closeQuietly(socket)
                return
            }
        }
        // 隧道 → 浏览器
        try {
            while (true) {
                val ev = stream.takeEvent()
                when (ev) {
                    is TunnelEvent.Data -> {
                        try {
                            output.write(ev.bytes)
                            output.flush()
                        } catch (e: IOException) {
                            recordAbort(TunnelAbortReason.CLIENT_ABORT)
                            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
                            break
                        }
                        bytesDown.addAndGet(ev.bytes.size.toLong())
                        stream.markDelivered(ev.bytes.size)
                    }
                    is TunnelEvent.Eof -> break
                    is TunnelEvent.Abort -> {
                        recordAbort(ev.reason)
                        break
                    }
                    is TunnelEvent.Reset -> {
                        recordAbort(ev.reason)
                        break
                    }
                }
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            recordAbort(TunnelAbortReason.CLIENT_ABORT)
            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
        } catch (e: Exception) {
            runCatching { stream.abort(TunnelAbortReason.CLIENT_ABORT) }
        } finally {
            // 关闭浏览器连接，同时唤醒浏览器→隧道线程的 read。
            closeQuietly(socket)
        }
    }

    // ---- 会话恢复（401 / unknown-stream → 重开 web.session 一次；Node authTask 语义） ----

    private sealed class SessionWait {
        class Ready(val session: WebTunnelSession) : SessionWait()
        object QueueFull : SessionWait()
        object Unavailable : SessionWait()
        object Stopped : SessionWait()
    }

    private sealed class OpenResult {
        class Ok(val stream: TunnelStream, val session: WebTunnelSession, val epoch: Long) : OpenResult()
        object QueueFull : OpenResult()
        object Unavailable : OpenResult()
        object Stopped : OpenResult()
    }

    /**
     * 取得可用会话；若会话恢复进行中则按 Node `authTask` 语义排队等待（排队上限 queueLimit，
     * 超出 → QueueFull → 调用方回 503）。恢复失败（unavailable 已置）→ Unavailable。
     */
    private fun awaitSessionForRequest(): SessionWait {
        while (true) {
            recoveryLock.lock()
            try {
                if (!running) return SessionWait.Stopped
                if (_unavailable.value != null) return SessionWait.Unavailable
                if (!recoveryActive) {
                    val s = tunnel.session.value
                    return if (s != null) SessionWait.Ready(s) else SessionWait.Unavailable
                }
            } finally {
                recoveryLock.unlock()
            }
            // 恢复进行中：计入排队上限，等待恢复结束（成功 / 失败 / stop）。
            val n = recoveryWaiters.incrementAndGet()
            try {
                if (n > queueLimit) return SessionWait.QueueFull
                recoveryLock.lock()
                try {
                    while (running && _unavailable.value == null && recoveryActive) {
                        recoveryCondition.await()
                    }
                } finally {
                    recoveryLock.unlock()
                }
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                return SessionWait.Stopped
            } finally {
                recoveryWaiters.decrementAndGet()
            }
        }
    }

    /**
     * 在当前（或恢复后的）会话上开一条流，并返回与之匹配的 session / epoch。
     * 与并发恢复竞争（会话被 tearDown/重置）时自动等待并重试，不把竞态当成 502。
     */
    private fun openStreamForRequest(kind: String): OpenResult {
        while (true) {
            if (!running) return OpenResult.Stopped
            when (val w = awaitSessionForRequest()) {
                is SessionWait.Ready -> {
                    val epochBefore = tunnel.sessionEpoch
                    val sess = tunnel.session.value ?: continue
                    val stream = try {
                        tunnel.openStream(kind)
                    } catch (e: TunnelStreamClosedException) {
                        return OpenResult.Unavailable
                    } catch (e: TunnelException) {
                        // 会话被并发恢复置空（"no web session"）→ 回到等待；其它错误按不可用。
                        if (isRecoveryInProgress() || tunnel.session.value == null) continue
                        return OpenResult.Unavailable
                    }
                    val epochAfter = tunnel.sessionEpoch
                    if (epochAfter != epochBefore || tunnel.session.value !== sess) {
                        // 开流前后恰好有恢复开始/完成：这条流不属于稳定会话，丢弃并重试。
                        runCatching { stream.abort(TunnelAbortReason.CLIENT_RESET) }
                        continue
                    }
                    return OpenResult.Ok(stream, sess, epochBefore)
                }
                SessionWait.QueueFull -> return OpenResult.QueueFull
                SessionWait.Stopped -> return OpenResult.Stopped
                SessionWait.Unavailable -> return OpenResult.Unavailable
            }
        }
    }

    private fun isRecoveryInProgress(): Boolean {
        recoveryLock.lock()
        try {
            return recoveryActive
        } finally {
            recoveryLock.unlock()
        }
    }

    /**
     * 会话恢复（契约 §5.15.6）：多个并发 401 / unknown-stream 只重新 `web.session` 一次——
     *  - 若 sessionEpoch 已前进（别的线程刚恢复过）直接复用新会话（返回 true）；
     *  - 若别的恢复任务正在进行：等待它完成，成功且 epoch 已变化 → true；
     *  - 否则本线程成为 leader：置 recoveryActive（期间新请求排队）→ tearDownForReplay →
     *    openSession（阻塞等待，不加 recoveryLock，以便其它线程排队等待而非 502）。
     * 失败：`_unavailable` 置为 `WebTunnelUnavailableException.reason`（六种之一）或
     * `REAUTH_FAILED`（"reauth-failed"），唤醒等待者并返回 false；调用方负责 502 + stop()。
     */
    private fun recoverSession(failedEpoch: Long): Boolean {
        recoveryLock.lock()
        try {
            while (true) {
                if (!running || _unavailable.value != null) return false
                val cur = tunnel.session.value
                if (cur != null && tunnel.sessionEpoch != failedEpoch) return true
                if (!recoveryActive) break
                try {
                    recoveryCondition.await()
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return false
                }
            }
            recoveryActive = true
        } finally {
            recoveryLock.unlock()
        }
        var failure: Exception? = null
        try {
            runCatching { tunnel.tearDownForReplay() }
            runBlocking { tunnel.openSession() }
        } catch (e: Exception) {
            failure = e
        }
        if (failure == null) {
            val alive: Boolean
            recoveryLock.lock()
            try {
                alive = running
                recoveryActive = false
                recoveryCondition.signalAll()
            } finally {
                recoveryLock.unlock()
            }
            if (!alive) {
                // 恢复期间代理已被停掉：不要留下一个孤儿会话。
                runCatching { tunnel.closeSession() }
                return false
            }
            return true
        }
        val reason = when (failure) {
            is WebTunnelUnavailableException -> failure.reason
            else -> REAUTH_FAILED
        }
        recoveryLock.lock()
        try {
            val alive = running
            if (alive) _unavailable.value = reason
            recoveryActive = false
            recoveryCondition.signalAll()
        } finally {
            recoveryLock.unlock()
        }
        return false
    }

    // ---- 简单响应 / 工具 ----

    private fun writeSimple(socket: Socket, status: Int, reason: String) {
        val body = "$status $reason\n".toByteArray(StandardCharsets.UTF_8)
        val head = ("HTTP/1.1 $status $reason\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "Content-Length: ${body.size}\r\n" +
            "Cache-Control: no-store\r\n" +
            "Connection: close\r\n\r\n").toByteArray(StandardCharsets.US_ASCII)
        try {
            val out = socket.getOutputStream()
            out.write(head)
            out.write(body)
            out.flush()
        } catch (e: Exception) {
            // 浏览器已断：忽略
        }
    }

    private fun closeQuietly(s: Socket) {
        try {
            s.close()
        } catch (e: Exception) {
            // ignore
        }
    }

    private class ParsedRequest(
        val method: String,
        val rawTarget: String,
        val version: String,
        val headers: List<Pair<String, String>>,
        val rawHeaderLines: List<String>
    )

    private class HeadTooLargeException(val partial: ByteArray = ByteArray(0)) : Exception("head too large")

    private class BadRequestException(message: String) : Exception(message)

    /** 浏览器连接在请求体/分块行未读完时关闭（EOF）。 */
    private class BrowserClosedException : Exception("browser closed")
}
