/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— 回环代理（LoopbackProxy.kt）+ WebTunnel 的纯 JVM 单测（契约 §5.15.6）。
 *
 * 用 FakeTransport / FakeHost 充当宿主；用原始 Socket 充当浏览器，逐字节断言：
 * gate（404 / 前缀 / Host / CONNECT / 被拒路径诊断）、请求头顺序与大小写、chunked 原样转发、
 * 响应头三处改动、401 重放与不可重放、maxStreams 排队与 503、abort→502 / 断连、stop() 拆流、
 * WebSocket 101 原始直穿。
 */
package dsh.rc.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.Closeable
import java.net.ConnectException
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

class LoopbackProxyTest {

    private companion object {
        const val ORIGIN = "http://127.0.0.1:3080"
    }

    private fun indexOfBytes(data: ByteArray, pattern: ByteArray): Int {
        if (pattern.isEmpty()) return 0
        if (pattern.size > data.size) return -1
        outer@ for (i in 0..data.size - pattern.size) {
            for (k in pattern.indices) {
                if (data[i + k] != pattern[k]) continue@outer
            }
            return i
        }
        return -1
    }

    private class Fixture(
        maxStreams: Int = 12,
        chunkBytes: Int = 262_144,
        windowBytes: Int = 1_048_576,
        maxInFlightBytes: Int = 4_194_304,
        maxHeadBytes: Int = 65_536,
        httpIdleMs: Long = 120_000,
        queueLimit: Int = 32,
        replayBufferLimit: Int = 256 * 1024,
        stallMs: Long = 10_000
    ) : Closeable {
        val fake = FakeTransport()
        val tunnel: WebTunnel
        val host: FakeHost
        val proxy: LoopbackProxy
        val port: Int
        val prefix: String

        init {
            fake.sessionResponder = { n ->
                sessionValue(
                    origin = ORIGIN,
                    auth = "bearer-$n",
                    dshVersion = "0.3.0-rc.4",
                    chunkBytes = chunkBytes,
                    windowBytes = windowBytes,
                    maxInFlightBytes = maxInFlightBytes,
                    maxStreams = maxStreams,
                    maxHeadBytes = maxHeadBytes,
                    httpIdleMs = httpIdleMs
                )
            }
            tunnel = WebTunnel(fake, stallMs)
            runBlocking { tunnel.openSession() }
            host = FakeHost(fake)
            proxy = LoopbackProxy(tunnel, queueLimit = queueLimit, replayBufferLimit = replayBufferLimit)
            proxy.start()
            port = proxy.port
            prefix = proxy.prefix
        }

        fun p(suffix: String): String = "/$prefix$suffix"

        fun requestHead(
            method: String,
            pathAndQuery: String,
            headers: List<String> = emptyList(),
            hostHeader: String = "127.0.0.1:$port"
        ): String {
            val sb = StringBuilder()
            sb.append(method).append(' ').append(pathAndQuery).append(" HTTP/1.1\r\n")
            sb.append("Host: ").append(hostHeader).append("\r\n")
            for (h in headers) sb.append(h).append("\r\n")
            sb.append("\r\n")
            return sb.toString()
        }

        fun get(
            pathAndQuery: String,
            headers: List<String> = emptyList(),
            method: String = "GET",
            hostHeader: String? = null
        ): RawResponse {
            RawBrowser(port).use { b ->
                b.send(requestHead(method, pathAndQuery, headers, hostHeader ?: "127.0.0.1:$port"))
                return b.read(method)
            }
        }

        override fun close() {
            proxy.stop()
            tunnel.dispose()
        }
    }

    private fun awaitUntil(timeoutMs: Long = 4_000, label: String = "condition", cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(10)
        }
        assertTrue("timeout waiting for $label", cond())
    }

    // ---- gate（契约 §5.15.6） ----

    @Test
    fun `gate rejects missing prefix wrong host and CONNECT with 404 without forwarding`() {
        Fixture().use { f ->
            // 无前缀
            val r1 = f.get("/")
            assertEquals(404, r1.status)
            // 无前缀带 query（诊断只记路径，不含 query）
            val r2 = f.get("/api/secret?token=query-secret")
            assertEquals(404, r2.status)
            // Host 不符（即使路径带正确前缀）
            val r3 = f.get(f.p("/x"), headers = listOf("X-Test: 1"), hostHeader = "localhost:${f.port}")
            assertEquals(404, r3.status)
            val r3b = RawBrowser(f.port).use { b ->
                b.send("GET ${f.p("/x")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port + 1}\r\n\r\n")
                b.read()
            }
            assertEquals(404, r3b.status)
            // CONNECT
            val r4 = RawBrowser(f.port).use { b ->
                b.send("CONNECT example.com:443 HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n\r\n")
                b.read()
            }
            assertEquals(404, r4.status)

            assertTrue("gate must not open any tunnel stream", f.fake.frames(Protocol.MSG_TUNNEL_OPEN).isEmpty())
            assertTrue("gate must not send any tunnel frame", f.fake.frames(Protocol.MSG_TUNNEL_HEAD).isEmpty())
            val st = f.proxy.stats()
            assertEquals(5, st.gateRejected)
            assertEquals(0, st.requests)
            // 诊断缓冲：路径只到 ? 之前，不含 query / 头 / body
            assertTrue(st.rejectedPaths.contains("/"))
            assertTrue(st.rejectedPaths.contains("/api/secret"))
            assertTrue(st.rejectedPaths.contains(f.p("/x")))
            assertTrue(st.rejectedPaths.any { it.startsWith("example.com") })
            assertTrue(st.rejectedPaths.none { it.contains("?") || it.contains("token") || it.contains("query-secret") })
        }
    }

    @Test
    fun `rejected path ring buffer keeps at most 16 distinct paths without query`() {
        Fixture().use { f ->
            for (i in 0 until 20) {
                val r = f.get("/rejected-$i?token=secret-$i")
                assertEquals(404, r.status)
            }
            var st = f.proxy.stats()
            assertEquals(20, st.gateRejected)
            assertEquals(16, st.rejectedPaths.size)
            assertTrue("oldest entries evicted", st.rejectedPaths.none { it == "/rejected-0" })
            assertTrue(st.rejectedPaths.contains("/rejected-19"))
            assertTrue(st.rejectedPaths.contains("/rejected-4"))
            assertTrue(st.rejectedPaths.none { it.contains("?") || it.contains("secret") || it.contains("token") })

            // 重复路径去重
            assertEquals(404, f.get("/rejected-19?other=query").status)
            st = f.proxy.stats()
            assertEquals(21, st.gateRejected)
            assertEquals(16, st.rejectedPaths.size)
            assertEquals(1, st.rejectedPaths.count { it == "/rejected-19" })
        }
    }

    @Test
    fun `double slash targets are rejected with 404 and not forwarded`() {
        Fixture().use { f ->
            assertEquals(404, f.get(f.p("//evil")).status)
            // 绝对形式归一化后仍以 // 开头
            assertEquals(404, f.get("http://127.0.0.1:${f.port}//evil").status)
            assertTrue(f.fake.frames(Protocol.MSG_TUNNEL_OPEN).isEmpty())
            assertEquals(2, f.proxy.stats().gateRejected)
            assertEquals(0, f.proxy.stats().requests)
            val rp = f.proxy.stats().rejectedPaths
            assertTrue(rp.contains(f.p("//evil")))
            assertTrue(rp.contains("//evil"))
        }
    }

    // ---- 请求头构造 / 前缀剥离 ----

    @Test
    fun `request head preserves header order and casing and strips the prefix`() {
        Fixture().use { f ->
            f.host.onHead = { id, _ ->
                f.host.respondHttp(id, 200, body = "ok".toByteArray())
            }
            val resp = f.get(
                f.p("/api/x?q=1"),
                headers = listOf("X-Upper: One", "x-lower: two", "Accept: */*")
            )
            assertEquals(200, resp.status)
            assertEquals("ok", String(resp.body))
            assertEquals(1, f.host.heads.size)
            val (id, head) = f.host.heads[0]
            assertEquals(
                "GET /api/x?q=1 HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:${f.port}\r\n" +
                    "X-Upper: One\r\n" +
                    "x-lower: two\r\n" +
                    "Accept: */*\r\n\r\n",
                head
            )
            assertTrue(f.host.opens.contains(id to "http"))

            // /<prefix> 视为 /
            assertEquals(200, f.get("/${f.prefix}").status)
            assertEquals("GET / HTTP/1.1", f.host.heads[1].second.substringBefore("\r\n"))
            // /<prefix>?z=1 → /?z=1
            assertEquals(200, f.get("/${f.prefix}?z=1").status)
            assertEquals("GET /?z=1 HTTP/1.1", f.host.heads[2].second.substringBefore("\r\n"))
            // 绝对形式先归一化
            assertEquals(200, f.get("http://127.0.0.1:${f.port}${f.p("/abs?a=1")}").status)
            assertEquals("GET /abs?a=1 HTTP/1.1", f.host.heads[3].second.substringBefore("\r\n"))
            // 前缀后的目标不带前缀，且头顺序 / 大小写原样
            assertTrue(f.host.heads[3].second.contains("\r\nHost: 127.0.0.1:${f.port}\r\n"))
        }
    }

    // ---- 响应头三处改动 ----

    @Test
    fun `response headers are verbatim except Set-Cookie removal and origin Location rewrite`() {
        Fixture().use { f ->
            var n = 0
            f.host.onHead = { id, _ ->
                n += 1
                when (n) {
                    1 -> f.host.respondHttp(
                        id, 200,
                        headers = listOf(
                            "Content-Type: text/plain",
                            "Set-Cookie: session=abc; Path=/",
                            "set-cookie2: old=1; Path=/",
                            "Location: $ORIGIN/next?x=1",
                            "Content-Encoding: identity",
                            "X-Multi: 1",
                            "Content-Length: 2",
                            "X-Multi: 2"
                        ),
                        body = "ok".toByteArray()
                    )
                    2 -> f.host.respondHttp(id, 302, headers = listOf("Location: https://example.com/out"), autoLength = true)
                    3 -> f.host.respondHttp(id, 302, headers = listOf("Location: http://127.0.0.1:9999/same-port-no"), autoLength = true)
                    4 -> f.host.respondHttp(id, 302, headers = listOf("Location: $ORIGIN"), autoLength = true)
                    else -> f.host.respondHttp(id, 200, body = "x".toByteArray())
                }
            }
            val r1 = f.get(f.p("/one"))
            assertEquals(200, r1.status)
            assertEquals("ok", String(r1.body))
            assertTrue("Set-Cookie must be stripped", r1.headers("Set-Cookie").isEmpty())
            assertTrue("Set-Cookie2 must be stripped", r1.headers("Set-Cookie2").isEmpty())
            assertTrue(r1.headerLines.none { it.lowercase().startsWith("set-cookie") })
            assertEquals(
                "http://127.0.0.1:${f.port}/${f.prefix}/next?x=1",
                r1.header("Location")
            )
            // 其余头逐字保留（顺序 / 大小写 / 值）
            val names = r1.headerLines.map { it.substringBefore(':') }
            assertEquals(
                listOf("Content-Type", "Location", "Content-Encoding", "X-Multi", "Content-Length", "X-Multi"),
                names
            )
            assertEquals("identity", r1.header("Content-Encoding"))
            assertEquals("2", r1.header("Content-Length"))
            assertEquals(listOf("1", "2"), r1.headers("X-Multi"))
            assertTrue("CL+no fallback: no Connection: close added", r1.headers("Connection").isEmpty())

            // 外部 origin / 不同端口 / 非 http 均保持原样
            assertEquals("https://example.com/out", f.get(f.p("/two")).header("Location"))
            assertEquals("http://127.0.0.1:9999/same-port-no", f.get(f.p("/three")).header("Location"))
            assertEquals("http://127.0.0.1:${f.port}/${f.prefix}/", f.get(f.p("/four")).header("Location"))
        }
    }

    @Test
    fun `response without content length or transfer encoding gets Connection close except HEAD`() {
        Fixture().use { f ->
            f.host.onHead = { id, head ->
                when {
                    head.startsWith("HEAD ") -> {
                        // HEAD 响应无 CL/TE：不得补 Connection: close
                        val raw = "HTTP/1.1 200 OK\r\nX-Marker: head\r\n\r\n".toByteArray(StandardCharsets.UTF_8)
                        f.host.sendRaw(id, raw, eof = true)
                    }
                    head.startsWith("GET /no-length ") || head.startsWith("GET /no-length?") -> {
                        // GET 响应无 CL/TE：补 Connection: close 并读到 eof 后关闭浏览器连接
                        f.host.respondHttp(id, 200, headers = listOf("Content-Type: text/plain"), body = "hello".toByteArray(), autoLength = false)
                    }
                    else -> f.host.respondHttp(id, 200, body = "next".toByteArray())
                }
            }
            val r = f.get(f.p("/no-length"))
            assertEquals(200, r.status)
            assertEquals("hello", String(r.body))
            assertEquals("close", r.header("Connection"))
            assertTrue(r.eof)

            // HEAD + keep-alive：同一浏览器连接上 HEAD（无 CL/TE）后还能发下一个请求
            RawBrowser(f.port).use { b ->
                b.send(f.requestHead("HEAD", f.p("/head")))
                val head = readHttpResponse(b.input, method = "HEAD")
                assertEquals(200, head.status)
                assertNull("HEAD response must not get Connection: close fallback", head.header("Connection"))
                assertTrue(head.headerLines.contains("X-Marker: head"))
                b.send(f.requestHead("GET", f.p("/next")))
                val next = b.read("GET")
                assertEquals(200, next.status)
                assertEquals("next", String(next.body))
            }
            assertEquals("close", f.get(f.p("/no-length")).header("Connection"))
        }
    }

    // ---- 请求体：Content-Length / chunked 原样流式转发 ----

    @Test
    fun `chunked request body is forwarded verbatim without reframing`() {
        Fixture().use { f ->
            val rawChunked = "4\r\nWiki\r\n5\r\npedia\r\n0\r\nX-Trailer: t\r\n\r\n".toByteArray(StandardCharsets.ISO_8859_1)
            val responded = AtomicBoolean(false)
            f.host.onData = { id, _, _ ->
                val body = f.host.fullBody(id)
                if (!responded.get() && body.size >= rawChunked.size) {
                    responded.set(true)
                    f.host.respondHttp(id, 200, body = "done".toByteArray())
                }
            }
            RawBrowser(f.port).use { b ->
                val head = "POST ${f.p("/api/upload")} HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:${f.port}\r\n" +
                    "Transfer-Encoding: chunked\r\n" +
                    "Content-Type: text/plain\r\n\r\n"
                b.send(head.toByteArray(StandardCharsets.ISO_8859_1))
                b.send(rawChunked)
                val resp = b.read("POST")
                assertEquals(200, resp.status)
                assertEquals("done", String(resp.body))
            }
            assertTrue(responded.get())
            assertEquals(1, f.host.heads.size)
            val (id, headText) = f.host.heads[0]
            assertTrue("Transfer-Encoding header must be preserved verbatim", headText.contains("\r\nTransfer-Encoding: chunked\r\n"))
            assertArrayEquals("chunked framing must be forwarded byte-for-byte", rawChunked, f.host.fullBody(id))
            assertEquals(rawChunked.size.toLong(), f.proxy.stats().bytesUp)
        }
    }

    @Test
    fun `content length body is forwarded as raw bytes`() {
        Fixture().use { f ->
            val body = byteArrayOf(0, 1, 2, 13, 10, 255.toByte())
            val answered = AtomicBoolean(false)
            f.host.onData = { id, _, _ ->
                if (f.host.fullBody(id).size >= body.size && answered.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 200, body = "ok".toByteArray())
                }
            }
            RawBrowser(f.port).use { b ->
                val head = "POST ${f.p("/raw")} HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:${f.port}\r\n" +
                    "Content-Length: ${body.size}\r\n" +
                    "Content-Type: application/octet-stream\r\n\r\n"
                b.send(head.toByteArray(StandardCharsets.ISO_8859_1))
                // 分两次发送 body，验证流式转发
                b.send(body.copyOfRange(0, 3))
                b.send(body.copyOfRange(3, body.size))
                val resp = b.read("POST")
                assertEquals(200, resp.status)
            }
            val (id, headText) = f.host.heads[0]
            assertTrue(headText.contains("\r\nContent-Length: 6\r\n"))
            assertArrayEquals(body, f.host.fullBody(id))
            assertEquals(body.size.toLong(), f.proxy.stats().bytesUp)
        }
    }

    // ---- maxStreams 排队 / 503 ----

    @Test
    fun `maxStreams queues requests and returns 503 when the wait queue is full`() {
        Fixture(maxStreams = 1, queueLimit = 2).use { f ->
            val holdId = AtomicReference("")
            f.host.onHead = { id, head ->
                when {
                    head.startsWith("GET /hold ") -> holdId.set(id) // 故意不回
                    else -> f.host.respondHttp(id, 200, body = "fast".toByteArray())
                }
            }
            // 1) 占住唯一名额
            val holdBrowser = RawBrowser(f.port)
            holdBrowser.send(f.requestHead("GET", f.p("/hold")))
            awaitUntil(label = "hold stream opened") { f.host.heads.size == 1 && holdId.get().isNotEmpty() }
            assertEquals(1, f.proxy.stats().activeStreams)

            // 2) 第 2、3 个请求排队（串行名额上限 1）
            val results = arrayOfNulls<RawResponse>(2)
            val errors = CopyOnWriteArrayList<Throwable>()
            val threads = ArrayList<Thread>()
            for (k in 0 until 2) {
                val t = thread {
                    try {
                        results[k] = f.get(f.p("/q$k"))
                    } catch (e: Throwable) {
                        errors.add(e)
                    }
                }
                threads.add(t)
            }
            awaitUntil(label = "two requests waiting") { f.proxy.stats().queued == 2 }
            Thread.sleep(120)
            assertEquals("queued requests must not open streams past maxStreams", 1, f.fake.frames(Protocol.MSG_TUNNEL_OPEN).size)

            // 3) 第 4 个请求：排队已满（2）→ 立即 503
            val r503 = f.get(f.p("/q-overflow"))
            assertEquals(503, r503.status)
            assertEquals(1, f.fake.frames(Protocol.MSG_TUNNEL_OPEN).size)
            val stWhileQueued = f.proxy.stats()
            assertEquals(2, stWhileQueued.queued)
            assertEquals(1, stWhileQueued.activeStreams)

            // 4) 释放占位流 → 排队请求依次处理
            f.host.respondHttp(holdId.get(), 200, body = "held".toByteArray())
            val heldResp = holdBrowser.read("GET")
            assertEquals(200, heldResp.status)
            assertEquals("held", String(heldResp.body))
            for (t in threads) t.join(6000)
            assertTrue("queued requests failed: $errors", errors.isEmpty())
            for (r in results) {
                assertNotNull(r)
                assertEquals(200, r!!.status)
                assertEquals("fast", String(r.body))
            }
            assertEquals(3, f.fake.frames(Protocol.MSG_TUNNEL_OPEN).size)
            awaitUntil(label = "all slots released") {
                val s = f.proxy.stats()
                s.activeStreams == 0 && s.queued == 0
            }
            holdBrowser.close()
        }
    }

    // ---- 401 重放 ----

    @Test
    fun `401 triggers session refresh and replays the request with the same head and body`() {
        Fixture().use { f ->
            val body = "hello=1".toByteArray()
            val firstId = AtomicReference("")
            val secondId = AtomicReference("")
            val sent401 = AtomicBoolean(false)
            val responseSent = AtomicBoolean(false)
            f.host.onHead = { id, _ ->
                // 真实宿主在读完请求体后才回响应；这里记录每条流的 id。
                if (firstId.get().isEmpty()) firstId.set(id) else secondId.set(id)
            }
            f.host.onData = { id, _, _ ->
                if (id == firstId.get() && f.host.fullBody(id).size >= body.size && sent401.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 401, headers = listOf("Content-Type: text/plain"), body = "unauthorized".toByteArray())
                } else if (id == secondId.get() && f.host.fullBody(id).size >= body.size && responseSent.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 200, body = "after-replay".toByteArray())
                }
            }
            val resp = RawBrowser(f.port).use { b ->
                val head = "POST ${f.p("/api/rpc")} HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:${f.port}\r\n" +
                    "Content-Type: application/json\r\n" +
                    "Content-Length: ${body.size}\r\n\r\n"
                b.send(head.toByteArray(StandardCharsets.ISO_8859_1))
                b.send(body)
                b.read("POST")
            }
            assertTrue("expected replay response to be sent", responseSent.get())
            assertEquals(200, resp.status)
            assertEquals("after-replay", String(resp.body))

            // web.session 发了两次（初始 openSession + 401 刷新），请求均为 volatile
            assertEquals(2, f.fake.requests.size)
            assertEquals(Protocol.MSG_WEB_SESSION, f.fake.requests[0].type)
            assertEquals(Protocol.MSG_WEB_SESSION, f.fake.requests[1].type)
            assertTrue(f.fake.requests[1].volatile)
            assertEquals(2, f.host.heads.size)
            assertEquals("replayed head must equal original head", f.host.heads[0].second, f.host.heads[1].second)
            val id1 = f.host.heads[0].first
            val id2 = f.host.heads[1].first
            assertTrue(id1 != id2)
            assertArrayEquals(body, f.host.fullBody(id1))
            assertArrayEquals("replayed request body must equal original body", body, f.host.fullBody(id2))
            // 401 响应已由宿主以 eof 结束该流（无需 client-reset）；重放使用新流
            val st = f.proxy.stats()
            assertEquals(1, st.replays)
            assertEquals(1, st.requests)
            // bytesUp 只统计浏览器实际发来的请求体（重放的 7 字节不再计一次）
            assertEquals(7L, st.bytesUp)
        }
    }

    @Test
    fun `401 with body beyond replay buffer returns 502 without replay`() {
        Fixture(replayBufferLimit = 16).use { f ->
            val body = ByteArray(32) { 'a'.code.toByte() }
            val firstId = AtomicReference("")
            val sent401 = AtomicBoolean(false)
            f.host.onHead = { id, _ -> firstId.set(id) }
            f.host.onData = { id, _, _ ->
                if (id == firstId.get() && f.host.fullBody(id).size >= body.size && sent401.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 401, body = "unauthorized".toByteArray())
                }
            }
            RawBrowser(f.port).use { b ->
                val head = "POST ${f.p("/big-body")} HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:${f.port}\r\n" +
                    "Content-Length: ${body.size}\r\n\r\n"
                b.send(head.toByteArray(StandardCharsets.ISO_8859_1))
                b.send(body)
                val r = b.read("POST")
                assertEquals(502, r.status)
            }
            assertEquals("session refreshed once", 2, f.fake.requests.size)
            assertEquals("no replay stream opened", 1, f.host.heads.size)
            val st = f.proxy.stats()
            assertEquals(0, st.replays)
            assertEquals(1L, st.aborts["replay-unavailable"])
        }
    }

    @Test
    fun `second 401 marks proxy unauthorized and stops it`() {
        Fixture().use { f ->
            f.host.onHead = { id, _ ->
                f.host.respondHttp(id, 401, body = "unauthorized".toByteArray())
            }
            // 代理在第二次 401 时直接停掉并关闭浏览器连接（不写第三个响应）
            try {
                f.get(f.p("/always-401"))
            } catch (e: Exception) {
                // 连接被关闭，读不到响应头也符合预期
            }
            assertEquals("unauthorized", f.proxy.unavailable.value)
            assertFalse(f.proxy.isRunning)
            assertEquals("session opened twice (initial + one refresh)", 2, f.fake.requests.size)
            assertEquals("request tried twice (original + one replay)", 2, f.host.heads.size)
            assertEquals(1, f.fake.frames(Protocol.MSG_WEB_CLOSE).size)
            // 代理已停：新连接被拒
            var refused = false
            try {
                RawBrowser(f.port).use { b ->
                    b.send(f.requestHead("GET", f.p("/after-stop")))
                    b.read()
                }
            } catch (e: ConnectException) {
                refused = true
            } catch (e: Exception) {
                refused = true
            }
            assertTrue("proxy must stop listening after unauthorized", refused)
        }
    }

    // ---- abort 处理 ----

    @Test
    fun `host abort before response head returns 502 and mid-body abort closes browser connection`() {
        Fixture().use { f ->
            var calls = 0
            f.host.onHead = { id, _ ->
                calls += 1
                if (calls == 1) {
                    f.host.sendAbort(id, "connect-failed")
                } else {
                    // 响应头 + 部分 body，然后 abort
                    val raw = ("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nContent-Type: text/plain\r\n\r\nabc")
                        .toByteArray(StandardCharsets.UTF_8)
                    f.host.sendRaw(id, raw, eof = false)
                    f.host.sendAbort(id, "upstream-reset")
                }
            }
            val r1 = f.get(f.p("/abort-before-head"))
            assertEquals(502, r1.status)
            assertTrue(f.proxy.stats().aborts.containsKey("connect-failed"))

            val r2 = f.get(f.p("/abort-mid-body"))
            assertEquals(200, r2.status)
            assertEquals("partial body only", 3, r2.body.size)
            assertEquals("abc", String(r2.body))
            assertTrue("mid-body abort must leave browser connection closed", r2.eof)
            val st = f.proxy.stats()
            assertEquals(1L, st.aborts["connect-failed"])
            assertEquals(1L, st.aborts["upstream-reset"])
        }
    }

    // ---- stop() ----

    @Test
    fun `stop tears down all streams sends web close and closes browsers`() {
        Fixture().use { f ->
            val heldId = AtomicReference("")
            f.host.onHead = { id, _ -> heldId.set(id) } // 不回 → 流保持活跃
            val browser = RawBrowser(f.port)
            browser.send(f.requestHead("GET", f.p("/hold")))
            awaitUntil(label = "stream open") { heldId.get().isNotEmpty() && f.tunnel.activeStreamCount == 1 }

            f.proxy.stop()
            assertFalse(f.proxy.isRunning)
            assertEquals(0, f.tunnel.activeStreamCount)
            assertNull(f.tunnel.session.value)
            val closes = f.fake.frames(Protocol.MSG_WEB_CLOSE)
            assertEquals(1, closes.size)
            assertTrue(closes[0].volatile)
            assertTrue("stop must not send tunnel.abort for every stream", f.fake.frames(Protocol.MSG_TUNNEL_ABORT).isEmpty())

            // 浏览器连接被关闭（可能先收到一个 502 再 EOF，也可能直接被关）
            val closed = try {
                browser.socket.soTimeout = 2000
                var b = browser.input.read()
                while (b >= 0) b = browser.input.read()
                true
            } catch (e: Exception) {
                true
            }
            assertTrue("browser connection must be closed by stop()", closed)
            browser.close()

            // ServerSocket 已关闭 → 新连接被拒
            var refused = false
            try {
                RawBrowser(f.port).use { b ->
                    b.send(f.requestHead("GET", f.p("/after")))
                    b.read()
                }
            } catch (e: Exception) {
                refused = true
            }
            assertTrue("proxy must not accept after stop()", refused)
            awaitUntil(label = "handler threads released slots and sockets") {
                val s = f.proxy.stats()
                s.activeStreams == 0 && s.activeConnections == 0
            }
        }
    }

    // ---- WebSocket 升级：原始字节双向直穿 ----

    @Test
    fun `websocket upgrade uses ws stream and passes raw bytes both ways`() {
        Fixture().use { f ->
            val wsId = AtomicReference("")
            val serverPayload = CopyOnWriteArrayList<ByteArray>()
            f.host.onHead = { id, head ->
                if (head.startsWith("GET /ws HTTP/1.1")) {
                    wsId.set(id)
                    val raw = ("HTTP/1.1 101 Switching Protocols\r\n" +
                        "Upgrade: websocket\r\n" +
                        "Connection: Upgrade\r\n" +
                        "Sec-WebSocket-Accept: dummy\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                    f.host.sendRaw(id, raw, eof = false)
                } else {
                    f.host.respondHttp(id, 200, body = "x".toByteArray())
                }
            }
            f.host.onData = { id, _, bytes ->
                if (id == wsId.get()) {
                    serverPayload.add(bytes)
                    // 原样回声（代理不解析 WS 帧）
                    f.host.sendData(id, bytes)
                }
            }
            f.host.onEof = { id ->
                if (id == wsId.get()) f.host.sendEof(id)
            }
            RawBrowser(f.port).use { b ->
                val req = "GET ${f.p("/ws")} HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:${f.port}\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
                    "Sec-WebSocket-Version: 13\r\n\r\n"
                b.send(req)
                val headBytes = readHttpHead(b.input)
                assertNotNull(headBytes)
                val headText = String(headBytes!!, StandardCharsets.UTF_8)
                assertTrue(headText.startsWith("HTTP/1.1 101 Switching Protocols\r\n"))
                assertTrue(headText.contains("Sec-WebSocket-Accept: dummy\r\n"))
                awaitUntil(label = "ws stream opened") { f.host.opens.any { it.first == wsId.get() } }
                assertTrue(f.host.opens.contains(wsId.get() to "ws"))
                val headSent = f.host.heads.first { it.first == wsId.get() }.second
                assertTrue("prefix stripped from ws target", headSent.startsWith("GET /ws HTTP/1.1\r\n"))
                assertTrue("upgrade headers preserved", headSent.contains("\r\nConnection: Upgrade\r\n") && headSent.contains("\r\nUpgrade: websocket\r\n"))
                assertTrue(headSent.contains("\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"))

                // 浏览器 → 隧道 → 宿主的字节原样
                val msg1 = "hello-ws-frame".toByteArray(StandardCharsets.ISO_8859_1)
                b.send(msg1)
                val echoed1 = b.input.readNBytes(msg1.size)
                assertArrayEquals(msg1, echoed1)
                val msg2 = byteArrayOf(0x82.toByte(), 0x04, 0x01, 0x02, 0xFF.toByte(), 0x00)
                b.send(msg2)
                val echoed2 = b.input.readNBytes(msg2.size)
                assertArrayEquals(msg2, echoed2)
                awaitUntil(label = "host received browser bytes") { serverPayload.sumOf { it.size } >= msg1.size + msg2.size }
            }
            // 浏览器关闭 → 半关闭隧道（tunnel.eof），宿主回 eof → 流结束
            awaitUntil(label = "ws stream ends") {
                f.tunnel.activeStreamCount == 0 && f.host.eofs.contains(wsId.get())
            }
            assertEquals(1, f.host.heads.size)
        }
    }

    @Test
    fun `unknown-stream on a fresh stream refreshes the session once and replays`() {
        Fixture().use { f ->
            val firstId = AtomicReference("")
            f.host.onHead = { id, _ ->
                if (firstId.get().isEmpty()) {
                    firstId.set(id)
                    // 宿主会话已失效（空闲关闭 / 配对轮换 reset）：新流直接 unknown-stream
                    f.host.sendAbort(id, "unknown-stream")
                } else {
                    f.host.respondHttp(id, 200, body = "recovered".toByteArray())
                }
            }
            val resp = f.get(f.p("/after-reset"))
            assertEquals(200, resp.status)
            assertEquals("recovered", String(resp.body))
            assertEquals("session must be re-opened exactly once", 2, f.fake.requests.size)
            assertEquals(2, f.host.opens.size)
            assertEquals(2, f.host.heads.size)
            assertEquals(1, f.proxy.stats().replays)
        }
    }

    @Test
    fun `repeated unknown-stream gives 502 without looping`() {
        Fixture().use { f ->
            f.host.onHead = { id, _ -> f.host.sendAbort(id, "unknown-stream") }
            val resp = f.get(f.p("/forever-unknown"))
            assertEquals(502, resp.status)
            assertEquals("only initial openSession + one refresh", 2, f.fake.requests.size)
            assertEquals("only original attempt + one replay", 2, f.host.opens.size)
        }
    }

    // ---- http 无进展兜底 client-idle（§5.15.6，2026-12-25 契约补订） ----

    @Test
    fun `http idle without inbound returns 502 to browser and records client-idle`() {
        Fixture(httpIdleMs = 250).use { f ->
            // 宿主保持静默（模拟宿主 reset 后无人通知这条在途 http 流）
            f.host.onHead = { _, _ -> }
            val resp = f.get(f.p("/idle"))
            assertEquals("client-idle before response head must yield 502", 502, resp.status)
            awaitUntil(label = "client-idle abort recorded") { f.proxy.stats().aborts["client-idle"] == 1L }
            val aborts = f.fake.frames(Protocol.MSG_TUNNEL_ABORT)
            assertEquals(1, aborts.size)
            assertEquals("client-idle", aborts[0].payload.str("reason"))
            assertTrue(aborts[0].volatile)
            awaitUntil(label = "stream destroyed") { f.tunnel.activeStreamCount == 0 }
        }
    }

    @Test
    fun `http idle after response head closes the browser connection mid-body`() {
        Fixture(httpIdleMs = 250).use { f ->
            f.host.onHead = { id, _ ->
                val raw = ("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nContent-Type: text/plain\r\n\r\nabc")
                    .toByteArray(StandardCharsets.UTF_8)
                f.host.sendRaw(id, raw, eof = false) // 只发头 + 3 字节，然后静默
            }
            val resp = f.get(f.p("/slow-body"))
            assertEquals(200, resp.status)
            assertEquals("abc", String(resp.body))
            assertTrue("mid-body client-idle must close the browser connection", resp.eof)
            awaitUntil(label = "client-idle abort recorded") { f.proxy.stats().aborts["client-idle"] == 1L }
            assertTrue(
                f.fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                    it.payload.str("reason") == "client-idle"
                }
            )
            awaitUntil(label = "stream destroyed") { f.tunnel.activeStreamCount == 0 }
        }
    }

    @Test
    fun `ws stream is exempt from client-idle in the proxy`() {
        Fixture(httpIdleMs = 200).use { f ->
            val wsId = AtomicReference("")
            f.host.onHead = { id, _ ->
                wsId.set(id)
                val raw = ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: dummy\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                f.host.sendRaw(id, raw, eof = false)
            }
            val browser = RawBrowser(f.port)
            try {
                browser.send(
                    "GET ${f.p("/ws")} HTTP/1.1\r\n" +
                        "Host: 127.0.0.1:${f.port}\r\n" +
                        "Upgrade: websocket\r\n" +
                        "Connection: Upgrade\r\n" +
                        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
                        "Sec-WebSocket-Version: 13\r\n\r\n"
                )
                val headBytes = readHttpHead(browser.input)
                assertNotNull(headBytes)
                assertTrue(String(headBytes!!, StandardCharsets.UTF_8).startsWith("HTTP/1.1 101 "))
                // 远超 httpIdleMs 的静默：ws 流不得被 client-idle 中止
                Thread.sleep(450)
                assertTrue("ws stream must stay active", f.tunnel.activeStreamCount == 1)
                assertTrue(
                    "ws stream must not receive client-idle abort",
                    f.fake.frames(Protocol.MSG_TUNNEL_ABORT).none { it.payload.str("reason") == "client-idle" }
                )
                // 静默之后仍可正常直穿
                f.host.sendData(wsId.get(), "after-idle".toByteArray(StandardCharsets.ISO_8859_1))
                val got = browser.input.readNBytes("after-idle".length)
                assertEquals("after-idle", String(got, StandardCharsets.ISO_8859_1))
            } finally {
                browser.close()
            }
            // 浏览器关闭 → 浏览器→隧道线程发 tunnel.eof；宿主回 eof 结束流
            f.host.sendEof(wsId.get())
            awaitUntil(label = "ws stream ended") { f.tunnel.activeStreamCount == 0 }
            assertTrue(f.proxy.stats().aborts["client-idle"] == null)
        }
    }

    @Test
    fun `unknown-stream session recovery is not preempted by client-idle`() {
        Fixture(httpIdleMs = 1_000).use { f ->
            val firstId = AtomicReference("")
            f.host.onHead = { id, _ ->
                if (firstId.get().isEmpty()) {
                    firstId.set(id)
                    f.host.sendAbort(id, "unknown-stream")
                } else {
                    f.host.respondHttp(id, 200, body = "after-unknown".toByteArray())
                }
            }
            val resp = f.get(f.p("/unknown-idle"))
            assertEquals(200, resp.status)
            assertEquals("after-unknown", String(resp.body))
            assertEquals(1, f.proxy.stats().replays)
            assertNull("unknown-stream recurrence must not be preempted by client-idle", f.proxy.stats().aborts["client-idle"])
            assertEquals(2, f.fake.requests.size)
        }
    }

    // ---- 审查修复回归（H）：reset / 幂等 / 并发 401 / 多种重放 / 响应头字节 / interim 1xx / 恢复窗口 ----

    @Test
    fun `link reset automatically stops the proxy and closes browser connections without sending frames`() {
        Fixture().use { f ->
            val heldId = AtomicReference("")
            f.host.onHead = { id, _ -> heldId.set(id) } // 保持一条在途 http 流，不回包
            val browser = RawBrowser(f.port)
            try {
                browser.send(f.requestHead("GET", f.p("/hold-on-reset")))
                awaitUntil(label = "stream open") { heldId.get().isNotEmpty() && f.tunnel.activeStreamCount == 1 }
                val framesBefore = f.fake.sent.size
                f.fake.fireReset("peer-left")
                awaitUntil(label = "proxy stopped by link reset") {
                    !f.proxy.isRunning && f.tunnel.activeStreamCount == 0 && f.tunnel.session.value == null
                }
                assertEquals("link reset must not send tunnel.abort / web.close", framesBefore, f.fake.sent.size)
                // 浏览器连接被关闭
                val closed = try {
                    browser.socket.soTimeout = 2000
                    var b = browser.input.read()
                    while (b >= 0) b = browser.input.read()
                    true
                } catch (e: Exception) {
                    true
                }
                assertTrue("browser connection must be closed on link reset", closed)
            } finally {
                browser.close()
            }
            // 不再接受新连接
            var refused = false
            try {
                RawBrowser(f.proxy.port).use { b ->
                    b.send(f.requestHead("GET", f.p("/after-reset")))
                    b.read()
                }
            } catch (e: Exception) {
                refused = true
            }
            assertTrue("proxy must stop listening after link reset", refused)
            // reset 后再 stop 仍是幂等 no-op
            f.proxy.stop()
            assertFalse(f.proxy.isRunning)
        }
    }

    @Test
    fun `stop is idempotent and the proxy can be restarted after stop`() {
        Fixture().use { f ->
            f.host.onHead = { id, _ -> f.host.respondHttp(id, 200, body = "ok".toByteArray()) }
            assertEquals(200, f.get(f.p("/one")).status)
            val oldPort = f.port
            f.proxy.stop()
            f.proxy.stop() // 连调两次：幂等，不再发第二个 web.close
            assertFalse(f.proxy.isRunning)
            assertNull(f.tunnel.session.value)
            assertEquals("web.close must be sent exactly once", 1, f.fake.frames(Protocol.MSG_WEB_CLOSE).size)
            // 旧端口连接失败
            var oldPortFailed = false
            try {
                RawBrowser(oldPort).use { b ->
                    b.send(f.requestHead("GET", f.p("/old")))
                    b.read()
                }
            } catch (e: Exception) {
                oldPortFailed = true
            }
            assertTrue("old port must be closed after stop", oldPortFailed)
            // reset 回调后再 stop 仍幂等
            f.fake.fireReset("peer-left")
            f.proxy.stop()
            // 重新 openSession + start（新端口/新前缀），代理可再次服务
            runBlocking { f.tunnel.openSession() }
            f.proxy.start()
            assertTrue(f.proxy.isRunning)
            val newPort = f.proxy.port
            assertTrue(newPort > 0)
            val resp = rawRequest(
                newPort,
                "GET /${f.proxy.prefix}/two HTTP/1.1\r\nHost: 127.0.0.1:$newPort\r\n\r\n"
            )
            assertEquals(200, resp.status)
            assertEquals("ok", String(resp.body))
            f.proxy.stop()
            assertFalse(f.proxy.isRunning)
        }
    }

    @Test
    fun `requests arriving during session recovery wait instead of returning 502`() {
        Fixture().use { f ->
            val entered = CountDownLatch(1)
            val release = CountDownLatch(1)
            f.fake.sessionResponder = { n ->
                entered.countDown()
                assertTrue("release latch timed out", release.await(5, TimeUnit.SECONDS))
                sessionValue(
                    origin = ORIGIN,
                    auth = "bearer-recovered-$n",
                    dshVersion = "0.3.0-rc.4",
                    chunkBytes = 262_144,
                    windowBytes = 1_048_576,
                    maxInFlightBytes = 4_194_304,
                    maxStreams = 12,
                    maxHeadBytes = 65_536,
                    httpIdleMs = 120_000
                )
            }
            val first401Sent = AtomicBoolean(false)
            f.host.onHead = { id, head ->
                val isFirst = head.startsWith("GET /first ")
                if (isFirst && first401Sent.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 401, body = "unauth".toByteArray())
                } else {
                    f.host.respondHttp(id, 200, body = (if (isFirst) "first-ok" else "second-ok").toByteArray())
                }
            }
            val results = arrayOfNulls<RawResponse>(2)
            val errors = CopyOnWriteArrayList<Throwable>()
            val t1 = thread {
                try {
                    results[0] = f.get(f.p("/first"))
                } catch (e: Throwable) {
                    errors.add(e)
                }
            }
            assertTrue("recovery must enter web.session", entered.await(5, TimeUnit.SECONDS))
            val t2 = thread {
                try {
                    results[1] = f.get(f.p("/second"))
                } catch (e: Throwable) {
                    errors.add(e)
                }
            }
            Thread.sleep(180)
            assertTrue("request arriving during recovery must still be waiting", t2.isAlive)
            assertEquals("recovery in flight must not open new tunnel streams", 1, f.host.opens.size)
            release.countDown()
            t1.join(6000)
            t2.join(6000)
            assertTrue("errors: $errors", errors.isEmpty())
            assertNotNull("first request must complete", results[0])
            assertNotNull("queued request must complete", results[1])
            assertEquals(200, results[0]!!.status)
            assertEquals("first-ok", String(results[0]!!.body))
            assertEquals(200, results[1]!!.status)
            assertEquals("second-ok", String(results[1]!!.body))
            assertEquals("only initial + one recovery web.session", 2, f.fake.requests.size)
            assertEquals(2, f.fake.sessionCalls.get())
            assertEquals("only the triggering request is a replay", 1, f.proxy.stats().replays)
            assertTrue(f.proxy.isRunning)
            assertNull(f.proxy.unavailable.value)
        }
    }

    @Test
    fun `session reopen failure marks unavailable and stops the proxy`() {
        val cases: List<Pair<String, Pair<() -> kotlinx.serialization.json.JsonObject, String>>> = listOf(
            "web-unavailable reason" to (
                ({ throw LinkException("web-unavailable: disabled", "web-unavailable", "disabled") }) to "disabled"
                ),
            "generic failure" to (
                ({ throw LinkException("request timeout") }) to "reauth-failed"
                ),
            "malformed session value" to (
                ({
                    kotlinx.serialization.json.buildJsonObject {
                        put("origin", "")
                        put("auth", "x")
                        put("limits", kotlinx.serialization.json.buildJsonObject { })
                    }
                }) to "reauth-failed"
                )
        )
        for ((label, pair) in cases) {
            val responder = pair.first
            val expected = pair.second
            Fixture().use { f ->
                f.fake.sessionResponder = { responder() }
                f.host.onHead = { id, _ -> f.host.respondHttp(id, 401, body = "unauth".toByteArray()) }
                var resp: RawResponse? = null
                try {
                    resp = f.get(f.p("/fail-reauth"))
                } catch (e: Throwable) {
                    // 浏览器侧也可能先看到连接被关闭
                }
                if (resp != null) assertEquals("$label: triggering request gets 502", 502, resp.status)
                assertEquals("$label: unavailable reason", expected, f.proxy.unavailable.value)
                awaitUntil(label = "$label: proxy stopped") { !f.proxy.isRunning }
                assertEquals("$label: one initial + one failed recovery", 2, f.fake.requests.size)
                assertEquals("$label: no replay stream", 1, f.host.heads.size)
                var refused = false
                try {
                    RawBrowser(f.proxy.port).use { b ->
                        b.send(f.requestHead("GET", f.p("/after-failure")))
                        b.read()
                    }
                } catch (e: Exception) {
                    refused = true
                }
                assertTrue("$label: port must be closed after stop()", refused)
            }
        }
    }

    @Test
    fun `concurrent 401 responses refresh the session only once`() {
        Fixture().use { f ->
            val seenHeads = ArrayList<String>()
            f.host.onHead = { id, head ->
                synchronized(seenHeads) {
                    seenHeads.add(id)
                    when (seenHeads.size) {
                        1 -> Unit // 第一条请求：先挂起
                        2 -> {
                            // 第二条请求的头刚发出（WebTunnel 锁内）：一次性把两个 401 都排进各自事件队列，
                            // 保证两个处理器都先看到 401，再进入会话恢复。
                            f.host.respondHttp(seenHeads[0], 401, body = "unauth".toByteArray())
                            f.host.respondHttp(seenHeads[1], 401, body = "unauth".toByteArray())
                        }
                        else -> {
                            val body = if (head.startsWith("GET /c1 ")) "c1-ok" else "c2-ok"
                            f.host.respondHttp(id, 200, body = body.toByteArray())
                        }
                    }
                }
            }
            val results = arrayOfNulls<RawResponse>(2)
            val errors = CopyOnWriteArrayList<Throwable>()
            val threads = (0 until 2).map { i ->
                thread {
                    try {
                        results[i] = f.get(f.p("/c${i + 1}"))
                    } catch (e: Throwable) {
                        errors.add(e)
                    }
                }
            }
            for (t in threads) t.join(8000)
            assertTrue("errors: $errors", errors.isEmpty())
            assertNotNull(results[0])
            assertNotNull(results[1])
            assertEquals(200, results[0]!!.status)
            assertEquals(200, results[1]!!.status)
            assertEquals(
                setOf("c1-ok", "c2-ok"),
                setOf(String(results[0]!!.body), String(results[1]!!.body))
            )
            assertEquals("both concurrent 401s must share ONE web.session reopen", 2, f.fake.sessionCalls.get())
            assertEquals(2, f.fake.requests.size)
            assertEquals(4, f.host.heads.size) // 2 原始 + 2 重放
            assertEquals(2, f.proxy.stats().replays)
            assertTrue(f.proxy.isRunning)
            assertNull(f.proxy.unavailable.value)
        }
    }

    @Test
    fun `401 replay works for GET requests with an empty body`() {
        Fixture().use { f ->
            val calls = AtomicReference(0)
            f.host.onHead = { id, _ ->
                if (calls.getAndSet(calls.get() + 1) == 0) {
                    f.host.respondHttp(id, 401, body = "unauth".toByteArray())
                } else {
                    f.host.respondHttp(id, 200, body = "get-ok".toByteArray())
                }
            }
            val resp = f.get(f.p("/get-replay"))
            assertEquals(200, resp.status)
            assertEquals("get-ok", String(resp.body))
            assertEquals(2, f.host.heads.size)
            assertEquals(f.host.heads[0].second, f.host.heads[1].second)
            assertTrue("GET replay must not send tunnel.data", f.fake.frames(Protocol.MSG_TUNNEL_DATA).isEmpty())
            assertEquals(1, f.proxy.stats().replays)
            assertEquals(2, f.fake.sessionCalls.get())
        }
    }

    @Test
    fun `401 replay resends chunked request body verbatim`() {
        Fixture().use { f ->
            val rawChunked = "4\r\nWiki\r\n5\r\npedia\r\n0\r\nX-Replay: 1\r\n\r\n".toByteArray(StandardCharsets.ISO_8859_1)
            val firstId = AtomicReference("")
            val secondId = AtomicReference("")
            val sent401 = AtomicBoolean(false)
            val sent200 = AtomicBoolean(false)
            f.host.onHead = { id, _ ->
                if (firstId.get().isEmpty()) firstId.set(id) else secondId.set(id)
            }
            f.host.onData = { id, _, _ ->
                if (id == firstId.get() && f.host.fullBody(id).size >= rawChunked.size && sent401.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 401, headers = listOf("Content-Type: text/plain"), body = "unauth".toByteArray())
                } else if (id == secondId.get() && f.host.fullBody(id).size >= rawChunked.size && sent200.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 200, body = "chunk-replayed".toByteArray())
                }
            }
            RawBrowser(f.port).use { b ->
                b.send(
                    ("POST ${f.p("/chunk-replay")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                        "Transfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                )
                b.send(rawChunked)
                val r = b.read("POST")
                assertEquals(200, r.status)
                assertEquals("chunk-replayed", String(r.body))
            }
            assertEquals(2, f.host.heads.size)
            assertTrue(f.host.heads[0].second.contains("\r\nTransfer-Encoding: chunked\r\n"))
            assertTrue(f.host.heads[1].second.contains("\r\nTransfer-Encoding: chunked\r\n"))
            assertEquals(f.host.heads[0].second, f.host.heads[1].second)
            val id1 = f.host.heads[0].first
            val id2 = f.host.heads[1].first
            assertArrayEquals(rawChunked, f.host.fullBody(id1))
            assertArrayEquals("replayed chunked body must be byte-for-byte identical", rawChunked, f.host.fullBody(id2))
            assertEquals(1, f.proxy.stats().replays)
        }
    }

    @Test
    fun `401 on a WebSocket handshake reopens the session and completes the upgrade once`() {
        Fixture().use { f ->
            val firstId = AtomicReference("")
            val secondId = AtomicReference("")
            f.host.onHead = { id, _ ->
                if (firstId.get().isEmpty()) {
                    firstId.set(id)
                    f.host.respondHttp(id, 401, body = "unauth".toByteArray())
                } else {
                    secondId.set(id)
                    val raw = ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                        .toByteArray(StandardCharsets.ISO_8859_1)
                    f.host.sendRaw(id, raw, eof = false)
                }
            }
            f.host.onData = { id, _, bytes -> if (id == secondId.get()) f.host.sendData(id, bytes) }
            f.host.onEof = { id -> if (id == secondId.get()) f.host.sendEof(id) }
            val browser = RawBrowser(f.port)
            try {
                browser.send(
                    "GET ${f.p("/ws-401")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
                        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
                )
                val headBytes = readHttpHead(browser.input)
                assertNotNull(headBytes)
                val headText = String(headBytes!!, StandardCharsets.ISO_8859_1)
                assertTrue("browser must receive the replayed 101, not the 401: $headText", headText.startsWith("HTTP/1.1 101 Switching Protocols\r\n"))
                assertFalse(headText.contains("401"))
                // 重放升级后字节仍双向直穿
                browser.send("ws-after-replay".toByteArray(StandardCharsets.ISO_8859_1))
                val echo = browser.input.readNBytes("ws-after-replay".length)
                assertEquals("ws-after-replay", String(echo, StandardCharsets.ISO_8859_1))
            } finally {
                browser.close()
            }
            awaitUntil(label = "ws stream closed") { f.tunnel.activeStreamCount == 0 }
            assertTrue(f.host.opens.contains(firstId.get() to "ws"))
            assertTrue(f.host.opens.contains(secondId.get() to "ws"))
            assertEquals(1, f.proxy.stats().replays)
            assertEquals(2, f.fake.sessionCalls.get())
        }
    }

    @Test
    fun `non utf8 and utf8 response header bytes are passed through verbatim`() {
        Fixture().use { f ->
            val utf8Value = "中文头".toByteArray(StandardCharsets.UTF_8)
            val rawHead = java.io.ByteArrayOutputStream().apply {
                write("HTTP/1.1 200 OK\r\nX-Utf8: ".toByteArray(StandardCharsets.US_ASCII))
                write(utf8Value)
                write("\r\nX-Latin: caf".toByteArray(StandardCharsets.US_ASCII))
                write(byteArrayOf(0xE9.toByte(), 0x80.toByte())) // 非法 UTF-8 字节（é + 续字节孤立）
                write("\r\nContent-Length: 2\r\n\r\nok".toByteArray(StandardCharsets.US_ASCII))
            }.toByteArray()
            f.host.onHead = { id, _ -> f.host.sendRaw(id, rawHead, eof = true) }
            RawBrowser(f.port).use { b ->
                b.send(f.requestHead("GET", f.p("/raw-head-bytes")))
                val headBytes = readHttpHead(b.input)
                assertNotNull(headBytes)
                val headText = String(headBytes!!, StandardCharsets.ISO_8859_1)
                assertFalse("non-UTF-8 bytes must never become U+FFFD", headText.contains('\uFFFD'))
                // 非 UTF-8 单字节 0xE9 / 0x80 原样保留
                val latinMarker = "X-Latin: caf".toByteArray(StandardCharsets.US_ASCII)
                val idx = indexOfBytes(headBytes, latinMarker)
                assertTrue("X-Latin header must be present", idx >= 0)
                assertEquals(0xE9, headBytes[idx + latinMarker.size].toInt() and 0xFF)
                assertEquals(0x80, headBytes[idx + latinMarker.size + 1].toInt() and 0xFF)
                // 合法 UTF-8 头值逐字节保留
                val utf8Marker = "X-Utf8: ".toByteArray(StandardCharsets.US_ASCII)
                val uIdx = indexOfBytes(headBytes, utf8Marker)
                assertTrue("X-Utf8 header must be present", uIdx >= 0)
                val gotUtf8 = headBytes.copyOfRange(uIdx + utf8Marker.size, uIdx + utf8Marker.size + utf8Value.size)
                assertArrayEquals(utf8Value, gotUtf8)
                // body 仍正常
                val body = b.input.readNBytes(2)
                assertEquals("ok", String(body, StandardCharsets.US_ASCII))
            }
        }
    }

    @Test
    fun `dropping Set-Cookie also drops its obs-fold continuation lines`() {
        Fixture().use { f ->
            val raw = ("HTTP/1.1 200 OK\r\n" +
                "Content-Type: text/plain\r\n" +
                "Set-Cookie: sid=abc;\r\n" +
                " Path=/\r\n" +
                "\tHttpOnly\r\n" +
                "set-cookie2: old=1;\r\n" +
                " Max-Age=10\r\n" +
                "X-Keep: one\r\n" +
                "\tfolded-keep\r\n" +
                "Content-Length: 2\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
            f.host.onHead = { id, _ -> f.host.sendRaw(id, raw + "ok".toByteArray(StandardCharsets.US_ASCII), eof = true) }
            RawBrowser(f.port).use { b ->
                b.send(f.requestHead("GET", f.p("/fold")))
                val headBytes = readHttpHead(b.input)
                assertNotNull(headBytes)
                val headText = String(headBytes!!, StandardCharsets.ISO_8859_1)
                assertFalse(headText.contains("Set-Cookie", ignoreCase = true))
                assertFalse(headText.contains("sid=abc"))
                assertFalse("Set-Cookie continuation (Path) must be dropped", headText.contains("Path=/"))
                assertFalse("Set-Cookie continuation (HttpOnly) must be dropped", headText.contains("HttpOnly"))
                assertFalse(headText.contains("set-cookie2", ignoreCase = true))
                assertFalse("Set-Cookie2 continuation (Max-Age) must be dropped", headText.contains("Max-Age"))
                // 其它头的 obs-fold 续行原样保留
                assertTrue(headText.contains("X-Keep: one\r\n\tfolded-keep\r\n"))
                assertTrue(headText.contains("Content-Length: 2\r\n"))
                assertFalse("CL present: no Connection: close fallback", headText.contains("Connection: close"))
                val body = b.input.readNBytes(2)
                assertEquals("ok", String(body, StandardCharsets.US_ASCII))
            }
        }
    }

    @Test
    fun `interim 1xx responses are passed through raw and final response is parsed next`() {
        Fixture().use { f ->
            val raw = ("HTTP/1.1 103 Early Hints\r\n" +
                "Link: </app.js>; rel=preload\r\n\r\n" +
                "HTTP/1.1 100 Continue\r\n\r\n" +
                "HTTP/1.1 200 OK\r\n" +
                "Content-Length: 2\r\n" +
                "X-Final: yes\r\n\r\nok").toByteArray(StandardCharsets.ISO_8859_1)
            f.host.onHead = { id, _ -> f.host.sendRaw(id, raw, eof = true) }
            RawBrowser(f.port).use { b ->
                b.send(f.requestHead("GET", f.p("/interim")))
                val h1 = String(readHttpHead(b.input)!!, StandardCharsets.ISO_8859_1)
                assertEquals("HTTP/1.1 103 Early Hints\r\nLink: </app.js>; rel=preload\r\n\r\n", h1)
                val h2 = String(readHttpHead(b.input)!!, StandardCharsets.ISO_8859_1)
                assertEquals("HTTP/1.1 100 Continue\r\n\r\n", h2)
                val h3 = String(readHttpHead(b.input)!!, StandardCharsets.ISO_8859_1)
                assertTrue(h3.startsWith("HTTP/1.1 200 OK\r\n"))
                assertTrue(h3.contains("Content-Length: 2\r\n"))
                assertTrue(h3.contains("X-Final: yes\r\n"))
                assertFalse("final response has Content-Length: no Connection: close", h3.contains("Connection: close"))
                val body = b.input.readNBytes(2)
                assertEquals("ok", String(body, StandardCharsets.US_ASCII))
            }
            // 最终响应只统计一次，但字节统计含 interim 头 + 最终头 + body
            assertEquals(raw.size.toLong(), f.proxy.stats().bytesDown)
        }
    }

    @Test
    fun `existing Connection close header is preserved when the fallback applies`() {
        Fixture().use { f ->
            val raw = "HTTP/1.1 200 OK\r\nConnection: keep-alive, close\r\nX-A: 1\r\n\r\nhello"
                .toByteArray(StandardCharsets.ISO_8859_1)
            f.host.onHead = { id, _ -> f.host.sendRaw(id, raw, eof = true) }
            RawBrowser(f.port).use { b ->
                b.send(f.requestHead("GET", f.p("/conn-close")))
                val head = String(readHttpHead(b.input)!!, StandardCharsets.ISO_8859_1)
                // 已有 Connection: close token → 逐字保留原行，不重复补 Connection: close
                assertEquals(1, Regex("(?im)^connection\\s*:").findAll(head).count())
                assertTrue(head.contains("Connection: keep-alive, close\r\n"))
                val body = b.input.readNBytes(5)
                assertEquals("hello", String(body, StandardCharsets.US_ASCII))
            }
        }
    }

    // ---- 契约补订 2026-12-25：gate 状态码统一 / http 不发 eof / client-idle 双向 / 提前 401 先捕获请求体 ----

    @Test
    fun `gate rejects non chunked transfer encoding malformed headers and lowercase CONNECT without opening streams`() {
        Fixture().use { f ->
            // 非 chunked 的 Transfer-Encoding → 400
            val rTe = rawRequest(
                f.port,
                "POST ${f.p("/te-bad")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                    "Transfer-Encoding: gzip\r\nContent-Length: 0\r\n\r\n"
            )
            assertEquals(400, rTe.status)
            // chunked 不是最后一个传输编码 → 400
            val rTe2 = rawRequest(
                f.port,
                "POST ${f.p("/te-order")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                    "Transfer-Encoding: chunked, gzip\r\n\r\n"
            )
            assertEquals(400, rTe2.status)
            // 畸形请求头（缺冒号）→ 400
            val rBad = rawRequest(
                f.port,
                "GET ${f.p("/bad-header")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nBadHeaderWithoutColon\r\n\r\n"
            )
            assertEquals(400, rBad.status)
            // 冲突 Content-Length → 400
            val rCl = rawRequest(
                f.port,
                "POST ${f.p("/bad-cl")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n"
            )
            assertEquals(400, rCl.status)
            // 完全无法解析的请求行 → 400（计入 gateRejected；无路径可记）
            val rGarbage = rawRequest(f.port, "GARBAGE\r\n\r\n")
            assertEquals(400, rGarbage.status)
            // 小写 connect → 404（大小写不敏感）
            val rConnect = rawRequest(
                f.port,
                "connect example.com:443 HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n\r\n"
            )
            assertEquals(404, rConnect.status)

            assertTrue("rejected requests must never open tunnel streams", f.fake.frames(Protocol.MSG_TUNNEL_OPEN).isEmpty())
            assertTrue("rejected requests must never send tunnel data/head", f.fake.frames(Protocol.MSG_TUNNEL_HEAD).isEmpty())
            val st = f.proxy.stats()
            assertEquals(6, st.gateRejected)
            assertEquals("gate-rejected requests must not count as requests", 0, st.requests)
            val rp = st.rejectedPaths
            assertTrue(rp.contains(f.p("/te-bad")))
            assertTrue(rp.contains(f.p("/te-order")))
            assertTrue(rp.contains(f.p("/bad-header")))
            assertTrue(rp.contains(f.p("/bad-cl")))
            assertTrue(rp.any { it.contains("example.com") })
            assertTrue(rp.none { it.contains("?") })
        }
    }

    @Test
    fun `transfer encoding gzip chunked is accepted and forwarded verbatim`() {
        Fixture().use { f ->
            val rawChunked = "3\r\nabc\r\n0\r\n\r\n".toByteArray(StandardCharsets.ISO_8859_1)
            val seenId = AtomicReference("")
            val answered = AtomicBoolean(false)
            f.host.onHead = { id, _ -> seenId.set(id) }
            f.host.onData = { id, _, _ ->
                if (id == seenId.get() && f.host.fullBody(id).size >= rawChunked.size && answered.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 200, body = "te-ok".toByteArray())
                }
            }
            RawBrowser(f.port).use { b ->
                b.send(
                    ("POST ${f.p("/te-ok")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                        "Transfer-Encoding: gzip, chunked\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                )
                b.send(rawChunked)
                val r = b.read("POST")
                assertEquals(200, r.status)
                assertEquals("te-ok", String(r.body))
            }
            assertTrue(f.host.heads[0].second.contains("\r\nTransfer-Encoding: gzip, chunked\r\n"))
            assertArrayEquals(rawChunked, f.host.fullBody(seenId.get()))
        }
    }

    @Test
    fun `slow request body upload with outbound progress is not killed by client-idle`() {
        Fixture(httpIdleMs = 400).use { f ->
            val firstId = AtomicReference("")
            f.host.onHead = { id, _ -> firstId.set(id) } // 宿主保持静默，不回任何入站帧
            val body = ByteArray(12) { (it + 1).toByte() }
            val raw = RawBrowser(f.port)
            try {
                raw.send(
                    ("POST ${f.p("/slow-upload")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                        "Content-Length: ${body.size}\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                )
                // 分 6 次、每次 2 字节、间隔 130ms → 总时长 ~780ms > 2 × httpIdleMs，期间无任何入站帧
                for (i in 0 until 6) {
                    Thread.sleep(130)
                    raw.send(body.copyOfRange(i * 2, i * 2 + 2))
                }
                awaitUntil(label = "host received full body") {
                    firstId.get().isNotEmpty() && f.host.fullBody(firstId.get()).size == body.size
                }
                // 上传完成后宿主才回响应（此时才有入站帧）
                f.host.respondHttp(firstId.get(), 200, body = "uploaded-ok".toByteArray())
                val resp = raw.read("POST")
                assertEquals(200, resp.status)
                assertEquals("uploaded-ok", String(resp.body))
                assertArrayEquals(body, f.host.fullBody(firstId.get()))
                assertNull(
                    "healthy slow upload with outbound progress must not be aborted by client-idle",
                    f.proxy.stats().aborts["client-idle"]
                )
                assertTrue(f.fake.frames(Protocol.MSG_TUNNEL_ABORT).none { it.payload.str("reason") == "client-idle" })
            } finally {
                raw.close()
            }
        }
    }

    @Test
    fun `http streams never send tunnel eof and abort client-abort when the browser closes mid request body`() {
        Fixture().use { f ->
            val heldId = AtomicReference("")
            f.host.onHead = { id, _ -> heldId.set(id) } // 不回任何响应
            val body = ByteArray(100) { 7 }
            val browser = RawBrowser(f.port)
            browser.send(
                ("POST ${f.p("/browser-gone")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                    "Content-Length: ${body.size}\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
            )
            browser.send(body.copyOfRange(0, 10))
            awaitUntil(label = "http stream open and partial body forwarded") {
                heldId.get().isNotEmpty() && f.host.fullBody(heldId.get()).isNotEmpty()
            }
            // 浏览器在请求体尚未发完时关闭连接；此时 http 流仍活着
            browser.close()
            // 浏览器连接 EOF → abort(client-abort)；绝不对 http 流发 tunnel.eof
            awaitUntil(label = "client-abort sent after browser closed mid body") {
                f.fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                    it.payload.str("id") == heldId.get() && it.payload.str("reason") == TunnelAbortReason.CLIENT_ABORT
                }
            }
            assertTrue("http streams must never send tunnel.eof", f.fake.frames(Protocol.MSG_TUNNEL_EOF).isEmpty())
            awaitUntil(label = "stream destroyed") { f.tunnel.activeStreamCount == 0 }
        }
    }

    @Test
    fun `early 401 before the request body finishes drains captures and replays the complete body`() {
        Fixture().use { f ->
            val body = "early-replay-body-1234".toByteArray(StandardCharsets.US_ASCII)
            val first = body.copyOfRange(0, 8)
            val rest = body.copyOfRange(8, body.size)
            val firstId = AtomicReference("")
            val secondId = AtomicReference("")
            val firstChunkSeen = CountDownLatch(1)
            val sent401 = AtomicBoolean(false)
            val answered = AtomicBoolean(false)
            f.host.onHead = { id, _ ->
                if (firstId.get().isEmpty()) firstId.set(id) else secondId.set(id)
            }
            f.host.onData = { id, _, _ ->
                if (id == firstId.get() && f.host.fullBody(id).size >= first.size && sent401.compareAndSet(false, true)) {
                    // 宿主只收到第一块就回 401 并结束旧流（远早于请求体转发完）
                    f.host.respondHttp(id, 401, body = "unauth".toByteArray())
                    firstChunkSeen.countDown()
                } else if (id == secondId.get() && f.host.fullBody(id).size >= body.size && answered.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 200, body = "early-replayed".toByteArray())
                }
            }
            val raw = RawBrowser(f.port)
            try {
                raw.send(
                    ("POST ${f.p("/early-401")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                        "Content-Length: ${body.size}\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                )
                raw.send(first)
                assertTrue("host must receive the first chunk", firstChunkSeen.await(5, TimeUnit.SECONDS))
                Thread.sleep(80) // 401 已到达并被代理处理；浏览器此时才发剩余请求体
                raw.send(rest)
                val resp = raw.read("POST")
                assertEquals(200, resp.status)
                assertEquals("early-replayed", String(resp.body))
            } finally {
                raw.close()
            }
            val id1 = f.host.heads[0].first
            val id2 = f.host.heads[1].first
            assertArrayEquals("forwarding must stop after the early 401", first, f.host.fullBody(id1))
            assertArrayEquals("replay must carry the complete original body", body, f.host.fullBody(id2))
            assertEquals(2, f.host.heads.size)
            assertEquals(2, f.fake.sessionCalls.get())
            assertEquals(1, f.proxy.stats().replays)
            assertTrue(f.proxy.isRunning)
            assertTrue("http streams must never send tunnel.eof", f.fake.frames(Protocol.MSG_TUNNEL_EOF).isEmpty())
        }
    }

    @Test
    fun `early unknown-stream before the request body finishes drains captures and replays the complete body`() {
        Fixture().use { f ->
            val body = "early-unknown-stream-1234".toByteArray(StandardCharsets.US_ASCII)
            val first = body.copyOfRange(0, 8)
            val rest = body.copyOfRange(8, body.size)
            val firstId = AtomicReference("")
            val secondId = AtomicReference("")
            val firstChunkSeen = CountDownLatch(1)
            val sentAbort = AtomicBoolean(false)
            val answered = AtomicBoolean(false)
            f.host.onHead = { id, _ ->
                if (firstId.get().isEmpty()) firstId.set(id) else secondId.set(id)
            }
            f.host.onData = { id, _, _ ->
                if (id == firstId.get() && f.host.fullBody(id).size >= first.size && sentAbort.compareAndSet(false, true)) {
                    f.host.sendAbort(id, "unknown-stream")
                    firstChunkSeen.countDown()
                } else if (id == secondId.get() && f.host.fullBody(id).size >= body.size && answered.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 200, body = "early-unknown-replayed".toByteArray())
                }
            }
            val raw = RawBrowser(f.port)
            try {
                raw.send(
                    ("POST ${f.p("/early-unknown")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                        "Content-Length: ${body.size}\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                )
                raw.send(first)
                assertTrue("host must receive the first chunk", firstChunkSeen.await(5, TimeUnit.SECONDS))
                Thread.sleep(80)
                raw.send(rest)
                val resp = raw.read("POST")
                assertEquals(200, resp.status)
                assertEquals("early-unknown-replayed", String(resp.body))
            } finally {
                raw.close()
            }
            val id1 = f.host.heads[0].first
            val id2 = f.host.heads[1].first
            assertArrayEquals("forwarding must stop after unknown-stream", first, f.host.fullBody(id1))
            assertArrayEquals("replay must carry the complete original body", body, f.host.fullBody(id2))
            assertEquals(2, f.fake.sessionCalls.get())
            assertEquals(1, f.proxy.stats().replays)
            assertTrue(f.proxy.isRunning)
        }
    }

    @Test
    fun `early 401 with an over limit request body returns 502 without replay`() {
        Fixture(replayBufferLimit = 16).use { f ->
            val body = ByteArray(32) { 'a'.code.toByte() }
            val first = body.copyOfRange(0, 8)
            val firstId = AtomicReference("")
            val seen = CountDownLatch(1)
            f.host.onHead = { id, _ -> firstId.set(id) }
            val sent401 = AtomicBoolean(false)
            f.host.onData = { id, _, _ ->
                if (id == firstId.get() && f.host.fullBody(id).size >= first.size && sent401.compareAndSet(false, true)) {
                    f.host.respondHttp(id, 401, body = "unauth".toByteArray())
                    seen.countDown()
                }
            }
            val raw = RawBrowser(f.port)
            try {
                raw.send(
                    ("POST ${f.p("/early-401-big")} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\n" +
                        "Content-Length: ${body.size}\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
                )
                raw.send(first)
                assertTrue("host must receive first bytes", seen.await(5, TimeUnit.SECONDS))
                Thread.sleep(50)
                raw.send(body.copyOfRange(first.size, body.size))
                val resp = raw.read("POST")
                assertEquals(502, resp.status)
            } finally {
                raw.close()
            }
            assertEquals("no replay stream", 1, f.host.heads.size)
            assertEquals("no session reopen attempted on overflow", 1, f.fake.sessionCalls.get())
            assertEquals(0, f.proxy.stats().replays)
        }
    }

    // ---- 不可变静态资源缓存（契约 §5.15.6，2026-12-28） ----

    private class CacheFixture(
        maxStreams: Int = 12,
        chunkBytes: Int = 262_144,
        windowBytes: Int = 1_048_576,
        maxInFlightBytes: Int = 4_194_304,
        maxHeadBytes: Int = 65_536,
        httpIdleMs: Long = 120_000,
        stallMs: Long = 10_000,
        val cache: WebAssetCache = WebAssetCache(),
        val hostIdentity: String = "CHANNELANDROIDTEST",
        assetCache: WebAssetCache? = cache
    ) : Closeable {
        val fake = FakeTransport()
        val tunnel: WebTunnel
        val host: FakeHost
        val proxy: LoopbackProxy
        val port: Int
        val prefix: String

        init {
            fake.sessionResponder = { n ->
                sessionValue(
                    origin = "http://127.0.0.1:3080",
                    auth = "bearer-$n",
                    dshVersion = "0.3.0-rc.4",
                    chunkBytes = chunkBytes,
                    windowBytes = windowBytes,
                    maxInFlightBytes = maxInFlightBytes,
                    maxStreams = maxStreams,
                    maxHeadBytes = maxHeadBytes,
                    httpIdleMs = httpIdleMs
                )
            }
            tunnel = WebTunnel(fake, stallMs)
            runBlocking { tunnel.openSession() }
            host = FakeHost(fake)
            proxy = LoopbackProxy(tunnel, assetCache = assetCache, hostIdentity = hostIdentity)
            proxy.start()
            port = proxy.port
            prefix = proxy.prefix
        }

        fun p(suffix: String): String = "/$prefix$suffix"

        fun requestHead(
            method: String,
            pathAndQuery: String,
            headers: List<String> = emptyList(),
            hostHeader: String = "127.0.0.1:$port"
        ): String {
            val sb = StringBuilder()
            sb.append(method).append(' ').append(pathAndQuery).append(" HTTP/1.1\r\n")
            sb.append("Host: ").append(hostHeader).append("\r\n")
            for (h in headers) sb.append(h).append("\r\n")
            sb.append("\r\n")
            return sb.toString()
        }

        fun get(
            pathAndQuery: String,
            headers: List<String> = emptyList(),
            method: String = "GET"
        ): RawResponse {
            RawBrowser(port).use { b ->
                b.send(requestHead(method, pathAndQuery, headers))
                return b.read(method)
            }
        }

        fun cacheKey(target: String, acceptEncoding: String): String =
            WebAssetCache.deriveWebAssetCacheKey(hostIdentity, target, acceptEncoding)!!

        override fun close() {
            proxy.stop()
            tunnel.dispose()
        }
    }

    private val cacheableHeaders = listOf(
        "Content-Type: text/javascript",
        "Cache-Control: public, max-age=31536000, immutable"
    )

    @Test
    fun `cache hit replays without opening a tunnel stream and without counting bytesDown`() {
        CacheFixture().use { f ->
            val body = "console.log('cached');".toByteArray(StandardCharsets.UTF_8)
            f.host.onHead = { id, _ ->
                f.host.respondHttp(id, 200, headers = cacheableHeaders, body = body)
            }
            val first = f.get(f.p("/assets/app.js?v=1"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, first.status)
            assertArrayEquals(body, first.body)
            awaitUntil(label = "first request stored") {
                f.proxy.stats().cacheStores == 1L && f.proxy.stats().activeStreams == 0
            }
            val afterFirst = f.proxy.stats()
            assertEquals(1L, afterFirst.requests)
            assertEquals(0L, afterFirst.cacheHits)
            assertTrue(afterFirst.cacheBytes > 0L)
            assertTrue(afterFirst.bytesDown > 0L)
            assertEquals(1, f.host.heads.size)
            assertEquals(1, f.host.opens.size)
            val bytesDownAfterFirst = afterFirst.bytesDown

            val second = f.get(f.p("/assets/app.js?v=1"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, second.status)
            assertArrayEquals(body, second.body)
            assertEquals("hit must not open a new tunnel stream", 1, f.host.heads.size)
            assertEquals("hit must not open a new tunnel stream", 1, f.host.opens.size)
            val afterSecond = f.proxy.stats()
            assertEquals(2L, afterSecond.requests)
            assertEquals(1L, afterSecond.cacheHits)
            assertEquals(1L, afterSecond.cacheStores)
            assertEquals("cached bytes must not count as bytesDown", bytesDownAfterFirst, afterSecond.bytesDown)
            assertEquals(0, afterSecond.activeStreams)
        }
    }

    @Test
    fun `cache replay rewrites headers through the same response head path and preserves keep alive`() {
        CacheFixture().use { f ->
            val key = f.cacheKey("/assets/replay.js", "gzip")
            val rawHead = ("HTTP/1.1 200 OK\r\n" +
                "Content-Type: text/javascript\r\n" +
                "Cache-Control: public, max-age=31536000, immutable\r\n" +
                "Set-Cookie: sid=1; Path=/\r\n" +
                "Set-Cookie2: old=1\r\n" +
                "Location: $ORIGIN/next?x=1\r\n" +
                "\r\n").toByteArray(StandardCharsets.ISO_8859_1)
            assertTrue(f.cache.store(key, rawHead, "hello".toByteArray(), System.currentTimeMillis(), true, 31536000L))
            val r = f.get(f.p("/assets/replay.js"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, r.status)
            assertEquals("hello", String(r.body))
            assertTrue("Set-Cookie must be stripped on replay", r.headers("Set-Cookie").isEmpty())
            assertTrue("Set-Cookie2 must be stripped on replay", r.headers("Set-Cookie2").isEmpty())
            assertEquals(
                "http://127.0.0.1:${f.port}/${f.prefix}/next?x=1",
                r.header("Location")
            )
            assertEquals("close", r.header("Connection"))
            assertTrue(r.eof)
            assertEquals(0, f.host.heads.size)
            val st = f.proxy.stats()
            assertEquals(1L, st.cacheHits)
            assertEquals(0L, st.bytesDown)
            assertEquals(1L, st.requests)

            // keep-alive：缓存条目带 Content-Length 时同一浏览器连接可继续发下一个请求
            val keyKeep = f.cacheKey("/keep.js", "gzip")
            val headKeep = ("HTTP/1.1 200 OK\r\n" +
                "Content-Type: text/javascript\r\n" +
                "Cache-Control: public, max-age=3600\r\n" +
                "Content-Length: 2\r\n" +
                "\r\n").toByteArray(StandardCharsets.ISO_8859_1)
            assertTrue(f.cache.store(keyKeep, headKeep, "ok".toByteArray(), System.currentTimeMillis(), false, 3600L))
            f.host.onHead = { id, _ ->
                f.host.respondHttp(id, 200, headers = listOf("Content-Type: text/plain"), body = "live".toByteArray())
            }
            RawBrowser(f.port).use { b ->
                b.send(f.requestHead("GET", f.p("/keep.js"), listOf("Accept-Encoding: gzip")))
                val r1 = b.read("GET")
                assertEquals(200, r1.status)
                assertEquals("ok", String(r1.body))
                assertNull("cached Content-Length response must not force close", r1.header("Connection"))
                b.send(f.requestHead("GET", f.p("/live.txt")))
                val r2 = b.read("GET")
                assertEquals(200, r2.status)
                assertEquals("live", String(r2.body))
            }
            assertEquals("only the live request opened a stream", 1, f.host.heads.size)
            assertEquals(2L, f.proxy.stats().cacheHits)
        }
    }

    @Test
    fun `replay headers and body are byte equivalent to the normal path`() {
        CacheFixture().use { f ->
            val body = "window.x = 1;".toByteArray(StandardCharsets.UTF_8)
            f.host.onHead = { id, _ ->
                f.host.respondHttp(
                    id, 200,
                    headers = listOf(
                        "Content-Type: application/javascript",
                        "Cache-Control: public, max-age=31536000, immutable",
                        "Location: $ORIGIN/next?x=1",
                        "X-Custom: A"
                    ),
                    body = body
                )
            }
            val first = f.get(f.p("/assets/equiv.js?v=1"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, first.status)
            assertArrayEquals(body, first.body)
            awaitUntil(label = "store before replay") { f.proxy.stats().cacheStores == 1L }
            val second = f.get(f.p("/assets/equiv.js?v=1"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, second.status)
            assertEquals(first.statusLine, second.statusLine)
            assertEquals(first.headerLines, second.headerLines)
            assertArrayEquals(first.body, second.body)
            assertEquals(1, f.host.heads.size)
            assertEquals(1L, f.proxy.stats().cacheHits)
        }
    }

    @Test
    fun `chunked cacheable response is stored and replayed without reframing`() {
        CacheFixture().use { f ->
            val rawChunked = "5\r\nhello\r\n0\r\n\r\n".toByteArray(StandardCharsets.ISO_8859_1)
            val headText = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: application/javascript\r\n" +
                "Cache-Control: public, max-age=31536000\r\n" +
                "Transfer-Encoding: chunked\r\n\r\n"
            f.host.onHead = { id, _ ->
                f.host.sendRaw(id, headText.toByteArray(StandardCharsets.ISO_8859_1) + rawChunked, eof = true)
            }
            val first = f.get(f.p("/assets/chunk.js"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, first.status)
            assertEquals("hello", String(first.body))
            awaitUntil(label = "chunked stored") { f.proxy.stats().cacheStores == 1L }
            val entry = f.cache.lookup(f.cacheKey("/assets/chunk.js", "gzip"), System.currentTimeMillis())
            assertNotNull(entry)
            assertArrayEquals("raw chunked bytes must be stored verbatim", rawChunked, entry!!.body)
            val second = f.get(f.p("/assets/chunk.js"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, second.status)
            assertEquals("hello", String(second.body))
            assertEquals(1, f.host.heads.size)
        }
    }

    @Test
    fun `cache stores raw upstream head before connection adjustment and replays fallback close`() {
        CacheFixture().use { f ->
            f.host.onHead = { id, _ ->
                f.host.respondHttp(
                    id, 200,
                    headers = cacheableHeaders,
                    body = "hello".toByteArray(),
                    autoLength = false,
                    eof = true
                )
            }
            val first = f.get(f.p("/assets/raw.js"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, first.status)
            assertEquals("hello", String(first.body))
            assertEquals("close", first.header("Connection"))
            assertTrue(first.eof)
            awaitUntil(label = "raw head stored") { f.proxy.stats().cacheStores == 1L }
            val entry = f.cache.lookup(f.cacheKey("/assets/raw.js", "gzip"), System.currentTimeMillis())
            assertNotNull(entry)
            val cachedHead = String(entry!!.head, StandardCharsets.ISO_8859_1)
            assertTrue("cached head must be raw upstream head", cachedHead.contains("Cache-Control: public"))
            assertFalse("cached head must not include Connection adjustment", cachedHead.contains("Connection: close"))
            assertEquals("hello", String(entry.body))

            val second = f.get(f.p("/assets/raw.js"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, second.status)
            assertEquals("hello", String(second.body))
            assertEquals("close", second.header("Connection"))
            assertTrue(second.eof)
            assertEquals(1, f.host.heads.size)
            assertEquals(2L, f.proxy.stats().cacheHits)
            assertEquals(1L, f.proxy.stats().cacheStores)
        }
    }

    @Test
    fun `cache key includes accept encoding and query string`() {
        CacheFixture().use { f ->
            f.host.onHead = { id, head ->
                val target = head.substringAfter(' ').substringBefore(' ')
                f.host.respondHttp(id, 200, headers = cacheableHeaders, body = target.toByteArray())
            }
            assertEquals(200, f.get(f.p("/a.js?v=1"), listOf("Accept-Encoding: gzip")).status)
            assertEquals(200, f.get(f.p("/a.js?v=1"), listOf("Accept-Encoding: br")).status)
            assertEquals(200, f.get(f.p("/a.js?v=2"), listOf("Accept-Encoding: gzip")).status)
            assertEquals(200, f.get(f.p("/a.js?v=1"), listOf("Accept-Encoding: gzip")).status)
            assertEquals(200, f.get(f.p("/a.js?v=1"), listOf("Accept-Encoding: br")).status)
            assertEquals(200, f.get(f.p("/a.js?v=1")).status)
            awaitUntil(label = "four stores") { f.proxy.stats().cacheStores == 4L }
            val st = f.proxy.stats()
            assertEquals(4, f.host.heads.size)
            assertEquals(4L, st.cacheStores)
            assertEquals(2L, st.cacheHits)
            assertEquals(6L, st.requests)
        }
    }

    @Test
    fun `cache hit does not occupy maxStreams slot`() {
        CacheFixture(maxStreams = 1).use { f ->
            val head = ("HTTP/1.1 200 OK\r\n" +
                "Content-Type: text/javascript\r\n" +
                "Cache-Control: public, max-age=31536000, immutable\r\n" +
                "Content-Length: 4\r\n\r\n").toByteArray(StandardCharsets.ISO_8859_1)
            assertTrue(
                f.cache.store(
                    f.cacheKey("/cached.js", "gzip"), head, "cach".toByteArray(),
                    System.currentTimeMillis(), true, 31536000L
                )
            )
            val slowDone = AtomicReference<RawResponse>()
            val slowThread = thread {
                slowDone.set(f.get(f.p("/slow.js")))
            }
            awaitUntil(label = "slow stream holds the only slot") {
                f.host.heads.size == 1 && f.proxy.stats().activeStreams == 1
            }
            val hit = RawBrowser(f.port, timeoutMs = 2_000).use { b ->
                b.send(f.requestHead("GET", f.p("/cached.js"), listOf("Accept-Encoding: gzip")))
                b.read("GET")
            }
            assertEquals(200, hit.status)
            assertEquals("cach", String(hit.body))
            assertEquals(1, f.proxy.stats().activeStreams)
            assertEquals(0, f.proxy.stats().queued)
            assertEquals(1, f.host.heads.size)
            f.host.respondHttp(f.host.heads[0].first, 200, body = "slow".toByteArray())
            slowThread.join(5_000)
            assertFalse(slowThread.isAlive)
            assertEquals(200, slowDone.get().status)
            assertEquals(1L, f.proxy.stats().cacheHits)
        }
    }

    @Test
    fun `cache disabled when hostIdentity is empty or assetCache is null`() {
        CacheFixture(hostIdentity = "").use { f ->
            f.host.onHead = { id, _ ->
                f.host.respondHttp(id, 200, headers = cacheableHeaders, body = "ok".toByteArray())
            }
            assertEquals(200, f.get(f.p("/a.js"), listOf("Accept-Encoding: gzip")).status)
            assertEquals(200, f.get(f.p("/a.js"), listOf("Accept-Encoding: gzip")).status)
            assertEquals(2, f.host.heads.size)
            val st = f.proxy.stats()
            assertEquals(0L, st.cacheHits)
            assertEquals(0L, st.cacheStores)
            assertEquals(0L, st.cacheBytes)
            assertEquals(0L, f.cache.stats().stores)
        }
        CacheFixture(assetCache = null).use { f ->
            f.host.onHead = { id, _ ->
                f.host.respondHttp(id, 200, headers = cacheableHeaders, body = "ok".toByteArray())
            }
            assertEquals(200, f.get(f.p("/a.js"), listOf("Accept-Encoding: gzip")).status)
            assertEquals(200, f.get(f.p("/a.js"), listOf("Accept-Encoding: gzip")).status)
            assertEquals(2, f.host.heads.size)
            val st = f.proxy.stats()
            assertEquals(0L, st.cacheHits)
            assertEquals(0L, st.cacheStores)
            assertEquals(0L, st.cacheBytes)
        }
    }

    @Test
    fun `uncacheable requests are not looked up or stored`() {
        CacheFixture().use { f ->
            f.host.onHead = { id, _ ->
                f.host.respondHttp(id, 200, headers = cacheableHeaders, body = "ok".toByteArray())
            }
            assertEquals(200, f.get(f.p("/api/post"), listOf("Content-Length: 0"), method = "POST").status)
            assertEquals(200, f.get(f.p("/r.js"), listOf("Range: bytes=0-1")).status)
            assertEquals(200, f.get(f.p("/nc.js"), listOf("Cache-Control: no-cache")).status)
            assertEquals(200, f.get(f.p("/ns.js"), listOf("Cache-Control: no-store")).status)
            assertEquals(200, f.get(f.p("/pr.js"), listOf("Pragma: no-cache")).status)
            val bodyResp = RawBrowser(f.port).use { b ->
                b.send(f.requestHead("GET", f.p("/body.js"), listOf("Content-Length: 1")) + "x")
                b.read("GET")
            }
            assertEquals(200, bodyResp.status)
            awaitUntil(label = "all six requests answered") {
                f.proxy.stats().requests == 6L && f.proxy.stats().activeStreams == 0
            }
            assertEquals(6, f.host.heads.size)
            val st = f.proxy.stats()
            assertEquals(0L, st.cacheHits)
            assertEquals(0L, st.cacheStores)
            assertEquals(0L, st.cacheBytes)
            assertEquals(0L, f.cache.stats().stores)
        }
    }

    @Test
    fun `uncacheable responses are not stored`() {
        CacheFixture().use { f ->
            f.host.onHead = { id, head ->
                val target = head.substringAfter(' ').substringBefore(' ')
                val jsHeaders = listOf(
                    "Content-Type: text/javascript",
                    "Cache-Control: public, max-age=31536000, immutable"
                )
                when (target) {
                    "/status404.js" -> f.host.respondHttp(id, 404, headers = jsHeaders, body = "no".toByteArray())
                    "/cookie.js" -> f.host.respondHttp(
                        id, 200, headers = jsHeaders + "Set-Cookie: sid=1", body = "ok".toByteArray()
                    )
                    "/cookie2.js" -> f.host.respondHttp(
                        id, 200, headers = jsHeaders + "Set-Cookie2: old=1", body = "ok".toByteArray()
                    )
                    "/nostore.js" -> f.host.respondHttp(
                        id, 200,
                        headers = listOf("Content-Type: text/javascript", "Cache-Control: public, max-age=31536000, no-store"),
                        body = "ok".toByteArray()
                    )
                    "/private.js" -> f.host.respondHttp(
                        id, 200,
                        headers = listOf("Content-Type: text/javascript", "Cache-Control: private, max-age=3600"),
                        body = "ok".toByteArray()
                    )
                    "/nocache.js" -> f.host.respondHttp(
                        id, 200,
                        headers = listOf("Content-Type: text/javascript", "Cache-Control: no-cache, immutable"),
                        body = "ok".toByteArray()
                    )
                    "/short.js" -> f.host.respondHttp(
                        id, 200,
                        headers = listOf("Content-Type: text/javascript", "Cache-Control: public, max-age=3599"),
                        body = "ok".toByteArray()
                    )
                    "/html.js" -> f.host.respondHttp(
                        id, 200,
                        headers = listOf("Content-Type: text/html", "Cache-Control: public, max-age=31536000"),
                        body = "<html></html>".toByteArray()
                    )
                    "/abort.js" -> {
                        val raw = ("HTTP/1.1 200 OK\r\n" +
                            "Content-Type: text/javascript\r\n" +
                            "Cache-Control: public, max-age=31536000, immutable\r\n" +
                            "Content-Length: 10\r\n\r\nabc").toByteArray(StandardCharsets.ISO_8859_1)
                        f.host.sendData(id, raw)
                        f.host.sendAbort(id, "upstream-reset")
                    }
                    else -> f.host.respondHttp(id, 200, headers = jsHeaders, body = "ok".toByteArray())
                }
            }
            assertEquals(404, f.get(f.p("/status404.js")).status)
            assertEquals(200, f.get(f.p("/cookie.js")).status)
            assertEquals(200, f.get(f.p("/cookie2.js")).status)
            assertEquals(200, f.get(f.p("/nostore.js")).status)
            assertEquals(200, f.get(f.p("/private.js")).status)
            assertEquals(200, f.get(f.p("/nocache.js")).status)
            assertEquals(200, f.get(f.p("/short.js")).status)
            assertEquals(200, f.get(f.p("/html.js")).status)
            val aborted = RawBrowser(f.port).use { b ->
                b.send(f.requestHead("GET", f.p("/abort.js")))
                b.read("GET")
            }
            assertEquals(200, aborted.status)
            awaitUntil(label = "all nine requests finished") {
                f.proxy.stats().requests == 9L && f.proxy.stats().activeStreams == 0
            }
            assertEquals(9, f.host.heads.size)
            val st = f.proxy.stats()
            assertEquals(0L, st.cacheHits)
            assertEquals(0L, st.cacheStores)
            assertEquals(0L, st.cacheBytes)
            assertEquals(0L, f.cache.stats().stores)
        }
    }

    @Test
    fun `oversized response body abandons capture without affecting the browser`() {
        CacheFixture(cache = WebAssetCache(perEntryCapBytes = 256L)).use { f ->
            val bigBody = ByteArray(300) { 'a'.code.toByte() }
            f.host.onHead = { id, head ->
                val target = head.substringAfter(' ').substringBefore(' ')
                val body = if (target == "/big.js") bigBody else "ok".toByteArray()
                f.host.respondHttp(id, 200, headers = cacheableHeaders, body = body)
            }
            val big = f.get(f.p("/big.js"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, big.status)
            assertArrayEquals(bigBody, big.body)
            awaitUntil(label = "big request finished") { f.proxy.stats().activeStreams == 0 }
            assertEquals(0L, f.proxy.stats().cacheStores)
            assertEquals(0L, f.proxy.stats().cacheBytes)
            val small = f.get(f.p("/small.js"), listOf("Accept-Encoding: gzip"))
            assertEquals(200, small.status)
            assertEquals("ok", String(small.body))
            awaitUntil(label = "small stored") { f.proxy.stats().cacheStores == 1L }
            assertTrue(f.proxy.stats().cacheBytes > 0L)
        }
    }
}
