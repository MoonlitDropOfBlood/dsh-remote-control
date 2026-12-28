/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— Web 隧道客户端（WebTunnel.kt）纯 JVM 单测（契约 §4 / §5.15）。
 *
 * 用 [FakeTransport] 充当链路层，逐项验证：volatile 门控、web.session 协商与六种
 * web-unavailable、流 id / seq / canonical base64、每流窗口与全局轮转、credit 归还阈值、
 * seq-gap / 停滞中止、宿主 abort 原样暴露、未知 id 忽略、web.close / 链路重置的销毁语义。
 */
package dsh.rc.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

class WebTunnelTest {

    private fun awaitUntil(timeoutMs: Long = 3_000, label: String = "condition", cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(10)
        }
        assertTrue("timeout waiting for $label", cond())
    }

    // ---- web.session 协商（§5.15.1） ----

    @Test
    fun `openSession sends volatile web session and parses limits strictly from reply`() = runBlocking {
        val fake = FakeTransport()
        fake.sessionResponder = {
            sessionValue(
                origin = "http://127.0.0.1:4321",
                auth = "bearer-xyz",
                dshVersion = "9.9.9-test",
                chunkBytes = 5,
                windowBytes = 17,
                maxInFlightBytes = 23,
                maxStreams = 3,
                maxHeadBytes = 999,
                connectTimeoutMs = 111,
                headTimeoutMs = 222,
                httpIdleMs = 333
            )
        }
        val tunnel = WebTunnel(fake, stallMs = 5_000)
        val s = tunnel.openSession()
        assertEquals("http://127.0.0.1:4321", s.origin)
        assertEquals("bearer-xyz", s.auth)
        assertEquals("9.9.9-test", s.dshVersion)
        assertEquals(5, s.limits.chunkBytes)
        assertEquals(17, s.limits.windowBytes)
        assertEquals(23, s.limits.maxInFlightBytes)
        assertEquals(3, s.limits.maxStreams)
        assertEquals(999, s.limits.maxHeadBytes)
        assertEquals(111L, s.limits.connectTimeoutMs)
        assertEquals(222L, s.limits.headTimeoutMs)
        assertEquals(333L, s.limits.httpIdleMs)
        // 请求只发一条 web.session，且带 volatile（因 caps 含 volatile）。
        assertEquals(1, fake.requests.size)
        assertEquals(Protocol.MSG_WEB_SESSION, fake.requests[0].type)
        assertTrue(fake.requests[0].volatile)
        assertEquals(s, tunnel.session.value)
        assertNull(tunnel.unavailable.value)
        tunnel.dispose()
    }

    @Test
    fun `openSession without volatile cap returns relay-no-volatile and sends nothing`() = runBlocking {
        val fake = FakeTransport()
        fake.relayCaps.value = emptySet()
        fake.sessionResponder = { sessionValue() }
        val tunnel = WebTunnel(fake, stallMs = 5_000)
        val e = try {
            tunnel.openSession()
            null
        } catch (ex: WebTunnelUnavailableException) {
            ex
        }
        assertNotNull("expected WebTunnelUnavailableException", e)
        assertEquals("relay-no-volatile", e!!.reason)
        assertTrue("must not send web.session when relay lacks volatile cap", fake.requests.isEmpty())
        assertTrue("must not send any tunnel frame", fake.sent.isEmpty())
        assertEquals("relay-no-volatile", tunnel.unavailable.value)
        assertNull(tunnel.session.value)
        tunnel.dispose()
    }

    @Test
    fun `openSession exposes every host web-unavailable reason`() = runBlocking {
        val reasons = listOf(
            "no-webserver", "no-connection", "disabled", "no-auth-provider", "not-ready"
        )
        for (reason in reasons) {
            val fake = FakeTransport()
            fake.sessionResponder = {
                throw LinkException("web-unavailable: $reason", "web-unavailable", reason)
            }
            val tunnel = WebTunnel(fake, stallMs = 5_000)
            val e = try {
                tunnel.openSession()
                null
            } catch (ex: WebTunnelUnavailableException) {
                ex
            }
            assertNotNull("expected unavailable for $reason", e)
            assertEquals(reason, e!!.reason)
            assertEquals(reason, tunnel.unavailable.value)
            assertEquals(1, fake.requests.size)
            assertTrue(fake.requests[0].volatile)
            tunnel.dispose()
        }
    }

    @Test
    fun `openSession rejects malformed limits instead of using constants`() = runBlocking {
        val fake = FakeTransport()
        fake.sessionResponder = {
            buildJsonObject {
                put("origin", "http://127.0.0.1:3080")
                put("auth", "b")
                // 少了 7 个 limits 字段
                put("limits", buildJsonObject { put("chunkBytes", 262144) })
            }
        }
        val tunnel = WebTunnel(fake, stallMs = 5_000)
        var threw = false
        try {
            tunnel.openSession()
        } catch (e: TunnelException) {
            threw = true
        }
        assertTrue("malformed limits must throw", threw)
        assertNull(tunnel.session.value)
        tunnel.dispose()
    }

    // ---- volatile 门控（§4 / §5.15.6） ----

    @Test
    fun `all tunnel frames are volatile only while relay caps contain volatile`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake, limitsJson = sessionValue(chunkBytes = 4, windowBytes = 100, maxInFlightBytes = 100))
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        s.send("abc".toByteArray())
        assertTrue(fake.sent.isNotEmpty())
        assertTrue(fake.sent.all { it.volatile })
        tunnel.closeSession()
        assertTrue(fake.sent.all { it.volatile })
        tunnel.dispose()
    }

    @Test
    fun `tunnel frames fall back to non-volatile when relay caps are empty`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        fake.relayCaps.value = emptySet()
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        assertTrue(fake.sent.isNotEmpty())
        assertTrue("without volatile cap no frame may carry volatile", fake.sent.none { it.volatile })
        tunnel.dispose()
    }

    // ---- 流 / 分块 / seq（§5.15.2） ----

    @Test
    fun `stream ids are valid unique and tunnel data is canonical base64 with continuous seq`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 100, maxInFlightBytes = 100, maxStreams = 4)
        )
        val host = FakeHost(fake)
        val a = tunnel.openStream("http")
        val b = tunnel.openStream("ws")
        assertTrue(STREAM_ID_REGEX.matches(a.id))
        assertTrue(STREAM_ID_REGEX.matches(b.id))
        assertTrue(a.id != b.id)
        assertEquals(listOf(a.id to "http", b.id to "ws"), host.opens.toList())

        a.sendHead("GET /a HTTP/1.1\r\nHost: x\r\n\r\n")
        a.send(byteArrayOf(1, 2, 3, 4, 5, 6, 7, 8, 9, 10))
        val frames = fake.frames(Protocol.MSG_TUNNEL_DATA).filter { it.payload.str("id") == a.id }
        assertEquals(3, frames.size)
        assertEquals(listOf(1L, 2L, 3L), frames.map { it.payload["seq"]!!.let { s -> (s as JsonPrimitive).content.toLong() } })
        assertEquals(listOf(4, 4, 2), frames.map { Base64.getDecoder().decode(it.payload.str("data")).size })
        // canonical 标准 base64：重新编码逐字相等（带填充、无换行）。
        for (f in frames) {
            val data = f.payload.str("data")
            assertEquals(Base64.getEncoder().encodeToString(Base64.getDecoder().decode(data)), data)
            assertTrue(f.volatile)
        }
        // 拼回来与原始字节一致
        val all = frames.flatMap { Base64.getDecoder().decode(it.payload.str("data")).toList() }.toByteArray()
        assertArrayEquals(byteArrayOf(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), all)
        // head 帧只有一条且是 volatile
        val headFrame = fake.frames(Protocol.MSG_TUNNEL_HEAD).single()
        assertEquals("GET /a HTTP/1.1\r\nHost: x\r\n\r\n", headFrame.payload.str("head"))
        assertTrue(headFrame.volatile)
        tunnel.dispose()
    }

    @Test
    fun `per stream window blocks sending until credit arrives`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 64, maxStreams = 4)
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("POST /x HTTP/1.1\r\nHost: x\r\n\r\n")
        var sendDone = false
        val t = thread {
            s.send(ByteArray(12) { it.toByte() })
            sendDone = true
        }
        awaitUntil(label = "first 8 bytes sent") { host.datas.size == 2 }
        Thread.sleep(120)
        assertEquals("window=8 must cap outstanding at 8 bytes (2 chunks)", 2, host.datas.size)
        assertFalse("send must still be blocked", sendDone)
        // 归还 4 字节 → 再发最后 4 字节
        host.sendCredit(s.id, 4)
        awaitUntil(label = "remaining 4 bytes sent") { host.datas.size == 3 }
        t.join(3000)
        assertTrue(sendDone)
        assertEquals(listOf(1L, 2L, 3L), host.datas.map { it.second })
        assertEquals(listOf(4, 4, 4), host.datas.map { it.third.size })
        tunnel.dispose()
    }

    @Test
    fun `global in-flight cap schedules streams round robin`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 4)
        )
        val host = FakeHost(fake)
        val a = tunnel.openStream("http")
        a.sendHead("POST /a HTTP/1.1\r\nHost: x\r\n\r\n")
        var doneA = false
        val ta = thread {
            a.send(ByteArray(16) { 1 })
            doneA = true
        }
        awaitUntil(label = "A fills global budget") { host.datas.count { it.first == a.id } == 2 }
        // B 在全局额度用尽时入队（阻塞）
        val b = tunnel.openStream("http")
        b.sendHead("POST /b HTTP/1.1\r\nHost: x\r\n\r\n")
        var doneB = false
        val tb = thread {
            b.send(ByteArray(4) { 2 })
            doneB = true
        }
        Thread.sleep(120)
        assertEquals("global maxInFlightBytes=8: no third chunk yet", 2, host.datas.size)
        assertFalse(doneB)
        // 每次归还 4 字节：轮转顺序 A(seq3) → B(seq1) → A(seq4)
        host.sendCredit(a.id, 4)
        awaitUntil(label = "A seq3") { host.datas.size == 3 }
        host.sendCredit(a.id, 4)
        awaitUntil(label = "B seq1") { host.datas.any { it.first == b.id } }
        tb.join(3000)
        assertTrue(doneB)
        host.sendCredit(a.id, 4)
        awaitUntil(label = "A seq4") { host.datas.size == 5 }
        ta.join(3000)
        assertTrue(doneA)
        assertEquals(
            listOf(a.id to 3L, b.id to 1L, a.id to 4L),
            host.datas.drop(2).map { it.first to it.second }
        )
        tunnel.dispose()
    }

    @Test
    fun `stream finishing or stalling releases global budget for blocked streams`() = runBlocking {
        // window=4 chunk=4 全局 maxInFlightBytes=4：A 占满全局额度后 B 发不出去；
        // A 停滞被 client-stall 中止后，其释放的全局额度必须立刻让 B 继续发送。
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            stallMs = 250,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 4, maxInFlightBytes = 4, maxStreams = 4)
        )
        val host = FakeHost(fake)
        val a = tunnel.openStream("http")
        a.sendHead("POST /a HTTP/1.1\r\nHost: x\r\n\r\n")
        a.send(byteArrayOf(1, 2, 3, 4)) // 占满全局 4 / 窗口 4，无 credit
        val b = tunnel.openStream("http")
        b.sendHead("POST /b HTTP/1.1\r\nHost: x\r\n\r\n")
        var bDone = false
        val tb = thread {
            b.send(byteArrayOf(9, 9, 9, 9))
            bDone = true
        }
        Thread.sleep(80)
        assertFalse("B blocked while A holds the whole global budget", bDone)
        // A 停滞（250ms 无入站）→ abort client-stall → 释放全局额度 → pump 让 B 发出
        awaitUntil(timeoutMs = 2500, label = "A client-stall + B sends") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any { it.payload.str("id") == a.id && it.payload.str("reason") == "client-stall" } &&
                host.datas.any { it.first == b.id }
        }
        tb.join(3000)
        assertTrue("B must resume after A is aborted", bDone)
        assertFalse(a.isActive)
        assertTrue(b.isActive)
        val (id, seq, bytes) = host.datas.first { it.first == b.id }
        assertEquals(b.id, id)
        assertEquals(1L, seq)
        assertArrayEquals(byteArrayOf(9, 9, 9, 9), bytes)
        tunnel.dispose()
    }

    @Test
    fun `host eof releases global budget and wakes a blocked stream`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 4, maxInFlightBytes = 4, maxStreams = 4)
        )
        val host = FakeHost(fake)
        val a = tunnel.openStream("http")
        a.sendHead("POST /a HTTP/1.1\r\nHost: x\r\n\r\n")
        a.send(byteArrayOf(1, 2, 3, 4))
        val b = tunnel.openStream("http")
        b.sendHead("POST /b HTTP/1.1\r\nHost: x\r\n\r\n")
        var bDone = false
        val tb = thread {
            b.send(byteArrayOf(7, 7, 7, 7))
            bDone = true
        }
        Thread.sleep(80)
        assertFalse(bDone)
        // A 收到宿主 eof → 结束并释放它在途额度 → B 立刻可以发送
        host.sendEof(a.id)
        tb.join(3000)
        assertTrue(bDone)
        assertTrue(host.datas.any { it.first == b.id && it.second == 1L })
        tunnel.dispose()
    }

    // ---- 接收侧 credit 阈值（§5.15.4） ----

    @Test
    fun `receiver issues credit only after half window has been delivered to socket`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 64, maxStreams = 4)
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")

        host.sendData(s.id, byteArrayOf(1, 2, 3)) // seq 1
        val ev1 = s.pollEvent(2000)
        assertTrue(ev1 is TunnelEvent.Data)
        assertEquals(3, (ev1 as TunnelEvent.Data).bytes.size)
        s.markDelivered(3)
        assertTrue("3 < half of window(4): no credit yet", fake.frames(Protocol.MSG_TUNNEL_CREDIT).isEmpty())

        host.sendData(s.id, byteArrayOf(4, 5)) // seq 2
        val ev2 = s.pollEvent(2000)
        assertTrue(ev2 is TunnelEvent.Data)
        assertEquals(2, (ev2 as TunnelEvent.Data).bytes.size)
        s.markDelivered(2)
        val credits = fake.frames(Protocol.MSG_TUNNEL_CREDIT)
        assertEquals(1, credits.size)
        assertEquals(5L, credits[0].payload["bytes"]!!.let { (it as JsonPrimitive).content.toLong() })
        assertEquals(s.id, credits[0].payload.str("id"))
        assertTrue(credits[0].volatile)
        tunnel.dispose()
    }

    // ---- 完整性（§5.15.4 / §5.15.6） ----

    @Test
    fun `seq gap triggers abort seq-gap and destroys the stream`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")

        // seq=1 合法
        fake.emit(
            Protocol.MSG_TUNNEL_DATA,
            buildJsonObject {
                put("id", s.id); put("seq", 1); put("data", Base64.getEncoder().encodeToString("abc".toByteArray()))
            }
        )
        // 跳过 seq=2 直接来 seq=3
        fake.emit(
            Protocol.MSG_TUNNEL_DATA,
            buildJsonObject {
                put("id", s.id); put("seq", 3); put("data", Base64.getEncoder().encodeToString("def".toByteArray()))
            }
        )
        val aborts = fake.frames(Protocol.MSG_TUNNEL_ABORT)
        assertEquals(1, aborts.size)
        assertEquals(s.id, aborts[0].payload.str("id"))
        assertEquals("seq-gap", aborts[0].payload.str("reason"))
        assertTrue(aborts[0].volatile)
        assertEquals(0, tunnel.activeStreamCount)
        assertFalse(s.isActive)

        // 已入队的 seq=1 数据仍可取；终止事件是 Abort("seq-gap")（seq=3 的数据被丢弃）
        val e1 = s.pollEvent(1000)
        assertTrue(e1 is TunnelEvent.Data)
        val e2 = s.pollEvent(1000)
        assertTrue("expected Abort(seq-gap) but got $e2", e2 is TunnelEvent.Abort)
        assertEquals("seq-gap", (e2 as TunnelEvent.Abort).reason)
        assertNull(s.pollEvent())

        // 已结束 id 的后续宿主消息被忽略（不再回 abort）
        host.sendData(s.id, "zzz".toByteArray())
        assertEquals(1, fake.frames(Protocol.MSG_TUNNEL_ABORT).size)
        tunnel.dispose()
    }

    @Test
    fun `duplicate and non-integer seq also trigger seq-gap`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        host.sendData(s.id, byteArrayOf(1)) // seq 1
        // 重复 seq 1
        fake.emit(
            Protocol.MSG_TUNNEL_DATA,
            buildJsonObject { put("id", s.id); put("seq", 1); put("data", "AQ==") }
        )
        assertEquals(1, fake.frames(Protocol.MSG_TUNNEL_ABORT).size)
        assertEquals("seq-gap", fake.frames(Protocol.MSG_TUNNEL_ABORT)[0].payload.str("reason"))
        assertFalse(s.isActive)

        // 非整数 seq（字符串 "2" / 小数 2.5）同样 seq-gap
        for (badSeq in listOf<kotlinx.serialization.json.JsonElement>(JsonPrimitive("2"), JsonPrimitive(2.5))) {
            val f2 = FakeTransport()
            val t2 = openFakeTunnel(f2)
            val h2 = FakeHost(f2)
            val s2 = t2.openStream("http")
            s2.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
            h2.sendData(s2.id, byteArrayOf(1))
            f2.emit(
                Protocol.MSG_TUNNEL_DATA,
                buildJsonObject { put("id", s2.id); put("seq", badSeq); put("data", "AQ==") }
            )
            val ab = f2.frames(Protocol.MSG_TUNNEL_ABORT)
            assertEquals("non-integer seq must abort seq-gap ($badSeq)", 1, ab.size)
            assertEquals("seq-gap", ab[0].payload.str("reason"))
            assertFalse(s2.isActive)
            t2.dispose()
        }
        tunnel.dispose()
    }

    @Test
    fun `host abort reason is surfaced verbatim and gets no reply`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        val before = fake.sent.size
        host.sendAbort(s.id, "head-too-large")
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Abort)
        assertEquals("head-too-large", (ev as TunnelEvent.Abort).reason)
        assertFalse(s.isActive)
        assertEquals(0, tunnel.activeStreamCount)
        assertEquals("client must not reply to host abort", before, fake.sent.size)
        tunnel.dispose()
    }

    @Test
    fun `messages for unknown or finished stream ids are ignored`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        val before = fake.sent.size
        fake.emit(
            Protocol.MSG_TUNNEL_DATA,
            buildJsonObject { put("id", "nope-nope"); put("seq", 1); put("data", "AQ==") }
        )
        fake.emit(
            Protocol.MSG_TUNNEL_ABORT,
            buildJsonObject { put("id", "nope-nope"); put("reason", "unknown-stream") }
        )
        fake.emit(
            Protocol.MSG_TUNNEL_CREDIT,
            buildJsonObject { put("id", "nope-nope"); put("bytes", 10) }
        )
        assertEquals("unknown id must not produce any frame", before, fake.sent.size)
        assertEquals(1, tunnel.activeStreamCount)
        assertTrue(s.isActive)
        tunnel.dispose()
    }

    @Test
    fun `stall detection aborts full window stream with client-stall`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            stallMs = 250,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 4, maxInFlightBytes = 4, maxStreams = 2)
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("POST /x HTTP/1.1\r\nHost: x\r\n\r\n")
        s.send(byteArrayOf(1, 2, 3, 4)) // 恰好填满窗口，send 立即返回
        assertEquals(1, host.datas.size)
        // 没有任何 credit / data / eof / abort → stallMs 后 client-stall
        awaitUntil(timeoutMs = 2500, label = "client-stall abort") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any { it.payload.str("reason") == "client-stall" }
        }
        val ab = fake.frames(Protocol.MSG_TUNNEL_ABORT).first { it.payload.str("reason") == "client-stall" }
        assertEquals(s.id, ab.payload.str("id"))
        assertTrue(ab.volatile)
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Abort)
        assertEquals("client-stall", (ev as TunnelEvent.Abort).reason)
        assertFalse(s.isActive)
        tunnel.dispose()
    }

    @Test
    fun `stall timer is cancelled when window is no longer full`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            stallMs = 250,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 4, maxInFlightBytes = 4, maxStreams = 2)
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("POST /x HTTP/1.1\r\nHost: x\r\n\r\n")
        s.send(byteArrayOf(1, 2, 3, 4))
        Thread.sleep(100)
        host.sendCredit(s.id, 1) // outstanding = 3 < window → 取消停滞计时
        Thread.sleep(350) // 总时长 > stallMs
        assertTrue(
            "no client-stall once window freed",
            fake.frames(Protocol.MSG_TUNNEL_ABORT).none { it.payload.str("reason") == "client-stall" }
        )
        assertTrue(s.isActive)
        tunnel.dispose()
    }

    // ---- 生命周期（§5.15.5） ----

    // ---- http 无进展兜底 client-idle（§5.15.6，2026-12-25 契约补订） ----

    @Test
    fun `http idle aborts with client-idle when no inbound frame arrives within httpIdleMs`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(
                chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 2, httpIdleMs = 250
            )
        )
        val host = FakeHost(fake)
        val started = System.currentTimeMillis()
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        // 宿主不发送任何入站帧（data / credit / eof / abort 都没有）
        awaitUntil(timeoutMs = 2500, label = "client-idle abort") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                it.payload.str("id") == s.id && it.payload.str("reason") == "client-idle"
            }
        }
        assertTrue("client-idle must not fire before httpIdleMs", System.currentTimeMillis() - started >= 200)
        assertEquals(1, fake.frames(Protocol.MSG_TUNNEL_ABORT).count { it.payload.str("id") == s.id })
        val ab = fake.frames(Protocol.MSG_TUNNEL_ABORT).first { it.payload.str("id") == s.id }
        assertEquals("client-idle", ab.payload.str("reason"))
        assertTrue(ab.volatile)
        val ev = s.pollEvent(1000)
        assertTrue("expected Abort(client-idle) but got $ev", ev is TunnelEvent.Abort)
        assertEquals("client-idle", (ev as TunnelEvent.Abort).reason)
        assertFalse(s.isActive)
        assertEquals(0, tunnel.activeStreamCount)
        assertTrue(host.datas.isEmpty())
        tunnel.dispose()
    }

    @Test
    fun `http idle timer resets on inbound credit`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(
                chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 2, httpIdleMs = 700
            )
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        Thread.sleep(250)
        host.sendCredit(s.id, 1) // 入站 credit 重置空闲计时（outstanding=0 也不影响，帧本身就是进展）
        Thread.sleep(280) // 距建流 ~530ms < 700ms 的余量检查：距 credit 仅 280ms
        assertTrue("inbound credit must reset the http idle timer", s.isActive)
        assertTrue(
            "no client-idle before httpIdleMs since last inbound frame",
            fake.frames(Protocol.MSG_TUNNEL_ABORT).none { it.payload.str("id") == s.id }
        )
        awaitUntil(timeoutMs = 2500, label = "client-idle after reset window") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                it.payload.str("id") == s.id && it.payload.str("reason") == "client-idle"
            }
        }
        assertFalse(s.isActive)
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Abort)
        assertEquals("client-idle", (ev as TunnelEvent.Abort).reason)
        tunnel.dispose()
    }

    @Test
    fun `http idle timer resets on inbound data`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(
                chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 2, httpIdleMs = 700
            )
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        Thread.sleep(250)
        host.sendData(s.id, byteArrayOf(1, 2))
        val ev1 = s.pollEvent(1000)
        assertTrue(ev1 is TunnelEvent.Data)
        s.markDelivered(2)
        Thread.sleep(280)
        assertTrue("inbound data must reset the http idle timer", s.isActive)
        assertTrue(fake.frames(Protocol.MSG_TUNNEL_ABORT).none { it.payload.str("id") == s.id })
        awaitUntil(timeoutMs = 2500, label = "client-idle after data reset") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                it.payload.str("id") == s.id && it.payload.str("reason") == "client-idle"
            }
        }
        assertFalse(s.isActive)
        tunnel.dispose()
    }

    @Test
    fun `ws stream is exempt from http idle fallback`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(
                chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 2, httpIdleMs = 150
            )
        )
        val host = FakeHost(fake)
        val ws = tunnel.openStream("ws")
        ws.sendHead("GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
        Thread.sleep(450) // > 3 × httpIdleMs
        assertTrue("ws stream must not be aborted by client-idle", ws.isActive)
        assertTrue(
            "ws stream must not emit any client-idle abort",
            fake.frames(Protocol.MSG_TUNNEL_ABORT).isEmpty()
        )
        // 静默期之后仍可正常收发
        host.sendData(ws.id, byteArrayOf(9, 8, 7))
        val ev = ws.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Data)
        assertEquals(3, (ev as TunnelEvent.Data).bytes.size)
        tunnel.dispose()
    }

    @Test
    fun `unknown-stream abort cancels the http idle timer without emitting client-idle`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(
                chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 2, httpIdleMs = 200
            )
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        val before = fake.sent.size
        host.sendAbort(s.id, "unknown-stream")
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Abort)
        assertEquals("unknown-stream", (ev as TunnelEvent.Abort).reason)
        assertFalse(s.isActive)
        // 已结束的流不再触发 client-idle（也不回任何帧）
        Thread.sleep(400)
        assertEquals("finished stream must not send client-idle or any frame", before, fake.sent.size)
        assertTrue(fake.frames(Protocol.MSG_TUNNEL_ABORT).none { it.payload.str("reason") == "client-idle" })
        tunnel.dispose()
    }

    @Test
    fun `client-stall wins over http idle when only the window is exhausted`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            stallMs = 150,
            limitsJson = sessionValue(
                chunkBytes = 4, windowBytes = 4, maxInFlightBytes = 4, maxStreams = 2, httpIdleMs = 300
            )
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("POST /x HTTP/1.1\r\nHost: x\r\n\r\n")
        s.send(byteArrayOf(1, 2, 3, 4)) // 填满窗口 → 触发 stall 计时（150ms），早于 idle（300ms）
        awaitUntil(timeoutMs = 2000, label = "client-stall abort") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                it.payload.str("id") == s.id && it.payload.str("reason") == "client-stall"
            }
        }
        Thread.sleep(350) // 即使超过 httpIdleMs，流已销毁，不能再出现 client-idle
        val aborts = fake.frames(Protocol.MSG_TUNNEL_ABORT).filter { it.payload.str("id") == s.id }
        assertEquals("exactly one abort with client-stall", listOf("client-stall"), aborts.map { it.payload.str("reason") })
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Abort)
        assertEquals("client-stall", (ev as TunnelEvent.Abort).reason)
        tunnel.dispose()
    }

    @Test
    fun `closeSession sends volatile web close and destroys streams without abort frames`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        tunnel.closeSession()
        val closes = fake.frames(Protocol.MSG_WEB_CLOSE)
        assertEquals(1, closes.size)
        assertTrue(closes[0].volatile)
        assertTrue("closeSession must not send tunnel.abort", fake.frames(Protocol.MSG_TUNNEL_ABORT).isEmpty())
        assertEquals(0, tunnel.activeStreamCount)
        assertFalse(s.isActive)
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Reset)
        assertEquals("web.close", (ev as TunnelEvent.Reset).reason)
        assertNull(tunnel.session.value)
        tunnel.dispose()
    }

    @Test
    fun `link reset destroys every stream without sending and clears the session`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val host = FakeHost(fake)
        val s1 = tunnel.openStream("http")
        val s2 = tunnel.openStream("ws")
        s1.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        val before = fake.sent.size
        val sessionsReset = CopyOnWriteArrayList<String>()
        tunnel.addResetListener { sessionsReset.add(it) }
        fake.fireReset("peer-left")
        assertEquals("reset must not send anything", before, fake.sent.size)
        assertEquals(0, tunnel.activeStreamCount)
        assertNull(tunnel.session.value)
        assertFalse(s1.isActive)
        assertFalse(s2.isActive)
        val e1 = s1.pollEvent(1000)
        assertTrue(e1 is TunnelEvent.Reset)
        assertEquals("peer-left", (e1 as TunnelEvent.Reset).reason)
        assertEquals(listOf("peer-left"), sessionsReset.toList())
        tunnel.dispose()
    }

    @Test
    fun `openSession resets existing streams without sending aborts`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        tunnel.openSession()
        assertTrue("openSession must not send tunnel.abort", fake.frames(Protocol.MSG_TUNNEL_ABORT).isEmpty())
        assertFalse(s.isActive)
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Reset)
        assertEquals("web.session", (ev as TunnelEvent.Reset).reason)
        assertEquals(2, fake.requests.size)
        assertNotNull(tunnel.session.value)
        tunnel.dispose()
    }

    @Test
    fun `tearDownForReplay sends client-reset aborts for all active streams`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake)
        val host = FakeHost(fake)
        val a = tunnel.openStream("http")
        val b = tunnel.openStream("http")
        a.sendHead("GET /a HTTP/1.1\r\nHost: x\r\n\r\n")
        tunnel.tearDownForReplay()
        val aborts = fake.frames(Protocol.MSG_TUNNEL_ABORT)
        assertEquals(2, aborts.size)
        assertTrue(aborts.all { it.payload.str("reason") == "client-reset" })
        assertEquals(setOf(a.id, b.id), aborts.map { it.payload.str("id") }.toSet())
        assertEquals(0, tunnel.activeStreamCount)
        tunnel.dispose()
    }

    @Test
    fun `stream api rejects data before head and oversize head`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(fake, limitsJson = sessionValue(maxHeadBytes = 64))
        val s = tunnel.openStream("http")
        var threw = false
        try {
            s.send(byteArrayOf(1))
        } catch (e: TunnelException) {
            threw = true
        }
        assertTrue("data before head must throw", threw)
        threw = false
        try {
            s.sendHead("GET /" + "a".repeat(100) + " HTTP/1.1\r\nHost: x\r\n\r\n")
        } catch (e: TunnelException) {
            threw = true
        }
        assertTrue("oversize head must throw", threw)
        assertTrue(fake.frames(Protocol.MSG_TUNNEL_DATA).isEmpty())
        assertTrue(fake.frames(Protocol.MSG_TUNNEL_HEAD).isEmpty())
        tunnel.dispose()
    }

    // ---- limits 严格解析（审查 D）/ markDelivered 夹取（审查 E） ----

    @Test
    fun `limits parser accepts only real JSON integers in range`() = runBlocking {
        val base = sessionValue().obj("limits")
        fun variant(key: String, value: kotlinx.serialization.json.JsonElement?): JsonObject {
            val m = base.toMutableMap()
            if (value == null) m.remove(key) else m[key] = value
            return JsonObject(m)
        }
        val bad = listOf(
            "chunkBytes as string" to variant("chunkBytes", JsonPrimitive("262144")),
            "chunkBytes decimal" to variant("chunkBytes", JsonPrimitive(262144.9)),
            "chunkBytes overflow Int" to variant("chunkBytes", JsonPrimitive(4294967297L)),
            "chunkBytes zero" to variant("chunkBytes", JsonPrimitive(0)),
            "chunkBytes negative" to variant("chunkBytes", JsonPrimitive(-5)),
            "windowBytes as string" to variant("windowBytes", JsonPrimitive("8")),
            "maxInFlightBytes decimal" to variant("maxInFlightBytes", JsonPrimitive(4.5)),
            "maxStreams overflow Int" to variant("maxStreams", JsonPrimitive(2147483648L)),
            "maxHeadBytes missing" to variant("maxHeadBytes", null),
            "connectTimeoutMs as string" to variant("connectTimeoutMs", JsonPrimitive("1000")),
            "connectTimeoutMs decimal" to variant("connectTimeoutMs", JsonPrimitive(1.5)),
            "connectTimeoutMs negative" to variant("connectTimeoutMs", JsonPrimitive(-1)),
            "headTimeoutMs missing" to variant("headTimeoutMs", null),
            "httpIdleMs as string" to variant("httpIdleMs", JsonPrimitive("120000")),
            "httpIdleMs boolean" to variant("httpIdleMs", JsonPrimitive(true))
        )
        for ((label, limits) in bad) {
            var threw = false
            try {
                WebTunnelLimits.fromJson(limits)
            } catch (e: TunnelException) {
                threw = true
                assertTrue("$label: message should mention malformed limits, got ${e.message}", e.message.orEmpty().contains("malformed limits"))
            }
            assertTrue("$label must be rejected as malformed", threw)
        }
        // 合法边界：正 Int 上限、超时 0 与 Long.MAX_VALUE
        val ok = WebTunnelLimits.fromJson(
            buildJsonObject {
                put("chunkBytes", 1)
                put("windowBytes", Int.MAX_VALUE)
                put("maxInFlightBytes", 2)
                put("maxStreams", 3)
                put("maxHeadBytes", Int.MAX_VALUE)
                put("connectTimeoutMs", 0L)
                put("headTimeoutMs", Long.MAX_VALUE)
                put("httpIdleMs", 0L)
            }
        )
        assertEquals(1, ok.chunkBytes)
        assertEquals(Int.MAX_VALUE, ok.windowBytes)
        assertEquals(0L, ok.connectTimeoutMs)
        assertEquals(Long.MAX_VALUE, ok.headTimeoutMs)
        assertEquals(0L, ok.httpIdleMs)
        // openSession 遇到字符串 limits 时抛 malformed（TunnelException，不是 web-unavailable）
        val fake = FakeTransport()
        fake.sessionResponder = {
            buildJsonObject {
                put("origin", "http://127.0.0.1:3080")
                put("auth", "b")
                put("limits", variant("chunkBytes", JsonPrimitive("262144")))
            }
        }
        val tunnel = WebTunnel(fake, stallMs = 1_000)
        var caught: Throwable? = null
        try {
            tunnel.openSession()
        } catch (e: Throwable) {
            caught = e
        }
        assertTrue("string chunkBytes in web.session must fail as malformed, got $caught", caught is TunnelException)
        assertFalse(caught is WebTunnelUnavailableException)
        assertNull(tunnel.session.value)
        tunnel.dispose()
    }

    @Test
    fun `markDelivered never credits more bytes than were actually received`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 64, maxStreams = 4)
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        host.sendData(s.id, byteArrayOf(1, 2, 3)) // seq 1: 收到 3 字节
        assertTrue(s.pollEvent(1000) is TunnelEvent.Data)
        s.markDelivered(100) // 消费方多报：只能按实际收到的 3 字节记账（< 半窗 4 → 不发 credit）
        assertTrue("over-reported bytes must not trigger a credit", fake.frames(Protocol.MSG_TUNNEL_CREDIT).isEmpty())
        host.sendData(s.id, byteArrayOf(4, 5)) // seq 2: 再收 2 字节
        assertTrue(s.pollEvent(1000) is TunnelEvent.Data)
        s.markDelivered(2) // deliveredPending = 3 + 2 = 5 ≥ 4 → credit 5（不是 100+2）
        val credits = fake.frames(Protocol.MSG_TUNNEL_CREDIT)
        assertEquals(1, credits.size)
        assertEquals(
            "credit must equal bytes actually received (3+2)",
            5L,
            credits[0].payload["bytes"]!!.let { (it as JsonPrimitive).content.toLong() }
        )
        // 单块多报：收到 4 字节却报 10 → credit 只能是 4
        val f2 = FakeTransport()
        val t2 = openFakeTunnel(
            f2,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 64, maxStreams = 4)
        )
        val h2 = FakeHost(f2)
        val s2 = t2.openStream("http")
        s2.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        h2.sendData(s2.id, byteArrayOf(1, 2, 3, 4))
        assertTrue(s2.pollEvent(1000) is TunnelEvent.Data)
        s2.markDelivered(10)
        val c2 = f2.frames(Protocol.MSG_TUNNEL_CREDIT)
        assertEquals(1, c2.size)
        assertEquals(4L, c2[0].payload["bytes"]!!.let { (it as JsonPrimitive).content.toLong() })
        tunnel.dispose()
        t2.dispose()
    }

    // ---- 契约补订 2026-12-25：http 不发 eof / client-idle 双向 ----

    @Test
    fun `http stream eof is a no-op while ws stream still sends tunnel eof`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 4, httpIdleMs = 120_000)
        )
        val host = FakeHost(fake)
        val http = tunnel.openStream("http")
        http.sendHead("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        http.eof()
        assertTrue("http stream must never send tunnel.eof", fake.frames(Protocol.MSG_TUNNEL_EOF).isEmpty())
        assertTrue("http stream eof is a no-op (stream still open)", http.isActive)
        assertTrue(host.eofs.isEmpty())

        val ws = tunnel.openStream("ws")
        ws.sendHead("GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
        ws.eof()
        val eofs = fake.frames(Protocol.MSG_TUNNEL_EOF)
        assertEquals(1, eofs.size)
        assertEquals(ws.id, eofs[0].payload.str("id"))
        assertTrue(eofs[0].volatile)
        ws.eof() // 重复 eof 是 no-op
        assertEquals(1, fake.frames(Protocol.MSG_TUNNEL_EOF).size)
        tunnel.dispose()
    }

    @Test
    fun `slow upload with only outbound progress is not aborted by client-idle`() = runBlocking {
        // 双向空闲口径：每次 pump 发出一块 tunnel.data 都算进展，即使宿主一直没回 credit/data。
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(
                chunkBytes = 4, windowBytes = 100, maxInFlightBytes = 100, maxStreams = 2, httpIdleMs = 500
            )
        )
        val host = FakeHost(fake)
        val s = tunnel.openStream("http")
        s.sendHead("POST /slow HTTP/1.1\r\nHost: x\r\n\r\n")
        // 每 180ms 发一块（4 字节），共 4 块 = 720ms > httpIdleMs，期间没有任何入站帧
        for (i in 0 until 4) {
            Thread.sleep(180)
            s.send(byteArrayOf((i + 1).toByte(), 2, 3, 4))
        }
        assertTrue("slow upload with outbound progress must stay alive", s.isActive)
        assertTrue(
            "no client-idle abort while outbound progress continues",
            fake.frames(Protocol.MSG_TUNNEL_ABORT).none { it.payload.str("id") == s.id }
        )
        assertTrue("host sent no inbound frames in this test", fake.frames(Protocol.MSG_TUNNEL_CREDIT).isEmpty() && host.datas.size == 4)
        // 两个方向都停止进展后，超过 httpIdleMs 才 abort client-idle
        awaitUntil(timeoutMs = 2500, label = "client-idle after upload stops") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                it.payload.str("id") == s.id && it.payload.str("reason") == "client-idle"
            }
        }
        assertFalse(s.isActive)
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Abort)
        assertEquals("client-idle", (ev as TunnelEvent.Abort).reason)
        tunnel.dispose()
    }

    @Test
    fun `http stream with no progress in either direction aborts with client-idle`() = runBlocking {
        val fake = FakeTransport()
        val tunnel = openFakeTunnel(
            fake,
            limitsJson = sessionValue(chunkBytes = 4, windowBytes = 8, maxInFlightBytes = 8, maxStreams = 2, httpIdleMs = 200)
        )
        // 不发 head、不发 data、也没有任何入站帧
        val s = tunnel.openStream("http")
        awaitUntil(timeoutMs = 2000, label = "client-idle abort") {
            fake.frames(Protocol.MSG_TUNNEL_ABORT).any {
                it.payload.str("id") == s.id && it.payload.str("reason") == "client-idle"
            }
        }
        assertFalse(s.isActive)
        val ev = s.pollEvent(1000)
        assertTrue(ev is TunnelEvent.Abort)
        assertEquals("client-idle", (ev as TunnelEvent.Abort).reason)
        tunnel.dispose()
    }

    @Test
    fun `client features declare web-tunnel-v1`() {
        assertTrue(Protocol.CLIENT_FEATURES.contains(Protocol.FEATURE_WEB_TUNNEL_V1))
        assertTrue(Protocol.CLIENT_FEATURES.contains(Protocol.FEATURE_SESSION_STATE_V1))
    }
}
