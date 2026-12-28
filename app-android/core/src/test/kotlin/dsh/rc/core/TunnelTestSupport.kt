/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— Web 隧道（§5.15）纯 JVM 单测的公共测试替身。
 *
 * - [FakeTransport]：内存里的 WebTunnelTransport（不加密/不联网），记录每条出站帧的
 *   type / payload / volatile 标志，并能把宿主隧道帧直接投递给 WebTunnel。
 * - [FakeHost]：挂在 FakeTransport 上的「最小宿主」，记录 tunnel.head / data / credit /
 *   eof / abort，可按测试脚本回发响应字节。
 * - [RawBrowser] / [rawRequest]：原始 Socket 浏览器客户端（可自定义 Host / 请求目标 /
 *   原始 chunked 请求体），用来断言代理写出的字节。
 */
package dsh.rc.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.InputStream
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/** 内存版 WebTunnelTransport（测试替身）。 */
class FakeTransport : WebTunnelTransport {
    override val relayCaps = MutableStateFlow<Set<String>>(setOf(Protocol.CAP_VOLATILE))

    data class SentFrame(val type: String, val payload: JsonObject, val volatile: Boolean)

    val sent = CopyOnWriteArrayList<SentFrame>()
    val requests = CopyOnWriteArrayList<SentFrame>()
    val messageListeners = CopyOnWriteArrayList<(DshrcMsg) -> Unit>()
    val resetListeners = CopyOnWriteArrayList<(String) -> Unit>()

    @Volatile var sendResult: Boolean = true
    @Volatile var onSend: ((SentFrame) -> Unit)? = null
    @Volatile var sessionResponder: ((Int) -> JsonObject)? = null
    val sessionCalls = AtomicInteger()

    override fun sendMessage(type: String, payload: JsonObject, volatile: Boolean): Boolean {
        val f = SentFrame(type, payload, volatile)
        sent.add(f)
        onSend?.invoke(f)
        return sendResult
    }

    override suspend fun request(type: String, payload: JsonObject, timeoutMs: Long, volatile: Boolean): JsonObject {
        val f = SentFrame(type, payload, volatile)
        requests.add(f)
        val n = sessionCalls.incrementAndGet()
        val responder = sessionResponder ?: throw IllegalStateException("no sessionResponder")
        return responder(n)
    }

    override fun addMessageListener(l: (DshrcMsg) -> Unit) { messageListeners.add(l) }
    override fun removeMessageListener(l: (DshrcMsg) -> Unit) { messageListeners.remove(l) }
    override fun addResetListener(l: (String) -> Unit) { resetListeners.add(l) }
    override fun removeResetListener(l: (String) -> Unit) { resetListeners.remove(l) }

    fun emit(type: String, payload: JsonObject) {
        val msg = DshrcMsg(UUID.randomUUID().toString(), type, System.currentTimeMillis(), payload)
        for (l in messageListeners.toList()) l(msg)
    }

    fun fireReset(reason: String) {
        for (l in resetListeners.toList()) l(reason)
    }

    fun frames(type: String): List<SentFrame> = sent.filter { it.type == type }

    fun frameTypes(): List<String> = sent.map { it.type }
}

/** 构造 web.session 的 value（limits 全字段，测试可自定义成小值）。 */
fun sessionValue(
    origin: String = "http://127.0.0.1:3080",
    auth: String = "test-bearer",
    dshVersion: String = "0.3.0-rc.4",
    chunkBytes: Int = 4,
    windowBytes: Int = 8,
    maxInFlightBytes: Int = 12,
    maxStreams: Int = 4,
    maxHeadBytes: Int = 65_536,
    connectTimeoutMs: Long = 10_000,
    headTimeoutMs: Long = 10_000,
    httpIdleMs: Long = 120_000
): JsonObject = buildJsonObject {
    put("origin", origin)
    put("auth", auth)
    put("dshVersion", dshVersion)
    put("limits", buildJsonObject {
        put("chunkBytes", chunkBytes)
        put("windowBytes", windowBytes)
        put("maxInFlightBytes", maxInFlightBytes)
        put("maxStreams", maxStreams)
        put("maxHeadBytes", maxHeadBytes)
        put("connectTimeoutMs", connectTimeoutMs)
        put("headTimeoutMs", headTimeoutMs)
        put("httpIdleMs", httpIdleMs)
    })
}

/** 建一个已打开会话的 WebTunnel（假 transport）。 */
fun openFakeTunnel(
    transport: FakeTransport,
    stallMs: Long = 5_000,
    limitsJson: JsonObject = sessionValue()
): WebTunnel {
    if (transport.sessionResponder == null) {
        transport.sessionResponder = { limitsJson }
    }
    val t = WebTunnel(transport, stallMs)
    kotlinx.coroutines.runBlocking { t.openSession() }
    return t
}

/**
 * 最小假宿主：消费出站隧道帧、记录，并按脚本回发 `tunnel.data{id,seq,data}` / `tunnel.eof` /
 * `tunnel.abort` / `tunnel.credit`。**不会自动回 credit**，由用例显式控制。
 */
class FakeHost(val transport: FakeTransport) {
    val opens = CopyOnWriteArrayList<Pair<String, String>>()
    val heads = CopyOnWriteArrayList<Pair<String, String>>()
    val datas = CopyOnWriteArrayList<Triple<String, Long, ByteArray>>()
    val credits = CopyOnWriteArrayList<Pair<String, Long>>()
    val eofs = CopyOnWriteArrayList<String>()
    val aborts = CopyOnWriteArrayList<Pair<String, String>>()

    @Volatile var onOpen: ((String, String) -> Unit)? = null
    @Volatile var onHead: ((String, String) -> Unit)? = null
    @Volatile var onData: ((String, Long, ByteArray) -> Unit)? = null
    @Volatile var onCredit: ((String, Long) -> Unit)? = null
    @Volatile var onEof: ((String) -> Unit)? = null
    @Volatile var onAbort: ((String, String) -> Unit)? = null

    private val seqs = ConcurrentHashMap<String, Long>()

    init {
        transport.onSend = { f ->
            val id = f.payload.str("id")
            when (f.type) {
                Protocol.MSG_TUNNEL_OPEN -> {
                    opens.add(id to f.payload.str("kind"))
                    onOpen?.invoke(id, f.payload.str("kind"))
                }
                Protocol.MSG_TUNNEL_HEAD -> {
                    heads.add(id to f.payload.str("head"))
                    onHead?.invoke(id, f.payload.str("head"))
                }
                Protocol.MSG_TUNNEL_DATA -> {
                    val seq = f.payload.long("seq")
                    val bytes = Base64.getDecoder().decode(f.payload.str("data"))
                    datas.add(Triple(id, seq, bytes))
                    onData?.invoke(id, seq, bytes)
                }
                Protocol.MSG_TUNNEL_CREDIT -> {
                    val bytes = f.payload.long("bytes")
                    credits.add(id to bytes)
                    onCredit?.invoke(id, bytes)
                }
                Protocol.MSG_TUNNEL_EOF -> {
                    eofs.add(id)
                    onEof?.invoke(id)
                }
                Protocol.MSG_TUNNEL_ABORT -> {
                    val reason = f.payload.str("reason")
                    aborts.add(id to reason)
                    onAbort?.invoke(id, reason)
                }
            }
        }
    }

    fun nextSeq(id: String): Long = seqs.merge(id, 1L) { a, _ -> a + 1 }!!

    /** 发一块宿主→客户端数据（canonical base64，自动 seq 从 1 连续）。 */
    fun sendData(id: String, bytes: ByteArray): Long {
        val seq = nextSeq(id)
        transport.emit(
            Protocol.MSG_TUNNEL_DATA,
            buildJsonObject {
                put("id", id)
                put("seq", seq)
                put("data", Base64.getEncoder().encodeToString(bytes))
            }
        )
        return seq
    }

    fun sendEof(id: String) {
        transport.emit(Protocol.MSG_TUNNEL_EOF, buildJsonObject { put("id", id) })
    }

    fun sendAbort(id: String, reason: String) {
        transport.emit(
            Protocol.MSG_TUNNEL_ABORT,
            buildJsonObject {
                put("id", id)
                put("reason", reason)
            }
        )
    }

    fun sendCredit(id: String, bytes: Long) {
        transport.emit(
            Protocol.MSG_TUNNEL_CREDIT,
            buildJsonObject {
                put("id", id)
                put("bytes", bytes)
            }
        )
    }

    /** 回发一段原始 HTTP 响应字节（可只发头/部分 body，再手动 sendEof/sendAbort）。 */
    fun sendRaw(id: String, raw: ByteArray, eof: Boolean = true) {
        if (raw.isNotEmpty()) sendData(id, raw)
        if (eof) sendEof(id)
    }

    /** 回发一个完整 HTTP 响应（默认自动补 Content-Length；`autoLength=false` 时不补）。 */
    fun respondHttp(
        id: String,
        status: Int,
        headers: List<String> = emptyList(),
        body: ByteArray = ByteArray(0),
        autoLength: Boolean = true,
        eof: Boolean = true
    ) {
        val reason = when (status) {
            101 -> "Switching Protocols"
            200 -> "OK"
            204 -> "No Content"
            301 -> "Moved Permanently"
            302 -> "Found"
            401 -> "Unauthorized"
            404 -> "Not Found"
            500 -> "Internal Server Error"
            else -> "Status"
        }
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        for (h in headers) sb.append(h).append("\r\n")
        val hasLen = headers.any { it.substringBefore(':').trim().equals("Content-Length", true) }
        val hasTe = headers.any { it.substringBefore(':').trim().equals("Transfer-Encoding", true) }
        if (autoLength && !hasLen && !hasTe) sb.append("Content-Length: ").append(body.size).append("\r\n")
        sb.append("\r\n")
        val raw = sb.toString().toByteArray(StandardCharsets.UTF_8) + body
        sendRaw(id, raw, eof)
    }

    fun fullBody(id: String): ByteArray {
        val out = ByteArrayOutputStream()
        for ((i, seq, b) in datas) {
            if (i == id && seq >= 1) out.write(b)
        }
        return out.toByteArray()
    }
}

/** 原始解析过的 HTTP 响应（测试断言用）。 */
data class RawResponse(
    val status: Int,
    val statusLine: String,
    val headerLines: List<String>,
    val body: ByteArray,
    val eof: Boolean
) {
    fun header(name: String): String? =
        headerLines.firstOrNull { it.substringBefore(':').trim().equals(name, true) }?.substringAfter(':')?.trim()

    fun headers(name: String): List<String> =
        headerLines.filter { it.substringBefore(':').trim().equals(name, true) }.map { it.substringAfter(':').trim() }
}

/** 读到 CRLFCRLF 的响应头（保留多余字节在同一 input 里给 body 读取用）。 */
fun readHttpHead(input: InputStream): ByteArray? {
    val out = ByteArrayOutputStream()
    var state = 0
    while (true) {
        val b = try {
            input.read()
        } catch (e: SocketTimeoutException) {
            return null
        }
        if (b < 0) return if (out.size() == 0) null else out.toByteArray()
        out.write(b)
        state = when {
            b == 13 -> if (state == 2) 3 else 1
            b == 10 -> if (state == 1) 2 else if (state == 3) 4 else 0
            else -> 0
        }
        if (state == 4) return out.toByteArray()
    }
}

/** 解析响应头 + 按 Content-Length / chunked / EOF 读 body。 */
fun readHttpResponse(input: InputStream, method: String = "GET"): RawResponse {
    val headBytes = readHttpHead(input) ?: throw IllegalStateException("no response head")
    val text = String(headBytes, StandardCharsets.UTF_8)
    val trimmed = text.removeSuffix("\r\n\r\n")
    val lines = trimmed.split("\r\n")
    val m = Regex("^HTTP/1\\.[01] (\\d{3}).*$").matchEntire(lines[0])
        ?: throw IllegalStateException("bad status line: ${lines[0]}")
    val status = m.groupValues[1].toInt()
    val headerLines = lines.drop(1).filter { it.isNotEmpty() }
    val cl = headerLines.firstOrNull { it.substringBefore(':').trim().equals("Content-Length", true) }
        ?.substringAfter(':')?.trim()?.toLongOrNull()
    val chunked = headerLines.any {
        it.substringBefore(':').trim().equals("Transfer-Encoding", true) &&
            it.substringAfter(':').lowercase().contains("chunked")
    }
    val body: ByteArray
    var eof = false
    if (method.equals("HEAD", true) || status == 101 || status == 204 || status == 304) {
        body = ByteArray(0)
    } else if (chunked) {
        body = readChunkedBody(input)
    } else if (cl != null) {
        val out = ByteArrayOutputStream()
        val want = cl.toInt()
        var read = 0
        val buf = ByteArray(8192)
        while (read < want) {
            val n = try {
                input.read(buf, 0, minOf(buf.size, want - read))
            } catch (e: SocketTimeoutException) {
                break
            }
            if (n < 0) {
                eof = true
                break
            }
            out.write(buf, 0, n)
            read += n
        }
        body = out.toByteArray()
    } else {
        // 无 CL / TE：读到连接关闭。
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val n = try {
                input.read(buf)
            } catch (e: SocketTimeoutException) {
                break
            }
            if (n < 0) {
                eof = true
                break
            }
            out.write(buf, 0, n)
        }
        body = out.toByteArray()
    }
    return RawResponse(status, lines[0], headerLines, body, eof)
}

private fun readLineCrlf(input: InputStream): String {
    val out = ByteArrayOutputStream()
    while (true) {
        val b = input.read()
        if (b < 0) break
        out.write(b)
        if (b == 10) break
    }
    return String(out.toByteArray(), StandardCharsets.ISO_8859_1).removeSuffix("\r\n")
}

private fun readChunkedBody(input: InputStream): ByteArray {
    val out = ByteArrayOutputStream()
    while (true) {
        val sizeLine = readLineCrlf(input)
        val size = sizeLine.substringBefore(';').trim().toIntOrNull(16) ?: break
        if (size == 0) {
            // trailers 直到空行
            while (true) {
                val l = readLineCrlf(input)
                if (l.isEmpty()) break
            }
            break
        }
        val buf = ByteArray(size)
        var read = 0
        while (read < size) {
            val n = input.read(buf, read, size - read)
            if (n < 0) break
            read += n
        }
        out.write(buf, 0, read)
        readLineCrlf(input) // 块尾 CRLF
    }
    return out.toByteArray()
}

/** 原始 Socket 浏览器客户端。 */
class RawBrowser(port: Int, timeoutMs: Int = 8_000) : Closeable {
    val socket = Socket("127.0.0.1", port)
    val input: BufferedInputStream
    val output = socket.getOutputStream()

    init {
        socket.soTimeout = timeoutMs
        socket.tcpNoDelay = true
        input = BufferedInputStream(socket.getInputStream())
    }

    fun send(text: String) = send(text.toByteArray(StandardCharsets.ISO_8859_1))

    fun send(bytes: ByteArray) {
        output.write(bytes)
        output.flush()
    }

    fun read(method: String = "GET"): RawResponse = readHttpResponse(input, method)

    override fun close() {
        try {
            socket.close()
        } catch (e: Exception) {
            // ignore
        }
    }
}

/** 一次「发原始请求 → 读响应 → 关闭」。 */
fun rawRequest(port: Int, requestText: String, method: String = "GET"): RawResponse {
    RawBrowser(port).use { b ->
        b.send(requestText)
        return b.read(method)
    }
}
