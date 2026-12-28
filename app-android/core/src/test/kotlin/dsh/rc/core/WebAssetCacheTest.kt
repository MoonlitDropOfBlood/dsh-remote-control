/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— 不可变静态资源缓存（WebAssetCache.kt）纯 JVM 单测
 * （契约 §5.15.6「不可变静态资源缓存（客户端优化，可选）」）。
 *
 * 覆盖：key 稳定性 / 区分度、请求与响应可缓存性矩阵、新鲜度、LRU 淘汰规划、
 * 磁盘记录编解码（magic DAC1 / 小端 / 校验和 / 文件名 hash）与损坏矩阵、
 * 落盘往返 / 坏文件删除 / 加载强制上限 / 残留 .tmp 删除 / fs 不可用静默降级、
 * 统计只含计数与字节数。
 */
package dsh.rc.core

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files

class WebAssetCacheTest {

    private fun reqHead(method: String, target: String, headers: List<String> = emptyList()): String {
        val sb = StringBuilder()
        sb.append(method).append(' ').append(target).append(" HTTP/1.1\r\n")
        for (h in headers) sb.append(h).append("\r\n")
        sb.append("\r\n")
        return sb.toString()
    }

    private fun respHead(status: Int, headers: List<String> = emptyList()): String {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(" OK\r\n")
        for (h in headers) sb.append(h).append("\r\n")
        sb.append("\r\n")
        return sb.toString()
    }

    private fun analyze(
        method: String,
        target: String,
        headers: List<String> = emptyList(),
        isWs: Boolean = false,
        bodyMode: String = "none",
        bodyRemaining: Long = 0L
    ): WebAssetRequestInfo =
        WebAssetCache.analyzeWebAssetRequest(reqHead(method, target, headers), method, target, isWs, bodyMode, bodyRemaining)

    private fun decide(method: String, status: Int, headers: List<String>): WebAssetResponseDecision =
        WebAssetCache.decideWebAssetResponseCacheability(method, status, respHead(status, headers))

    private fun withTempDir(block: (File) -> Unit) {
        val dir = Files.createTempDirectory("dsh-webassetcache-test-").toFile()
        try {
            block(dir)
        } finally {
            dir.deleteRecursively()
        }
    }

    private val jsHead = "HTTP/1.1 200 OK\r\n" +
        "Content-Type: text/javascript; charset=utf-8\r\n" +
        "Cache-Control: public, max-age=31536000, immutable\r\n" +
        "Content-Length: 5\r\n\r\n"

    private fun jsHeadBytes(): ByteArray = jsHead.toByteArray(StandardCharsets.ISO_8859_1)

    // ---- key 派生（契约 §5.15.6） ----

    @Test
    fun `cache key is stable and distinguishes host target query and accept encoding`() {
        val k1 = WebAssetCache.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=1", "gzip, deflate, br")
        assertNotNull(k1)
        assertTrue(k1!!.isNotEmpty())
        assertEquals(k1, WebAssetCache.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=1", "gzip, deflate, br"))
        assertNotEquals(k1, WebAssetCache.deriveWebAssetCacheKey("chan-B", "/assets/index.js?v=1", "gzip, deflate, br"))
        assertNotEquals(k1, WebAssetCache.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=2", "gzip, deflate, br"))
        assertNotEquals(k1, WebAssetCache.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=1", "br"))
        assertNull(WebAssetCache.deriveWebAssetCacheKey("", "/assets/index.js", "gzip"))
        assertNull(WebAssetCache.deriveWebAssetCacheKey("chan-A", "", "gzip"))
        assertNull(WebAssetCache.deriveWebAssetCacheKey("chan-A", "assets/index.js", "gzip"))
        // 长度前缀避免字段拼接歧义
        assertNotEquals(
            WebAssetCache.deriveWebAssetCacheKey("ab", "/c", "d"),
            WebAssetCache.deriveWebAssetCacheKey("a", "/bc", "d")
        )
    }

    // ---- 请求侧可缓存性矩阵 ----

    @Test
    fun `request cacheability matrix`() {
        val riGet = analyze("GET", "/app.js", listOf("Host: 127.0.0.1:1", "Accept-Encoding: gzip, br"))
        assertTrue(riGet.eligible)
        assertEquals("/app.js", riGet.target)
        assertEquals("gzip, br", riGet.acceptEncoding)
        assertFalse(riGet.hasRange)
        assertFalse(riGet.noCache)

        assertEquals(
            "gzip, br",
            analyze("GET", "/app.js", listOf("Accept-Encoding: gzip", "Accept-Encoding: br")).acceptEncoding
        )
        assertEquals("", analyze("GET", "/app.js", emptyList()).acceptEncoding)
        assertFalse(analyze("HEAD", "/app.js").eligible)
        assertFalse(analyze("POST", "/app.js").eligible)
        assertFalse(analyze("get", "/app.js").eligible)
        assertFalse(analyze("GET", "/app.js", emptyList(), isWs = true).eligible)

        val riRange = analyze("GET", "/app.js", listOf("Range: bytes=0-1"))
        assertTrue(riRange.hasRange)
        assertFalse(riRange.eligible)
        val riNoCache = analyze("GET", "/app.js", listOf("Cache-Control: max-age=60, no-cache"))
        assertTrue(riNoCache.noCache)
        assertFalse(riNoCache.eligible)
        assertFalse(analyze("GET", "/app.js", listOf("Cache-Control: no-store")).eligible)
        assertFalse(analyze("GET", "/app.js", listOf("Cache-Control: NO-CACHE")).eligible)
        assertFalse(analyze("GET", "/app.js", listOf("Pragma: no-cache")).eligible)
        assertTrue(analyze("GET", "/app.js", listOf("Cache-Control: max-age=60")).eligible)
        assertFalse(analyze("GET", "/app.js", emptyList(), bodyMode = "chunked", bodyRemaining = 0L).eligible)
        assertFalse(analyze("GET", "/app.js", emptyList(), bodyMode = "length", bodyRemaining = 5L).eligible)
        assertTrue(analyze("GET", "/app.js", emptyList(), bodyMode = "length", bodyRemaining = 0L).eligible)
    }

    // ---- 响应侧可缓存性矩阵 ----

    @Test
    fun `response cacheability matrix`() {
        val jsHeaders = listOf(
            "Content-Type: text/javascript; charset=utf-8",
            "Cache-Control: public, max-age=31536000, immutable",
            "Content-Length: 5"
        )
        val dJs = decide("GET", 200, jsHeaders)
        assertTrue(dJs.cacheable)
        assertTrue(dJs.immutable)
        assertEquals(31536000L, dJs.maxAgeSeconds)
        assertEquals("", dJs.reason)

        assertTrue(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: public, max-age=3600")).cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: public, max-age=3599")).cacheable)
        assertTrue(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: immutable")).cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css")).cacheable)
        assertFalse(decide("GET", 404, jsHeaders).cacheable)
        assertFalse(decide("GET", 206, jsHeaders).cacheable)
        assertFalse(decide("GET", 304, jsHeaders).cacheable)
        assertFalse(decide("HEAD", 200, jsHeaders).cacheable)
        assertFalse(decide("POST", 200, jsHeaders).cacheable)
        assertFalse(decide("GET", 200, jsHeaders + "Set-Cookie: sid=1").cacheable)
        assertFalse(decide("GET", 200, jsHeaders + "Set-Cookie2: sid=1").cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: public, max-age=3600, no-store")).cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: no-cache, immutable")).cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: private, max-age=3600")).cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: public, max-age=0")).cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: max-age=0, immutable")).cacheable)
        assertFalse(decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: max-age=abc, immutable")).cacheable)
        // 引号包裹的 max-age 按数值解析
        val quoted = decide("GET", 200, listOf("Content-Type: text/css", "Cache-Control: max-age=\"3600\""))
        assertTrue(quoted.cacheable)
        assertEquals(3600L, quoted.maxAgeSeconds)
        // obs-fold 续行并入前一个头
        val folded = WebAssetCache.decideWebAssetResponseCacheability(
            "GET", 200,
            "HTTP/1.1 200 OK\r\nContent-Type: text/css\r\nCache-Control: public,\r\n max-age=3600\r\n\r\n"
        )
        assertTrue(folded.cacheable)
        assertEquals(3600L, folded.maxAgeSeconds)

        for ((ct, expected) in listOf(
            "text/javascript" to true,
            "application/javascript" to true,
            "application/x-javascript" to true,
            "text/css; charset=UTF-8" to true,
            "font/woff2" to true,
            "image/png" to true,
            "image/svg+xml" to true,
            "application/wasm" to true,
            "text/html" to false,
            "application/json" to false,
            "text/plain" to false,
            "application/octet-stream" to false
        )) {
            assertEquals("content type $ct", expected, WebAssetCache.isWebAssetCacheableContentType(ct))
        }
        assertFalse(decide("GET", 200, listOf("Content-Type: text/html", "Cache-Control: public, max-age=31536000")).cacheable)
        assertFalse(decide("GET", 200, listOf("Cache-Control: public, max-age=31536000")).cacheable)
        // 多个 Content-Type 头：任一不可缓存即拒绝
        assertFalse(
            decide(
                "GET", 200,
                listOf(
                    "Content-Type: text/css",
                    "Content-Type: text/html",
                    "Cache-Control: public, max-age=31536000"
                )
            ).cacheable
        )
    }

    // ---- 响应体长度约束 / 新鲜度 ----

    @Test
    fun `response body length constraint and freshness`() {
        assertEquals(5L, WebAssetCache.responseBodyLengthConstraint(respHead(200, listOf("Content-Length: 5"))))
        assertEquals(
            5L,
            WebAssetCache.responseBodyLengthConstraint(respHead(200, listOf("Content-Length: 5", "Content-Length: 5")))
        )
        assertEquals(
            -2L,
            WebAssetCache.responseBodyLengthConstraint(respHead(200, listOf("Content-Length: 5", "Content-Length: 6")))
        )
        assertEquals(-2L, WebAssetCache.responseBodyLengthConstraint(respHead(200, listOf("Content-Length: 5x"))))
        assertEquals(-1L, WebAssetCache.responseBodyLengthConstraint(respHead(200, emptyList())))
        assertEquals(
            -1L,
            WebAssetCache.responseBodyLengthConstraint(
                respHead(200, listOf("Transfer-Encoding: chunked", "Content-Length: 5"))
            )
        )

        assertTrue(WebAssetCache.isWebAssetCacheFresh(true, 0L, 0L, 999999999999L))
        assertTrue(WebAssetCache.isWebAssetCacheFresh(false, 3600L, 1000L, 1000L + 3599999L))
        assertFalse(WebAssetCache.isWebAssetCacheFresh(false, 3600L, 1000L, 1000L + 3600000L))
        assertFalse(WebAssetCache.isWebAssetCacheFresh(false, 0L, 1000L, 1000L))
    }

    // ---- LRU 淘汰规划 ----

    @Test
    fun `lru eviction planning`() {
        fun meta(key: String, bytes: Long, lastUsed: Long) = WebAssetCacheEntryMeta(key, bytes, lastUsed)

        val fit = WebAssetCache.planWebAssetCacheEviction(
            listOf(meta("a", 10, 1), meta("b", 20, 2)), "c", 30, 100, 50, 10
        )
        assertTrue(fit.allowed)
        assertTrue(fit.evictKeys.isEmpty())

        val total = WebAssetCache.planWebAssetCacheEviction(
            listOf(meta("a", 30, 1), meta("c", 20, 2), meta("b", 30, 3)), "new", 50, 100, 100, 10
        )
        assertTrue(total.allowed)
        assertEquals(listOf("a"), total.evictKeys)

        val count = WebAssetCache.planWebAssetCacheEviction(
            listOf(meta("a", 1, 5), meta("b", 1, 2), meta("c", 1, 9)), "new", 1, 1000, 100, 3
        )
        assertTrue(count.allowed)
        assertEquals(listOf("b"), count.evictKeys)

        val multi = WebAssetCache.planWebAssetCacheEviction(
            listOf(meta("a", 40, 1), meta("b", 40, 2), meta("c", 40, 3)), "new", 60, 100, 100, 10
        )
        assertTrue(multi.allowed)
        assertEquals(listOf("a", "b"), multi.evictKeys)

        val replace = WebAssetCache.planWebAssetCacheEviction(
            listOf(meta("same", 80, 1), meta("other", 10, 2)), "same", 80, 90, 100, 10
        )
        assertTrue(replace.allowed)
        assertTrue(replace.evictKeys.isEmpty())

        val tooBig = WebAssetCache.planWebAssetCacheEviction(emptyList(), "new", 101, 1000, 100, 10)
        assertFalse(tooBig.allowed)
        assertTrue(tooBig.evictKeys.isEmpty())

        val exact = WebAssetCache.planWebAssetCacheEviction(
            listOf(meta("a", 40, 1), meta("b", 40, 2)), "c", 20, 100, 100, 3
        )
        assertTrue(exact.allowed)
        assertTrue(exact.evictKeys.isEmpty())

        assertEquals(32L * 1024 * 1024, WebAssetCache.WEB_ASSET_CACHE_TOTAL_BYTES)
        assertEquals(12L * 1024 * 1024, WebAssetCache.WEB_ASSET_CACHE_ENTRY_BYTES)
        assertEquals(256, WebAssetCache.WEB_ASSET_CACHE_MAX_ENTRIES)
    }

    // ---- 持久化记录 round-trip + 小端布局 ----

    @Test
    fun `record round trip and little endian layout`() {
        val key = "chan-A|/assets/plugins/bundle.js?v=1|gzip, br 中文"
        val keyBytes = key.toByteArray(StandardCharsets.UTF_8)
        val head = jsHead.toByteArray(StandardCharsets.ISO_8859_1)
        val body = ByteArray(257) { ((it * 31 + 7) and 0xff).toByte() }
        val storedAtMs = 1798400000123L
        val maxAgeSeconds = 31536000L
        val raw = WebAssetCache.encodeWebAssetCacheRecord(key, storedAtMs, true, maxAgeSeconds, head, body)
        assertNotNull(raw)
        raw!!
        assertEquals(44 + keyBytes.size + head.size + body.size, raw.size)
        assertEquals(0x44.toByte(), raw[0])
        assertEquals(0x41.toByte(), raw[1])
        assertEquals(0x43.toByte(), raw[2])
        assertEquals(0x31.toByte(), raw[3])
        assertEquals(1.toByte(), raw[4])
        assertEquals(0.toByte(), raw[5])
        assertEquals(0.toByte(), raw[6])
        assertEquals(0.toByte(), raw[7])
        assertEquals((keyBytes.size and 0xff).toByte(), raw[8])
        assertEquals(((keyBytes.size ushr 8) and 0xff).toByte(), raw[9])
        assertEquals((storedAtMs and 0xff).toByte(), raw[12])
        assertEquals(((storedAtMs ushr 32) and 0xff).toByte(), raw[16])
        assertEquals((maxAgeSeconds and 0xff).toByte(), raw[20])
        assertEquals(1.toByte(), raw[28])
        assertEquals(0.toByte(), raw[29])
        assertEquals(0.toByte(), raw[30])
        assertEquals(0.toByte(), raw[31])
        assertEquals((head.size and 0xff).toByte(), raw[32])
        assertEquals((body.size and 0xff).toByte(), raw[36])

        val hash = WebAssetCache.webAssetCacheKeyHash(key)
        assertTrue(Regex("^[0-9a-f]{16}$").matches(hash))
        assertEquals(hash + ".bin", WebAssetCache.webAssetCacheFileName(key))
        val decoded = WebAssetCache.decodeWebAssetCacheRecord(raw, hash)
        assertNotNull(decoded)
        decoded!!
        assertEquals(key, decoded.key)
        assertEquals(storedAtMs, decoded.storedAtMs)
        assertTrue(decoded.immutable)
        assertEquals(maxAgeSeconds, decoded.maxAgeSeconds)
        assertArrayEquals(head, decoded.head)
        assertArrayEquals(body, decoded.body)
        assertEquals(hash, WebAssetCache.webAssetCacheKeyHash(key))
        assertNotEquals(hash, WebAssetCache.webAssetCacheKeyHash("$key" + "x"))
        assertEquals(WebAssetCache.webAssetCacheFileName("a/b?c=1"), WebAssetCache.webAssetCacheFileName("a/b?c=1"))
        assertFalse(WebAssetCache.webAssetCacheFileName("a/b?c=1").contains("/"))
        assertFalse(WebAssetCache.webAssetCacheFileName("a/b?c=1").contains("?"))

        val raw2 = WebAssetCache.encodeWebAssetCacheRecord(
            "chan-B|/a.css|gzip", 123L, false, 3600L, head, ByteArray(0)
        )
        assertNotNull(raw2)
        val dec2 = WebAssetCache.decodeWebAssetCacheRecord(raw2!!, WebAssetCache.webAssetCacheKeyHash("chan-B|/a.css|gzip"))
        assertNotNull(dec2)
        assertFalse(dec2!!.immutable)
        assertEquals(3600L, dec2.maxAgeSeconds)
        assertEquals(0, dec2.body.size)

        assertNull(WebAssetCache.encodeWebAssetCacheRecord("", 0L, true, 1L, head, body))
        assertNull(WebAssetCache.encodeWebAssetCacheRecord("k", -1L, true, 1L, head, body))
        assertNull(WebAssetCache.encodeWebAssetCacheRecord("k", 0L, true, -1L, head, body))

        // 跨端固定向量（与 HarmonyOS webassetcache-plan.ts 同一算法 / 同一布局）
        val vectorKey = "chan-A|/assets/index.js?v=1|gzip, br"
        assertEquals("16899ae988f69eb6", WebAssetCache.webAssetCacheKeyHash(vectorKey))
        assertEquals("16899ae988f69eb6.bin", WebAssetCache.webAssetCacheFileName(vectorKey))
        val vectorHead = "HTTP/1.1 200 OK\r\nContent-Type: text/css\r\n" +
            "Cache-Control: public, max-age=3600\r\n\r\n"
        val vectorRaw = WebAssetCache.encodeWebAssetCacheRecord(
            vectorKey, 1798400000123L, false, 3600L,
            vectorHead.toByteArray(StandardCharsets.ISO_8859_1),
            "body{}".toByteArray(StandardCharsets.UTF_8)
        )!!
        assertEquals(
            "4441433101000000240000007b40feb8a2010000100e0000000000000000000050000000060000006368616e",
            vectorRaw.copyOfRange(0, 44).joinToString("") {
                (it.toInt() and 0xff).toString(16).padStart(2, '0')
            }
        )
        val vectorDecoded = WebAssetCache.decodeWebAssetCacheRecord(vectorRaw, "16899ae988f69eb6")
        assertNotNull(vectorDecoded)
        assertEquals(vectorKey, vectorDecoded!!.key)
        assertEquals("body{}", String(vectorDecoded.body, StandardCharsets.UTF_8))
    }

    // ---- 损坏 / 截断 / 尾随 / 校验 / 文件名 hash 不符矩阵 ----

    @Test
    fun `record corruption matrix returns null without throwing`() {
        val key = "chan-A|/assets/app.js|gzip"
        val head = jsHead.toByteArray(StandardCharsets.ISO_8859_1)
        val body = ByteArray(64) { (it * 7).toByte() }
        val raw = WebAssetCache.encodeWebAssetCacheRecord(key, 1000L, true, 3600L, head, body)!!
        val hash = WebAssetCache.webAssetCacheKeyHash(key)

        val badMagic = raw.copyOf()
        badMagic[0] = (badMagic[0].toInt() xor 0xff).toByte()
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(badMagic, hash))

        val badVersion = raw.copyOf()
        badVersion[4] = 2
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(badVersion, hash))

        assertNull(WebAssetCache.decodeWebAssetCacheRecord(raw.copyOfRange(0, raw.size - 1), hash))
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(raw.copyOfRange(0, 10), hash))
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(ByteArray(0), hash))

        val trailing = ByteArray(raw.size + 1)
        System.arraycopy(raw, 0, trailing, 0, raw.size)
        trailing[raw.size] = 0
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(trailing, hash))

        val badHeadLen = raw.copyOf()
        badHeadLen[32] = ((badHeadLen[32].toInt() + 1) and 0xff).toByte()
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(badHeadLen, hash))

        val badPayload = raw.copyOf()
        badPayload[raw.size - 5] = (badPayload[raw.size - 5].toInt() xor 0x01).toByte()
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(badPayload, hash))

        val badChecksum = raw.copyOf()
        badChecksum[raw.size - 1] = (badChecksum[raw.size - 1].toInt() xor 0x01).toByte()
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(badChecksum, hash))

        assertNull(WebAssetCache.decodeWebAssetCacheRecord(raw, WebAssetCache.webAssetCacheKeyHash("other-key")))
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(raw, ""))

        val badImmutable = raw.copyOf()
        badImmutable[28] = 2
        assertNull(WebAssetCache.decodeWebAssetCacheRecord(badImmutable, hash))

        for (n in listOf(0, 1, 4, 43, 44, 100)) {
            assertNull(WebAssetCache.decodeWebAssetCacheRecord(ByteArray(n) { 0xff.toByte() }, hash))
        }
    }

    // ---- 落盘往返 / 懒加载 / 过期删除 / 替换 ----

    @Test
    fun `disk round trip lazy load expiry and atomic replacement`() {
        withTempDir { dir ->
            val cacheDir = File(dir, "cache")
            val key = "chan-A|/assets/app.js?v=1|gzip"
            val head = jsHeadBytes()
            val body = "console.log('ok')".toByteArray(StandardCharsets.UTF_8)
            val cache = WebAssetCache(storageDir = cacheDir)
            assertTrue(cache.store(key, head, body, 1000L, true, 31536000L))
            val fileName = WebAssetCache.webAssetCacheFileName(key)
            assertFalse("file name must not expose key/path/query", fileName.contains("/") || fileName.contains("?"))
            val file = File(cacheDir, fileName)
            assertTrue(file.isFile)
            assertFalse(File(cacheDir, "$fileName.tmp").exists())
            assertEquals(44 + key.toByteArray(StandardCharsets.UTF_8).size + head.size + body.size, file.length().toInt())
            assertEquals(1L, cache.stats().stores)
            assertEquals((head.size + body.size).toLong(), cache.stats().bytes)

            // 构造不触碰磁盘 / 懒加载：构造后删掉文件，首次 lookup 才读盘 → 未命中。
            val lazy = WebAssetCache(storageDir = cacheDir)
            assertTrue(file.delete())
            assertNull(lazy.lookup(key, 2000L))
            assertTrue(cache.store(key, head, body, 1000L, true, 31536000L))
            assertTrue(file.isFile)

            // 新实例首次 lookup 读盘命中，字段 / 字节一致。
            val cache2 = WebAssetCache(storageDir = cacheDir)
            assertEquals(0L, cache2.stats().hits)
            val hit = cache2.lookup(key, 2000L)
            assertNotNull(hit)
            hit!!
            assertArrayEquals(head, hit.head)
            assertArrayEquals(body, hit.body)
            assertTrue(hit.immutable)
            assertEquals(31536000L, hit.maxAgeSeconds)
            assertEquals(1000L, hit.storedAtMs)
            assertEquals(1L, cache2.stats().hits)
            assertEquals((head.size + body.size).toLong(), cache2.stats().bytes)

            // 同 key 替换：覆盖磁盘记录且不重复计字节。
            val body2 = "console.log('v2')".toByteArray(StandardCharsets.UTF_8)
            assertTrue(cache2.store(key, head, body2, 3000L, true, 31536000L))
            assertEquals(1L, cache2.stats().stores)
            assertEquals((head.size + body2.size).toLong(), cache2.stats().bytes)
            assertFalse(File(cacheDir, "$fileName.tmp").exists())
            val cache3 = WebAssetCache(storageDir = cacheDir)
            val replaced = cache3.lookup(key, 4000L)
            assertNotNull(replaced)
            assertArrayEquals(body2, replaced!!.body)
            assertEquals(3000L, replaced.storedAtMs)
        }
    }

    @Test
    fun `expired entry lookup deletes memory and disk file`() {
        withTempDir { dir ->
            val cacheDir = File(dir, "cache")
            val key = "chan-A|/assets/app.css|gzip"
            val cache = WebAssetCache(storageDir = cacheDir)
            val head = jsHeadBytes()
            val body = "body{}".toByteArray(StandardCharsets.UTF_8)
            assertTrue(cache.store(key, head, body, 1000L, false, 3600L))
            val file = File(cacheDir, WebAssetCache.webAssetCacheFileName(key))
            assertTrue(file.isFile)
            assertNotNull(cache.lookup(key, 1000L + 3599999L))
            assertTrue(file.isFile)
            assertNull(cache.lookup(key, 1000L + 3600000L))
            assertFalse("expired entry must delete disk file", file.exists())
            assertEquals(0L, cache.stats().bytes)
        }
    }

    // ---- 坏文件删除 / 残留 .tmp 删除 / 加载强制上限 ----

    @Test
    fun `corrupt records wrong filename hashes and stale tmp files are deleted on load`() {
        withTempDir { dir ->
            val cacheDir = File(dir, "cache")
            assertTrue(cacheDir.mkdirs())
            val head = jsHeadBytes()
            val body = "ok".toByteArray(StandardCharsets.UTF_8)

            val validKey = "chan-A|/assets/ok.js|gzip"
            val validRaw = WebAssetCache.encodeWebAssetCacheRecord(validKey, 1000L, true, 31536000L, head, body)!!
            val validFile = File(cacheDir, WebAssetCache.webAssetCacheFileName(validKey))
            validFile.writeBytes(validRaw)

            val badKey = "chan-A|/assets/bad.js|gzip"
            val badRaw = WebAssetCache.encodeWebAssetCacheRecord(badKey, 1000L, true, 31536000L, head, body)!!
                .copyOf()
            badRaw[0] = (badRaw[0].toInt() xor 0xff).toByte()
            val badFile = File(cacheDir, WebAssetCache.webAssetCacheFileName(badKey))
            badFile.writeBytes(badRaw)

            // 内容合法但文件名 hash 与 key 不符
            val mismatchFile = File(cacheDir, WebAssetCache.webAssetCacheFileName("chan-A|/assets/other.js|gzip"))
            mismatchFile.writeBytes(validRaw)

            // 任意垃圾 .bin
            val garbageFile = File(cacheDir, "deadbeefdeadbeef.bin")
            garbageFile.writeBytes(byteArrayOf(1, 2, 3, 4))

            // 残留 .tmp
            val tmpFile = File(cacheDir, "whatever.bin.tmp")
            tmpFile.writeBytes(byteArrayOf(9, 9))

            // 非缓存文件不受影响
            val notes = File(cacheDir, "notes.txt")
            notes.writeText("keep")

            val cache = WebAssetCache(storageDir = cacheDir)
            val hit = cache.lookup(validKey, 2000L)
            assertNotNull(hit)
            assertArrayEquals(body, hit!!.body)
            assertTrue(validFile.isFile)
            assertFalse("bad magic must be deleted", badFile.exists())
            assertFalse("filename hash mismatch must be deleted", mismatchFile.exists())
            assertFalse("garbage .bin must be deleted", garbageFile.exists())
            assertFalse("stale .tmp must be deleted", tmpFile.exists())
            assertTrue("unrelated file must be untouched", notes.isFile)
            assertNull(cache.lookup(badKey, 2000L))
        }
    }

    @Test
    fun `load enforces total entry count and per entry caps by storedAtMs newest prefix`() {
        withTempDir { dir ->
            val head = jsHeadBytes()
            val body = "0123456789".toByteArray(StandardCharsets.UTF_8)
            val entryBytes = (head.size + body.size).toLong()

            fun seed(cacheDir: File, key: String, storedAtMs: Long, bodyBytes: ByteArray = body) {
                val raw = WebAssetCache.encodeWebAssetCacheRecord(key, storedAtMs, true, 31536000L, head, bodyBytes)!!
                File(cacheDir, WebAssetCache.webAssetCacheFileName(key)).writeBytes(raw)
            }

            // 总字节上限：保留 storedAtMs 最新的两条
            val totalDir = File(dir, "total")
            assertTrue(totalDir.mkdirs())
            val kOld = "chan-A|/old.js|gzip"
            val kMid = "chan-A|/mid.js|gzip"
            val kNew = "chan-A|/new.js|gzip"
            seed(totalDir, kOld, 1000L)
            seed(totalDir, kNew, 3000L)
            seed(totalDir, kMid, 2000L)
            val totalCache = WebAssetCache(storageDir = totalDir, totalCapBytes = entryBytes * 2)
            assertNotNull(totalCache.lookup(kNew, 5000L))
            assertEquals(2L * entryBytes, totalCache.stats().bytes)
            assertNotNull(totalCache.lookup(kMid, 5000L))
            assertNull(totalCache.lookup(kOld, 5000L))
            assertFalse(File(totalDir, WebAssetCache.webAssetCacheFileName(kOld)).exists())
            assertTrue(File(totalDir, WebAssetCache.webAssetCacheFileName(kMid)).isFile)
            assertTrue(File(totalDir, WebAssetCache.webAssetCacheFileName(kNew)).isFile)

            // 条目数上限：maxEntries=2 保留最新的两条
            val countDir = File(dir, "count")
            assertTrue(countDir.mkdirs())
            seed(countDir, kOld, 1000L)
            seed(countDir, kNew, 3000L)
            seed(countDir, kMid, 2000L)
            val countCache = WebAssetCache(storageDir = countDir, maxEntries = 2)
            assertNotNull(countCache.lookup(kNew, 5000L))
            assertEquals(2L, countCache.stats().bytes / entryBytes)
            assertNotNull(countCache.lookup(kMid, 5000L))
            assertNull(countCache.lookup(kOld, 5000L))
            assertFalse(File(countDir, WebAssetCache.webAssetCacheFileName(kOld)).exists())

            // 单项上限：超大旧条目在加载时删除
            val perDir = File(dir, "per")
            assertTrue(perDir.mkdirs())
            seed(perDir, kNew, 3000L)
            seed(perDir, kOld, 1000L, ByteArray(body.size + 100) { 1 })
            val perCache = WebAssetCache(storageDir = perDir, perEntryCapBytes = entryBytes)
            assertNotNull(perCache.lookup(kNew, 5000L))
            assertNull(perCache.lookup(kOld, 5000L))
            assertFalse(File(perDir, WebAssetCache.webAssetCacheFileName(kOld)).exists())
        }
    }

    // ---- 内存 LRU / 上限 / 统计 ----

    @Test
    fun `memory lru eviction caps and stats accounting`() {
        val cache = WebAssetCache(totalCapBytes = 30L, perEntryCapBytes = 30L, maxEntries = 3)
        val head = ByteArray(4)
        val body = ByteArray(6)
        assertTrue(cache.store("a", head, body, 1000L, true, 31536000L))
        assertTrue(cache.store("b", head, body, 1000L, true, 31536000L))
        assertTrue(cache.store("c", head, body, 1000L, true, 31536000L))
        assertEquals(30L, cache.stats().bytes)
        // 命中 a → a 成为最近使用，再存 d 应淘汰最久未用的 b
        assertNotNull(cache.lookup("a", 2000L))
        assertTrue(cache.store("d", head, body, 1000L, true, 31536000L))
        assertNull(cache.lookup("b", 2000L))
        assertNotNull(cache.lookup("a", 2000L))
        assertNotNull(cache.lookup("c", 2000L))
        assertNotNull(cache.lookup("d", 2000L))
        assertEquals(30L, cache.stats().bytes)
        assertEquals(4L, cache.stats().stores)
        // 单项超限拒绝且不淘汰
        assertFalse(cache.store("big", ByteArray(20), ByteArray(20), 1000L, true, 31536000L))
        assertFalse(cache.store("", head, body, 1000L, true, 31536000L))
        assertEquals(4L, cache.stats().stores)
        assertEquals(30L, cache.stats().bytes)
        // 同 key 替换不重复计字节，并保存调用方缓冲的独占副本
        val mutableBody = ByteArray(6) { 1 }
        val mutableHead = ByteArray(4) { 2 }
        assertTrue(cache.store("a", mutableHead, mutableBody, 1000L, true, 31536000L))
        mutableHead[0] = 99
        mutableBody[0] = 99
        val replaced = cache.lookup("a", 2000L)
        assertNotNull(replaced)
        assertEquals(2.toByte(), replaced!!.head[0])
        assertEquals(1.toByte(), replaced.body[0])
        assertEquals(30L, cache.stats().bytes)
    }

    @Test
    fun `constructor clamps caps to hard limits and stats exposes only counters and bytes`() {
        val clamped = WebAssetCache(
            totalCapBytes = Long.MAX_VALUE,
            perEntryCapBytes = Long.MAX_VALUE,
            maxEntries = Int.MAX_VALUE
        )
        assertEquals(32L * 1024 * 1024, clamped.totalCapBytes)
        assertEquals(12L * 1024 * 1024, clamped.perEntryCapBytes)
        assertEquals(256, clamped.maxEntries)
        val tightened = WebAssetCache(totalCapBytes = 1000L, perEntryCapBytes = 500L, maxEntries = 3)
        assertEquals(1000L, tightened.totalCapBytes)
        assertEquals(500L, tightened.perEntryCapBytes)
        assertEquals(3, tightened.maxEntries)
        val fieldNames = WebAssetCacheStats::class.java.declaredFields.map { it.name }.toSet()
        assertEquals(setOf("hits", "stores", "bytes"), fieldNames)
    }

    @Test
    fun `clear removes memory and disk records but keeps cumulative counters`() {
        withTempDir { dir ->
            val cacheDir = File(dir, "cache")
            val cache = WebAssetCache(storageDir = cacheDir)
            val head = jsHeadBytes()
            val body = "ok".toByteArray(StandardCharsets.UTF_8)
            val key1 = "chan-A|/a.js|gzip"
            val key2 = "chan-A|/b.js|gzip"
            assertTrue(cache.store(key1, head, body, 1000L, true, 31536000L))
            assertTrue(cache.store(key2, head, body, 1000L, true, 31536000L))
            assertNotNull(cache.lookup(key1, 2000L))
            assertEquals(2L, cache.stats().stores)
            assertEquals(1L, cache.stats().hits)
            assertTrue(cache.stats().bytes > 0L)
            // 目录里额外放一个残留 tmp，clear 一并清掉
            val strayTmp = File(cacheDir, "stray.bin.tmp")
            strayTmp.writeBytes(byteArrayOf(1))
            val notes = File(cacheDir, "notes.txt")
            notes.writeText("keep")
            cache.clear()
            assertNull(cache.lookup(key1, 2000L))
            assertNull(cache.lookup(key2, 2000L))
            assertEquals(0L, cache.stats().bytes)
            assertEquals(2L, cache.stats().stores)
            assertEquals(1L, cache.stats().hits)
            assertFalse(File(cacheDir, WebAssetCache.webAssetCacheFileName(key1)).exists())
            assertFalse(File(cacheDir, WebAssetCache.webAssetCacheFileName(key2)).exists())
            assertFalse(strayTmp.exists())
            assertTrue(notes.isFile)
        }
    }

    // ---- fs 不可用 / 写失败静默降级为内存缓存 ----

    @Test
    fun `unavailable storage directory silently degrades to memory cache`() {
        withTempDir { dir ->
            // 父路径是普通文件 → mkdirs 失败
            val blocker = File(dir, "blocker")
            blocker.writeText("x")
            val badDir = File(blocker, "cache")
            val cache = WebAssetCache(storageDir = badDir)
            val head = jsHeadBytes()
            val body = "ok".toByteArray(StandardCharsets.UTF_8)
            val key = "chan-A|/a.js|gzip"
            assertTrue(cache.store(key, head, body, 1000L, true, 31536000L))
            val hit = cache.lookup(key, 2000L)
            assertNotNull(hit)
            assertArrayEquals(body, hit!!.body)
            assertEquals(1L, cache.stats().stores)
            assertEquals(1L, cache.stats().hits)

            // storageDir 本身是普通文件 → listFiles 失败
            val fileAsDir = File(dir, "not-a-dir")
            fileAsDir.writeText("x")
            val cache2 = WebAssetCache(storageDir = fileAsDir)
            assertTrue(cache2.store(key, head, body, 1000L, true, 31536000L))
            assertNotNull(cache2.lookup(key, 2000L))
            assertEquals(1L, cache2.stats().stores)
        }
    }

    @Test
    fun `disk write failure silently degrades to memory without breaking subsequent stores`() {
        withTempDir { dir ->
            val cacheDir = File(dir, "cache")
            val cache = WebAssetCache(storageDir = cacheDir)
            val head = jsHeadBytes()
            val body = "ok".toByteArray(StandardCharsets.UTF_8)
            val key1 = "chan-A|/a.js|gzip"
            assertTrue(cache.store(key1, head, body, 1000L, true, 31536000L))
            // 用非空目录占住 key2 的最终文件路径，使 rename 失败
            val key2 = "chan-A|/b.js|gzip"
            val blockedFinal = File(cacheDir, WebAssetCache.webAssetCacheFileName(key2))
            assertTrue(blockedFinal.mkdirs())
            File(blockedFinal, "keep").writeText("x")
            assertTrue("memory cache still succeeds", cache.store(key2, head, body, 1000L, true, 31536000L))
            val hit2 = cache.lookup(key2, 2000L)
            assertNotNull(hit2)
            assertArrayEquals(body, hit2!!.body)
            assertFalse(File(cacheDir, WebAssetCache.webAssetCacheFileName(key2) + ".tmp").exists())
            // 写入失败后降级为纯内存：后续 store 仍成功但不落盘
            val key3 = "chan-A|/c.js|gzip"
            assertTrue(cache.store(key3, head, body, 1000L, true, 31536000L))
            assertNotNull(cache.lookup(key3, 2000L))
            assertFalse(File(cacheDir, WebAssetCache.webAssetCacheFileName(key3)).exists())
            assertEquals(3L, cache.stats().stores)
        }
    }
}
