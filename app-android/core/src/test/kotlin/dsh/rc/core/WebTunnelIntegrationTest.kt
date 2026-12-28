/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— Web 隧道跨实现集成测试（契约 §4 / §5.15）。
 *
 * 被测对象：Kotlin 的 DshrcLink（真实中继/E2E 加密/volatile 帧）+ WebTunnel + LoopbackProxy。
 * 对端：`node e2e/tunnel-host-harness.mjs --json`（临时中继 + 仓库里的 plugin/lib/web-tunnel.mjs
 * + 假 DSH Web 监听器 + 控制面）。全部进程只由本测试 spawn，并通过自己的 child handle 关闭；
 * channel 由 harness 每次随机生成（合法 base32），不读真实配置、不碰真实 channel。
 *
 * 覆盖：openSession（limits 来自回包）/ 经代理取 index、资源、combo / POST API / WS 原始回声 /
 * gate 404 / Set-Cookie 剥离 / Location 改写 / 无 CL 无 TE 的 Connection: close 兜底 /
 * /fail-next 401 触发重放后 200 / /rotate-auth 后重开会话成功 / stop() 后请求失败且子进程退出。
 *
 * 若 harness 文件不存在 → JUnit Assume 跳过（不会误报通过）。
 */
package dsh.rc.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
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
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.Closeable
import java.io.File
import java.io.InputStreamReader
import java.net.Socket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class WebTunnelIntegrationTest {

    private fun findRepoRoot(): File {
        var dir: File? = File(System.getProperty("user.dir")).absoluteFile
        while (dir != null) {
            if (File(dir, "docs/PROTOCOL.md").exists() && File(dir, "relay/server.js").exists()) return dir
            dir = dir.parentFile
        }
        throw IllegalStateException("找不到仓库根（从 ${System.getProperty("user.dir")} 向上找不到 docs/PROTOCOL.md）")
    }

    private class HarnessProcess(script: File) : Closeable {
        val process: Process
        val info: JsonObject
        val logFile: File

        init {
            logFile = File(System.getProperty("java.io.tmpdir"), "dshrc-tunnel-harness-${System.nanoTime()}.log")
            val pb = ProcessBuilder("node", script.absolutePath, "--json")
            pb.redirectError(ProcessBuilder.Redirect.appendTo(logFile))
            process = pb.start()
            val reader = BufferedReader(InputStreamReader(process.inputStream, StandardCharsets.UTF_8))
            val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "harness-stdout").apply { isDaemon = true } }
            try {
                val fut = executor.submit<String?> { reader.readLine() }
                val line = try {
                    fut.get(40, TimeUnit.SECONDS)
                } catch (e: Exception) {
                    throw IllegalStateException("tunnel-host-harness 未在 40s 内打印 JSON 行；stderr:\n${tail()}", e)
                }
                if (line.isNullOrBlank()) {
                    throw IllegalStateException("tunnel-host-harness 在打印 JSON 前退出；stderr:\n${tail()}")
                }
                info = DshrcJson.parseToJsonElement(line) as JsonObject
            } finally {
                executor.shutdownNow()
            }
        }

        fun tail(): String {
            return try {
                if (logFile.exists()) logFile.readText(StandardCharsets.UTF_8).takeLast(3000) else "(no stderr log)"
            } catch (e: Exception) {
                "(cannot read stderr log)"
            }
        }

        /** 关闭 stdin（harness 约定 stdin EOF 退出）并等待进程结束；超时只销毁自己 spawn 的进程。 */
        fun shutdownAndWait(timeoutMs: Long): Boolean {
            runCatching { process.outputStream.close() }
            if (process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) return true
            process.destroy()
            if (process.waitFor(2000, TimeUnit.MILLISECONDS)) return true
            process.destroyForcibly()
            process.waitFor(2000, TimeUnit.MILLISECONDS)
            return !process.isAlive
        }

        override fun close() {
            shutdownAndWait(8000)
        }
    }

    private fun httpClient(): HttpClient = HttpClient.newBuilder()
        .version(HttpClient.Version.HTTP_1_1)
        .connectTimeout(Duration.ofSeconds(5))
        .followRedirects(HttpClient.Redirect.NEVER)
        .build()

    private fun httpGet(client: HttpClient, url: String): HttpResponse<ByteArray> =
        client.send(HttpRequest.newBuilder(URI.create(url)).GET().timeout(Duration.ofSeconds(20)).build(), HttpResponse.BodyHandlers.ofByteArray())

    private fun httpPost(
        client: HttpClient,
        url: String,
        body: String,
        contentType: String = "application/json"
    ): HttpResponse<ByteArray> = client.send(
        HttpRequest.newBuilder(URI.create(url))
            .timeout(Duration.ofSeconds(20))
            .header("Content-Type", contentType)
            .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
            .build(),
        HttpResponse.BodyHandlers.ofByteArray()
    )

    private fun controlPost(client: HttpClient, controlUrl: String, path: String, json: String): JsonObject {
        val r = httpPost(client, "$controlUrl$path", json)
        check(r.statusCode() == 200) { "control $path failed: ${r.statusCode()} ${String(r.body())}" }
        return DshrcJson.parseToJsonElement(String(r.body(), StandardCharsets.UTF_8)) as JsonObject
    }

    private fun controlRequests(client: HttpClient, controlUrl: String): JsonArray {
        val r = httpGet(client, "$controlUrl/requests")
        check(r.statusCode() == 200) { "control /requests failed: ${r.statusCode()}" }
        return DshrcJson.parseToJsonElement(String(r.body(), StandardCharsets.UTF_8)) as JsonArray
    }

    /** 原始 Socket 的一次请求（用来测 gate 与无 CL/TE 的兜底；不经过 HttpClient 的规范化）。 */
    private fun rawExchange(port: Int, requestText: String, method: String = "GET"): RawResponse {
        RawBrowser(port).use { b ->
            b.send(requestText)
            return b.read(method)
        }
    }

    private fun awaitUntil(timeoutMs: Long = 20_000, label: String = "condition", cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(20)
        }
        assertTrue("timeout waiting for $label", cond())
    }

    @Test
    fun `kotlin loopback proxy talks to tunnel host harness end to end`() {
        val repoRoot = findRepoRoot()
        val harnessScript = repoRoot.resolve("e2e/tunnel-host-harness.mjs")
        assumeTrue("e2e/tunnel-host-harness.mjs 不存在，跳过跨实现集成测试", harnessScript.exists())

        val harness = HarnessProcess(harnessScript)
        val harnessInfo = harness.info
        val relayUrl = harnessInfo.str("relayUrl")
        val channel = harnessInfo.str("channel")
        val secret = harnessInfo.str("secret")
        val relayToken = harnessInfo.str("relayToken")
        val origin = harnessInfo.str("origin")
        val controlUrl = harnessInfo.str("controlUrl")
        assertTrue("harness channel 必须是合法 base32：$channel", Protocol.isValidChannel(channel))
        assertTrue("harness relayUrl: $relayUrl", relayUrl.startsWith("ws://127.0.0.1:"))
        assertTrue("harness origin: $origin", origin.startsWith("http://127.0.0.1:"))
        assertTrue("harness controlUrl: $controlUrl", controlUrl.startsWith("http://127.0.0.1:"))

        val client = httpClient()
        val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val link = DshrcLink(scope)
        var tunnel: WebTunnel? = null
        var proxy: LoopbackProxy? = null
        try {
            link.start(
                LinkConfig(
                    relayUrl = relayUrl,
                    channel = channel,
                    secret = secret,
                    relayToken = relayToken,
                    clientName = "android-tunnel-it",
                    appVersion = "1.0.0",
                    epoch = EpochState(0, -1, "")
                )
            )
            // 1) 链路在线 + 中继声明 caps:["volatile"] + 宿主插件上线
            awaitUntil(timeoutMs = 30_000, label = "link online with volatile cap and host online") {
                link.getState() == LinkState.ONLINE && link.relayCaps.value.contains("volatile") && link.isHostOnline()
            }
            assertTrue("relayCaps must contain volatile", link.relayCaps.value.contains("volatile"))

            // 2) web.session：打开会话（宿主可能还没 ready，短暂重试 not-ready / 超时）
            val t = WebTunnel(link)
            tunnel = t
            var session: WebTunnelSession? = null
            var lastErr: Throwable? = null
            val openDeadline = System.currentTimeMillis() + 25_000
            while (session == null && System.currentTimeMillis() < openDeadline) {
                try {
                    session = runBlocking { t.openSession() }
                } catch (e: WebTunnelUnavailableException) {
                    lastErr = e
                    if (e.reason == "not-ready") {
                        Thread.sleep(150)
                        continue
                    }
                    throw AssertionError("web.session unavailable: ${e.reason}")
                } catch (e: Exception) {
                    lastErr = e
                    Thread.sleep(200)
                }
            }
            assertNotNull("openSession failed: $lastErr", session)
            session = session!!
            assertEquals("origin must be the listener origin from web.session", origin, session.origin)
            assertTrue("auth bearer must be present", session.auth.isNotEmpty())
            // limits 必须逐字段来自 web.session 回包（插件默认值）
            assertEquals(262_144, session.limits.chunkBytes)
            assertEquals(1_048_576, session.limits.windowBytes)
            assertEquals(4_194_304, session.limits.maxInFlightBytes)
            assertEquals(12, session.limits.maxStreams)
            assertEquals(65_536, session.limits.maxHeadBytes)
            assertEquals(10_000L, session.limits.connectTimeoutMs)
            assertEquals(10_000L, session.limits.headTimeoutMs)
            assertEquals(120_000L, session.limits.httpIdleMs)

            // 3) 启动回环代理
            val p = LoopbackProxy(t)
            proxy = p
            p.start()
            val port = p.port
            val prefix = p.prefix
            assertTrue("port must be a real ephemeral port", port > 0)
            assertTrue("prefix must be >=128-bit random [A-Za-z0-9_-]: '$prefix'", Regex("^[A-Za-z0-9_-]{22,}$").matches(prefix))
            assertEquals("http://127.0.0.1:$port/$prefix/", p.baseUrl)
            val base = "http://127.0.0.1:$port/$prefix"

            // 4) index（相对资源引用 + <base href="./">）
            val indexResp = httpGet(client, "$base/")
            assertEquals(200, indexResp.statusCode())
            val indexBody = String(indexResp.body(), StandardCharsets.UTF_8)
            assertTrue(indexBody.contains("<base href=\"./\">"))
            assertTrue(indexBody.contains("./assets/app.js"))
            assertTrue(indexBody.contains("./plugins/??combo"))
            // 宿主收到的请求带 owner Peer 鉴权（脱敏接口只给 authPresent / principal）
            val reqsAfterIndex = controlRequests(client, controlUrl)
            val indexEntry = reqsAfterIndex.map { it as JsonObject }.first { it.str("target") == "/" }
            assertEquals("GET", indexEntry.str("method"))
            assertTrue("auth header must reach the listener", indexEntry.bool("authPresent"))
            assertEquals("owner", indexEntry.str("principalKind"))

            // 5) 相对资源 ./assets/app.js
            val assetResp = httpGet(client, "$base/assets/app.js")
            assertEquals(200, assetResp.statusCode())
            val assetBody = String(assetResp.body(), StandardCharsets.UTF_8)
            assertTrue(assetBody.contains("window.__HARNESS_ASSET__ = \"/assets/app.js\""))
            assertTrue(assetResp.headers().firstValue("Content-Type").orElse("").contains("application/javascript"))

            // 6) combo（chunked 响应，经隧道多块 + credit 归还）
            val comboResp = httpGet(client, "$base/plugins/??combo")
            assertEquals(200, comboResp.statusCode())
            val comboBody = comboResp.body()
            assertTrue("combo payload should be large (chunked): ${comboBody.size}", comboBody.size > 200_000)
            assertTrue(String(comboBody, 0, 60, StandardCharsets.UTF_8).startsWith("/* harness combo payload */"))

            // 7) POST /api/<ns>/<method>（connection RPC 信封）
            val apiEnvelope = """{"type":"client-request","rpcId":"rpc-it-1","payload":{"args":{"hello":"world"}}}"""
            val apiResp = httpPost(client, "$base/api/demo/echo", apiEnvelope)
            assertEquals(200, apiResp.statusCode())
            val apiJson = DshrcJson.parseToJsonElement(String(apiResp.body(), StandardCharsets.UTF_8)) as JsonObject
            assertEquals("server-response", apiJson.str("type"))
            assertEquals("rpc-it-1", apiJson.str("rpcId"))
            assertTrue(apiJson.obj("result").bool("ok"))
            val apiValue = apiJson.obj("result").obj("value")
            assertEquals("demo", apiValue.str("ns"))
            assertEquals("echo", apiValue.str("method"))
            assertEquals("world", apiValue.obj("args").str("hello"))

            // 8) WebSocket：升级响应与后续字节原样双向直穿（harness /ws 原样回声）
            RawBrowser(port).use { b ->
                val upgrade = "GET /$prefix/ws HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
                    "Sec-WebSocket-Version: 13\r\n\r\n"
                b.send(upgrade)
                val headBytes = readHttpHead(b.input)
                assertNotNull("ws upgrade must return a response head", headBytes)
                val headText = String(headBytes!!, StandardCharsets.UTF_8)
                assertTrue("expected 101 Switching Protocols but got: $headText", headText.startsWith("HTTP/1.1 101 Switching Protocols\r\n"))
                assertTrue(headText.contains("Upgrade: websocket"))
                // 原始字节（不是合法 WS 帧也没关系：隧道只透传字节）
                val payload = byteArrayOf(0x82.toByte(), 0x03, 0x41, 0x42, 0x43)
                b.send(payload)
                val echoed = b.input.readNBytes(payload.size)
                assertArrayEquals("ws raw bytes must be echoed through the tunnel", payload, echoed)
                b.send("plain-bytes-echo".toByteArray(StandardCharsets.ISO_8859_1))
                val echoed2 = b.input.readNBytes("plain-bytes-echo".length)
                assertEquals("plain-bytes-echo", String(echoed2, StandardCharsets.ISO_8859_1))
            }
            awaitUntil(label = "ws stream closed") { t.activeStreamCount == 0 }
            val wsEntry = controlRequests(client, controlUrl).map { it as JsonObject }.firstOrNull { it.bool("upgraded") && it.str("target") == "/ws" }
            assertNotNull("harness must have seen the upgraded /ws request", wsEntry)
            assertTrue("ws request must carry auth", wsEntry!!.bool("authPresent"))

            // 9) gate：无前缀 / Host 不符 / CONNECT → 404，且上游收不到任何请求
            val upstreamBeforeGate = controlRequests(client, controlUrl).size
            val noPrefix = rawExchange(port, "GET / HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n")
            assertEquals(404, noPrefix.status)
            val noPrefixQuery = rawExchange(port, "GET /missing?token=query-secret HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n")
            assertEquals(404, noPrefixQuery.status)
            val badHost = rawExchange(port, "GET /$prefix/assets/app.js HTTP/1.1\r\nHost: 127.0.0.1:${port + 1}\r\n\r\n")
            assertEquals(404, badHost.status)
            val badHost2 = rawExchange(port, "GET /$prefix/assets/app.js HTTP/1.1\r\nHost: localhost:$port\r\n\r\n")
            assertEquals(404, badHost2.status)
            val connect = rawExchange(port, "CONNECT example.com:443 HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n")
            assertEquals(404, connect.status)
            assertEquals("gate-rejected requests must never reach the host", upstreamBeforeGate, controlRequests(client, controlUrl).size)
            val stGate = p.stats()
            assertEquals(5, stGate.gateRejected)
            assertTrue(stGate.rejectedPaths.contains("/"))
            assertTrue(stGate.rejectedPaths.contains("/missing"))
            assertTrue("diagnostic paths must not include query", stGate.rejectedPaths.none { it.contains("?") || it.contains("query-secret") })
            assertTrue(stGate.rejectedPaths.none { it.contains(session.auth) })

            // 10) Set-Cookie 剥离 + Location 改写 + 普通自定路由
            controlPost(client, controlUrl, "/route", """{"method":"GET","path":"/cookie-test","status":200,"headers":{"Content-Type":"text/plain","Set-Cookie":"sid=abc; Path=/","Set-Cookie2":"old=1","X-Keep":"yes"},"body":"cookie-body"}""")
            val cookieResp = httpGet(client, "$base/cookie-test")
            assertEquals(200, cookieResp.statusCode())
            assertEquals("cookie-body", String(cookieResp.body(), StandardCharsets.UTF_8))
            assertTrue("Set-Cookie must be stripped", cookieResp.headers().allValues("Set-Cookie").isEmpty())
            assertTrue("Set-Cookie2 must be stripped", cookieResp.headers().allValues("Set-Cookie2").isEmpty())
            assertEquals("yes", cookieResp.headers().firstValue("X-Keep").orElse(""))

            controlPost(client, controlUrl, "/route", """{"method":"GET","path":"/landing","status":200,"headers":{"Content-Type":"text/plain"},"body":"landed"}""")
            controlPost(client, controlUrl, "/route", """{"method":"GET","path":"/redir","status":302,"headers":{"Location":"$origin/landing?x=1"},"body":""}""")
            val redir = httpGet(client, "$base/redir")
            assertEquals(302, redir.statusCode())
            assertEquals(
                "Location pointing to session.origin must be rewritten to the proxy-prefix URL",
                "http://127.0.0.1:$port/$prefix/landing?x=1",
                redir.headers().firstValue("Location").orElse("")
            )

            // 11) 无 Content-Length / Transfer-Encoding 且非 HEAD 的响应 → 补 Connection: close 并在 eof 后关闭
            controlPost(client, controlUrl, "/route", """{"method":"GET","path":"/raw-nolength","rawResponse":"HTTP/1.1 200 OK\r\nX-Raw: 1\r\n\r\nrawbody"}""")
            val rawResp = rawExchange(port, "GET /$prefix/raw-nolength HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n")
            assertEquals(200, rawResp.status)
            assertEquals("rawbody", String(rawResp.body, StandardCharsets.ISO_8859_1))
            assertEquals("close", rawResp.header("Connection"))
            assertTrue(rawResp.eof)

            // 12) /fail-next 401 → 代理拆流 + 重新 web.session + 重放该 POST → 200
            controlPost(client, controlUrl, "/route", """{"method":"POST","path":"/api/replay-target","status":200,"headers":{"Content-Type":"text/plain"},"body":"replayed-ok"}""")
            controlPost(client, controlUrl, "/fail-next", """{"status":401,"count":1,"pathPrefix":"/api/replay-target"}""")
            val replaysBefore = p.stats().replays
            val replayResp = httpPost(client, "$base/api/replay-target", """{"x":1,"reason":"replay"}""")
            assertEquals(200, replayResp.statusCode())
            assertEquals("replayed-ok", String(replayResp.body(), StandardCharsets.UTF_8))
            assertEquals("exactly one replay expected", replaysBefore + 1, p.stats().replays)
            val replayEntries = controlRequests(client, controlUrl).map { it as JsonObject }.filter { it.str("target") == "/api/replay-target" }
            assertEquals("host must have seen the original 401 attempt and the replay", 2, replayEntries.size)
            assertEquals(401, replayEntries[0].intOrNull("failedNext") ?: -1)
            assertTrue("replayed request must carry auth", replayEntries[1].bool("authPresent"))
            assertTrue(replayEntries[1].intOrNull("failedNext") == null)
            // 宿主侧 WebTunnel 仍是可用会话（401 后代理已重新 web.session）
            val hostStatsAfterReplay = DshrcJson.parseToJsonElement(String(httpGet(client, "$controlUrl/stats").body(), StandardCharsets.UTF_8)) as JsonObject
            assertTrue(hostStatsAfterReplay.obj("tunnel").bool("available"))
            assertEquals("ready", hostStatsAfterReplay.obj("tunnel").str("reason"))

            // 13) /rotate-auth（宿主轮换 bearer → 旧 bearer 401）→ 代理重开会话并重放成功
            controlPost(client, controlUrl, "/route", """{"method":"GET","path":"/after-rotate","status":200,"headers":{"Content-Type":"text/plain"},"body":"rotated-ok"}""")
            val rotateResp = controlPost(client, controlUrl, "/rotate-auth", "{}")
            assertTrue(rotateResp.bool("ok"))
            val replaysBeforeRotate = p.stats().replays
            val afterRotate = httpGet(client, "$base/after-rotate")
            assertEquals(200, afterRotate.statusCode())
            assertEquals("rotated-ok", String(afterRotate.body(), StandardCharsets.UTF_8))
            assertEquals("rotate-auth must trigger exactly one replay", replaysBeforeRotate + 1, p.stats().replays)
            val postRotateReqs = controlRequests(client, controlUrl).map { it as JsonObject }.filter { it.str("target") == "/after-rotate" }
            // 宿主 reset 后会话已失效：第一次新流被宿主回 unknown-stream（未到上游），
            // 代理重新 web.session 后重放成功 → 上游只看到重放的那一条（owner 鉴权通过）。
            assertEquals("only the replayed request reaches the upstream DSH", 1, postRotateReqs.size)
            assertTrue("replayed request carried a bearer", postRotateReqs[0].bool("authPresent"))
            assertEquals("owner", postRotateReqs[0].str("principalKind"))

            // 14) index 仍可用（新会话可用，代理仍运行）
            assertEquals(200, httpGet(client, "$base/").statusCode())

            // 15) stop()：拆全部流 + 发 web.close + 关 ServerSocket / 浏览器连接；之后请求失败
            val statsBeforeStop = p.stats()
            assertTrue("requests counter must be > 0", statsBeforeStop.requests > 0)
            assertTrue("bytesDown counter must be > 0", statsBeforeStop.bytesDown > 0)
            p.stop()
            assertFalse(p.isRunning)
            awaitUntil(label = "tunnel streams cleared on stop") { t.activeStreamCount == 0 }
            assertNull("session must be closed by stop()", t.session.value)
            // 旧的代理端口不再可用（新的 HttpClient 连接被拒 / IO 异常）
            val freshClient = httpClient()
            var failedAfterStop = false
            try {
                httpGet(freshClient, "$base/")
            } catch (e: Exception) {
                failedAfterStop = true
            }
            assertTrue("request after proxy.stop() must fail", failedAfterStop)
            // 原始 Socket 连接也必须失败
            var connectFailed = false
            try {
                Socket("127.0.0.1", port).use { }
            } catch (e: Exception) {
                connectFailed = true
            }
            assertTrue("server socket must be closed after stop()", connectFailed)

            // 关闭链路 → 子进程退出（stdin EOF 约定）
            link.stop()
            scope.cancel()
            val exited = harness.shutdownAndWait(10_000)
            assertTrue("harness child process must exit after shutdown; stderr:\n${harness.tail()}", exited)
        } finally {
            runCatching { proxy?.stop() }
            runCatching { tunnel?.dispose() }
            runCatching { link.stop() }
            runCatching { scope.cancel() }
            harness.close()
        }
    }
}
