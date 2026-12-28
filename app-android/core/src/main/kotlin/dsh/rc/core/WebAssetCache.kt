/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— Web 隧道回环代理「不可变静态资源」内存 + 磁盘持久化缓存
 * （契约 §5.15.6「不可变静态资源缓存（客户端优化，可选）」，纯 JVM，无 android.* 依赖）。
 *
 * 口径（与 HarmonyOS 端 app/entry/src/main/ets/model/webassetcache-plan.ts / webassetcache.ets 对齐）：
 *  - 缓存 key = 配对 channel（宿主身份）+ 剥前缀后的上游 target（path + query）+ Accept-Encoding；
 *    channel 为空（拿不到真实宿主身份）时不得生成 key（禁用缓存，不拿 port / origin / 随机值兜底）。
 *  - 仅 GET（非 HEAD / 非 ws 升级 / 无请求体）、无 Range、无 Cache-Control no-cache|no-store、
 *    无 Pragma no-cache 的请求允许查 / 存。
 *  - 仅 200、无 Set-Cookie / Set-Cookie2、Cache-Control 含 immutable 或 max-age>=3600 且不含
 *    no-store / no-cache / private / max-age=0、内容类型为 JS / CSS / font / image / wasm
 *    的响应允许存。
 *  - 硬上限：总 32 MiB、单项 12 MiB（head + body）、最多 256 项；LRU 淘汰，插入前先规划淘汰。
 *  - 落盘：`<storageDir>/<16 位小写 hex>.bin`（CRC32(key) 8 hex + DJB2(key) 8 hex），
 *    记录 magic DAC1、version 1、小端定长整数、UTF-8 key、storedAtMs、immutable、maxAgeSeconds、
 *    head、body、payload CRC32；临时文件 + rename 原子替换；坏文件 / 校验失败 / 残留 .tmp 删除。
 *  - 懒加载：构造不触碰文件系统；首次 lookup / store 才读盘。加载时按 storedAtMs 新→旧保留
 *    不超过上限的最近前缀并删除超限文件。
 *  - 任何本地存储错误静默吞掉并降级为内存缓存，绝不向代理路径抛异常。
 *  - 统计只暴露命中 / 存入次数与当前常驻字节数，绝不暴露 key / 路径 / 内容 / URL / 请求头。
 *  - 线程安全：所有公开方法在内部锁下串行；锁内只做本地内存与文件 IO，不做网络 IO。
 */
package dsh.rc.core

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.zip.CRC32

/** 缓存安全统计（只有计数与字节总数，无 key / 内容 / 路径）。 */
data class WebAssetCacheStats(
    val hits: Long,
    val stores: Long,
    val bytes: Long
)

/**
 * 一条缓存记录（head 为未经 Connection 调整的原始上游响应头）。
 * `bytes` = head.size + body.size；`lastUsed` 为进程内 LRU 使用序（每次命中递增）。
 */
data class WebAssetCacheEntry(
    val head: ByteArray,
    val body: ByteArray,
    val bytes: Long,
    val storedAtMs: Long,
    val immutable: Boolean,
    val maxAgeSeconds: Long,
    var lastUsed: Long
)

/** 请求侧缓存分析结果（全部由门禁通过后的上游请求头推导）。 */
data class WebAssetRequestInfo(
    val method: String,
    val target: String,
    val acceptEncoding: String,
    val hasRange: Boolean,
    val noCache: Boolean,
    val eligible: Boolean
)

/** 响应侧缓存判定结果。 */
data class WebAssetResponseDecision(
    val cacheable: Boolean,
    val reason: String,
    val immutable: Boolean,
    val maxAgeSeconds: Long
)

/** LRU 淘汰规划输入（只含 key 与字节 / 使用序，不含内容）。 */
data class WebAssetCacheEntryMeta(
    val key: String,
    val bytes: Long,
    val lastUsed: Long
)

/** LRU 淘汰规划结果。 */
data class WebAssetCacheEvictionPlan(
    val allowed: Boolean,
    val evictKeys: List<String>
)

/** 持久化记录（解码结果）。 */
data class WebAssetCacheRecord(
    val key: String,
    val storedAtMs: Long,
    val immutable: Boolean,
    val maxAgeSeconds: Long,
    val head: ByteArray,
    val body: ByteArray
)

/**
 * 不可变静态资源缓存（内存 + 可选磁盘持久化）。
 *
 * @param storageDir 持久化目录；null = 纯内存（不触碰文件系统）；目录不存在时懒创建
 * @param totalCapBytes 总字节硬上限（只能收紧、不能突破 32 MiB）
 * @param perEntryCapBytes 单项（head + body）字节硬上限（只能收紧、不能突破 12 MiB）
 * @param maxEntries 最大条目数（只能收紧、不能突破 256）
 */
class WebAssetCache(
    val storageDir: File? = null,
    totalCapBytes: Long = 32L * 1024 * 1024,
    perEntryCapBytes: Long = 12L * 1024 * 1024,
    maxEntries: Int = 256
) {
    companion object {
        /** 缓存常驻字节硬上限（32 MiB）。 */
        const val WEB_ASSET_CACHE_TOTAL_BYTES: Long = 32L * 1024 * 1024

        /** 单条缓存（响应头 + 响应体）字节硬上限（12 MiB）。 */
        const val WEB_ASSET_CACHE_ENTRY_BYTES: Long = 12L * 1024 * 1024

        /** 缓存最大条目数。 */
        const val WEB_ASSET_CACHE_MAX_ENTRIES: Int = 256

        private const val CACHE_MAX_RECORD_OVERHEAD_BYTES: Long = 1024L * 1024
        private const val RECORD_MAGIC_0: Byte = 0x44
        private const val RECORD_MAGIC_1: Byte = 0x41
        private const val RECORD_MAGIC_2: Byte = 0x43
        private const val RECORD_MAGIC_3: Byte = 0x31
        private const val RECORD_VERSION: Long = 1L
        private const val RECORD_HEADER_BYTES: Int = 40
        private const val RECORD_CHECKSUM_BYTES: Int = 4
        private const val RECORD_MIN_BYTES: Int = 44
        private const val MAX_SAFE_INTEGER: Long = 9007199254740991L

        private class CacheHeaderLine(val name: String, val lower: String, var value: String)

        /** 解析 HTTP 头块（请求或响应）：首行跳过；obs-fold 续行在允许时并入前一个头。 */
        private fun parseHeadHeaderLines(rawHead: String, allowContinuation: Boolean): List<CacheHeaderLine> {
            val out = ArrayList<CacheHeaderLine>()
            val sep = rawHead.indexOf("\r\n\r\n")
            if (sep < 0) return out
            val lines = rawHead.substring(0, sep).split("\r\n")
            for (i in 1 until lines.size) {
                val line = lines[i]
                if (line.startsWith(" ") || line.startsWith("\t")) {
                    if (allowContinuation && out.isNotEmpty()) {
                        val last = out[out.size - 1]
                        last.value = last.value + " " + line.trim()
                    }
                    continue
                }
                val colon = line.indexOf(':')
                if (colon <= 0) continue
                val name = line.substring(0, colon).trim()
                val value = line.substring(colon + 1).trim()
                out.add(CacheHeaderLine(name, name.lowercase(), value))
            }
            return out
        }

        private fun headerValues(headers: List<CacheHeaderLine>, lowerName: String): List<String> {
            val out = ArrayList<String>()
            for (h in headers) {
                if (h.lower == lowerName) out.add(h.value)
            }
            return out
        }

        /** 逗号分隔指令切分（去空白、转小写、丢弃空项）。 */
        private fun splitCommaTokens(values: List<String>): List<String> {
            val out = ArrayList<String>()
            for (v in values) {
                for (part in v.split(',')) {
                    val t = part.trim().lowercase()
                    if (t.isNotEmpty()) out.add(t)
                }
            }
            return out
        }

        private fun directiveName(token: String): String {
            val eq = token.indexOf('=')
            return (if (eq >= 0) token.substring(0, eq) else token).trim()
        }

        private fun directiveValue(token: String): String {
            val eq = token.indexOf('=')
            if (eq < 0) return ""
            var v = token.substring(eq + 1).trim()
            if (v.length >= 2 && v.startsWith("\"") && v.endsWith("\"")) {
                v = v.substring(1, v.length - 1)
            }
            return v
        }

        private fun requestForbidsCache(headers: List<CacheHeaderLine>): Boolean {
            val cc = splitCommaTokens(headerValues(headers, "cache-control"))
            for (token in cc) {
                val name = directiveName(token)
                if (name == "no-cache" || name == "no-store") return true
            }
            val pragma = splitCommaTokens(headerValues(headers, "pragma"))
            for (token in pragma) {
                if (directiveName(token) == "no-cache") return true
            }
            return false
        }

        /**
         * 分析一条**已通过 gate** 的上游请求头，得出缓存 key 所需字段与请求侧可缓存性。
         * rawHead 为剥离前缀后的 tunnelHead（请求行 target 即上游 target）；target 显式传入以免重复解析。
         */
        fun analyzeWebAssetRequest(
            rawHead: String,
            method: String,
            target: String,
            isWs: Boolean,
            bodyMode: String,
            bodyRemaining: Long
        ): WebAssetRequestInfo {
            val headers = parseHeadHeaderLines(rawHead, false)
            val aeValues = ArrayList<String>()
            for (raw in headerValues(headers, "accept-encoding")) {
                val v = raw.trim()
                if (v.isNotEmpty()) aeValues.add(v)
            }
            val acceptEncoding = aeValues.joinToString(", ")
            val hasRange = headerValues(headers, "range").isNotEmpty()
            val noCache = requestForbidsCache(headers)
            val noBody = bodyMode == "none" || (bodyMode == "length" && bodyRemaining == 0L)
            val eligible = method == "GET" && !isWs && !hasRange && !noCache && noBody && target.startsWith("/")
            return WebAssetRequestInfo(
                method = method,
                target = target,
                acceptEncoding = acceptEncoding,
                hasRange = hasRange,
                noCache = noCache,
                eligible = eligible
            )
        }

        /**
         * 缓存 key：配对 channel（宿主身份）+ 上游 target（path + query）+ Accept-Encoding。
         * 无真实宿主身份（channel 为空）或 target 非法时返回 null（禁用缓存）。
         * 长度前缀避免字段拼接歧义；key 本身绝不写日志 / 统计。
         */
        fun deriveWebAssetCacheKey(hostIdentity: String, target: String, acceptEncoding: String): String? {
            if (hostIdentity.isEmpty()) return null
            if (target.isEmpty() || !target.startsWith("/")) return null
            return "${hostIdentity.length}:$hostIdentity|${target.length}:$target|${acceptEncoding.length}:$acceptEncoding"
        }

        /** 允许缓存的内容类型（JavaScript / CSS / font / image / wasm）。 */
        fun isWebAssetCacheableContentType(value: String): Boolean {
            val semi = value.indexOf(';')
            val type = (if (semi >= 0) value.substring(0, semi) else value).trim().lowercase()
            if (type == "text/javascript" || type == "application/javascript" || type == "application/x-javascript" ||
                type == "text/ecmascript" || type == "application/ecmascript"
            ) {
                return true
            }
            if (type == "text/css") return true
            if (type == "font/woff" || type == "font/woff2" || type == "font/ttf" || type == "font/otf" ||
                type == "font/sfnt" || type == "application/font-woff" || type == "application/font-woff2" ||
                type == "application/x-font-ttf" || type == "application/x-font-otf" ||
                type == "application/vnd.ms-fontobject"
            ) {
                return true
            }
            if (type.startsWith("image/")) return true
            if (type == "application/wasm") return true
            return false
        }

        /**
         * 响应可缓存性判定（请求侧已确认 eligible 后调用）：
         *  - method 必须精确为 GET（HEAD 不存）；
         *  - status 必须精确为 200；
         *  - 无 Set-Cookie / Set-Cookie2；
         *  - Cache-Control 含 immutable 或 max-age>=3600，且不含 no-store / no-cache / private / max-age=0；
         *  - Content-Type 为 JS / CSS / font / image / wasm。
         */
        fun decideWebAssetResponseCacheability(method: String, status: Int, rawHead: String): WebAssetResponseDecision {
            if (method != "GET") {
                return WebAssetResponseDecision(false, "method", false, 0L)
            }
            if (status != 200) {
                return WebAssetResponseDecision(false, "status", false, 0L)
            }
            val headers = parseHeadHeaderLines(rawHead, true)
            if (headerValues(headers, "set-cookie").isNotEmpty() || headerValues(headers, "set-cookie2").isNotEmpty()) {
                return WebAssetResponseDecision(false, "set-cookie", false, 0L)
            }
            val ctValues = headerValues(headers, "content-type")
            if (ctValues.isEmpty()) {
                return WebAssetResponseDecision(false, "content-type", false, 0L)
            }
            for (ct in ctValues) {
                if (!isWebAssetCacheableContentType(ct)) {
                    return WebAssetResponseDecision(false, "content-type", false, 0L)
                }
            }
            val ccTokens = splitCommaTokens(headerValues(headers, "cache-control"))
            var immutable = false
            var maxAgeSeconds = -1L
            var maxAgeZero = false
            var maxAgeInvalid = false
            for (token in ccTokens) {
                val name = directiveName(token)
                if (name == "no-store" || name == "no-cache" || name == "private") {
                    return WebAssetResponseDecision(false, "cache-control-forbidden", false, 0L)
                }
                if (name == "immutable") {
                    immutable = true
                    continue
                }
                if (name == "max-age") {
                    val rawValue = directiveValue(token)
                    if (rawValue.isEmpty() || !rawValue.all { it in '0'..'9' }) {
                        maxAgeInvalid = true
                        continue
                    }
                    val n = rawValue.toLongOrNull()
                    if (n == null || n < 0L || n > MAX_SAFE_INTEGER) {
                        maxAgeInvalid = true
                        continue
                    }
                    if (n == 0L) maxAgeZero = true
                    if (n > maxAgeSeconds) maxAgeSeconds = n
                }
            }
            if (maxAgeInvalid || maxAgeZero) {
                return WebAssetResponseDecision(false, "cache-control-forbidden", false, 0L)
            }
            val freshEnough = immutable || maxAgeSeconds >= 3600L
            if (!freshEnough) {
                return WebAssetResponseDecision(false, "not-fresh-enough", immutable, maxAgeSeconds)
            }
            return WebAssetResponseDecision(true, "", immutable, if (maxAgeSeconds < 0L) 0L else maxAgeSeconds)
        }

        /**
         * 响应体长度约束：
         *  - 有 Transfer-Encoding → -1（不按 CL 校验，body 为原始传输字节）；
         *  - 无 Content-Length → -1（eof 定界）；
         *  - 合法且一致的非负整数 CL → 该长度；
         *  - 非法 / 冲突 CL → -2（不得缓存）。
         */
        fun responseBodyLengthConstraint(rawHead: String): Long {
            val headers = parseHeadHeaderLines(rawHead, true)
            var hasTe = false
            val clValues = ArrayList<String>()
            for (h in headers) {
                if (h.lower == "transfer-encoding") hasTe = true
                if (h.lower == "content-length") {
                    for (part in h.value.split(',')) {
                        val trimmed = part.trim()
                        if (trimmed.isEmpty()) continue
                        if (!trimmed.all { it in '0'..'9' }) return -2L
                        clValues.add(trimmed)
                    }
                }
            }
            if (hasTe) return -1L
            if (clValues.isEmpty()) return -1L
            for (i in 1 until clValues.size) {
                if (clValues[i] != clValues[0]) return -2L
            }
            val n = clValues[0].toLongOrNull() ?: return -2L
            if (n < 0L || n > MAX_SAFE_INTEGER) return -2L
            return n
        }

        /** 条目是否仍在新鲜期内：immutable 视为进程内一直新鲜；否则按 max-age 计算。 */
        fun isWebAssetCacheFresh(immutable: Boolean, maxAgeSeconds: Long, storedAtMs: Long, nowMs: Long): Boolean {
            if (immutable) return true
            if (maxAgeSeconds <= 0L) return false
            if (maxAgeSeconds > Long.MAX_VALUE / 1000L) return true
            return nowMs - storedAtMs < maxAgeSeconds * 1000L
        }

        /**
         * 插入前的 LRU 淘汰规划：总字节 <= totalCap、单项 <= perEntryCap、条目数 <= maxEntries。
         * 返回需要淘汰的 key（按 lastUsed 升序，最久未用先淘汰）；newKey 已存在时按替换处理（不重复计数，
         * 也不会把自己列为淘汰对象）。新条目本身超限时 allowed=false 且不淘汰任何条目。
         */
        fun planWebAssetCacheEviction(
            entries: List<WebAssetCacheEntryMeta>,
            newKey: String,
            newEntryBytes: Long,
            totalCapBytes: Long = WEB_ASSET_CACHE_TOTAL_BYTES,
            perEntryCapBytes: Long = WEB_ASSET_CACHE_ENTRY_BYTES,
            maxEntries: Int = WEB_ASSET_CACHE_MAX_ENTRIES
        ): WebAssetCacheEvictionPlan {
            if (newKey.isEmpty() || newEntryBytes < 0L || newEntryBytes > perEntryCapBytes ||
                newEntryBytes > totalCapBytes || totalCapBytes < 0L || perEntryCapBytes < 0L || maxEntries < 1
            ) {
                return WebAssetCacheEvictionPlan(false, emptyList())
            }
            val candidates = ArrayList<WebAssetCacheEntryMeta>()
            var total = newEntryBytes
            for (e in entries) {
                if (e.key == newKey) continue
                candidates.add(e)
                total += e.bytes
            }
            candidates.sortWith { a, b ->
                val byUsed = a.lastUsed.compareTo(b.lastUsed)
                if (byUsed != 0) byUsed else a.key.compareTo(b.key)
            }
            val evictKeys = ArrayList<String>()
            var count = candidates.size + 1
            var idx = 0
            while ((total > totalCapBytes || count > maxEntries) && idx < candidates.size) {
                val victim = candidates[idx]
                idx += 1
                total -= victim.bytes
                count -= 1
                evictKeys.add(victim.key)
            }
            if (total > totalCapBytes || count > maxEntries) {
                return WebAssetCacheEvictionPlan(false, emptyList())
            }
            return WebAssetCacheEvictionPlan(true, evictKeys)
        }

        private fun writeU32LE(out: ByteArray, off: Int, value: Long) {
            val v = value and 0xFFFFFFFFL
            out[off] = (v and 0xFFL).toByte()
            out[off + 1] = ((v ushr 8) and 0xFFL).toByte()
            out[off + 2] = ((v ushr 16) and 0xFFL).toByte()
            out[off + 3] = ((v ushr 24) and 0xFFL).toByte()
        }

        private fun readU32LE(raw: ByteArray, off: Int): Long {
            return (raw[off].toLong() and 0xFFL) or
                ((raw[off + 1].toLong() and 0xFFL) shl 8) or
                ((raw[off + 2].toLong() and 0xFFL) shl 16) or
                ((raw[off + 3].toLong() and 0xFFL) shl 24)
        }

        private fun writeU64LE(out: ByteArray, off: Int, value: Long) {
            val low = value and 0xFFFFFFFFL
            val high = (value ushr 32) and 0xFFFFFFFFL
            writeU32LE(out, off, low)
            writeU32LE(out, off + 4, high)
        }

        /** 读 u64 小端；超出 JS safe integer（2^53-1）或溢出返回 -1（与参照实现一致）。 */
        private fun readU64LE(raw: ByteArray, off: Int): Long {
            val low = readU32LE(raw, off)
            val high = readU32LE(raw, off + 4)
            if (high > 0x1FFFFFL) return -1L
            return (high shl 32) + low
        }

        private fun crc32(bytes: ByteArray, start: Int, length: Int): Long {
            val crc = CRC32()
            crc.update(bytes, start, length)
            return crc.value and 0xFFFFFFFFL
        }

        private fun crc32(bytes: ByteArray): Long = crc32(bytes, 0, bytes.size)

        private fun djb2(bytes: ByteArray): Long {
            var h = 5381L
            for (b in bytes) {
                h = ((h shl 5) + h + (b.toLong() and 0xFFL)) and 0xFFFFFFFFL
            }
            return h and 0xFFFFFFFFL
        }

        private fun hex8(value: Long): String {
            val s = java.lang.Long.toHexString(value and 0xFFFFFFFFL)
            return s.padStart(8, '0')
        }

        /** key 的稳定文件名 hash：16 位小写 hex（CRC32 + DJB2 两路 32-bit），不含 key / 路径 / query。 */
        fun webAssetCacheKeyHash(key: String): String {
            val bytes = key.toByteArray(StandardCharsets.UTF_8)
            return hex8(crc32(bytes)) + hex8(djb2(bytes))
        }

        /** 稳定文件名：`<16 位 hex hash>.bin`。 */
        fun webAssetCacheFileName(key: String): String = webAssetCacheKeyHash(key) + ".bin"

        /** 严格 UTF-8 解码：非法序列 / 过长编码 / 代理区码点返回 null。 */
        private fun strictUtf8Decode(bytes: ByteArray): String? {
            return try {
                val decoder = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                decoder.decode(ByteBuffer.wrap(bytes)).toString()
            } catch (e: Exception) {
                null
            }
        }

        /**
         * 持久化记录（二进制，所有整数小端）：
         *   0..3    magic 'DAC1'（0x44 0x41 0x43 0x31）
         *   4..7    version u32 = 1
         *   8..11   keyLen u32（UTF-8 字节数）
         *   12..19  storedAtMs u64
         *   20..27  maxAgeSeconds u64
         *   28..31  immutable u32（0/1）
         *   32..35  headLen u32
         *   36..39  bodyLen u32
         *   40..    payload = key 字节 + head 字节 + body 字节
         *   末尾    checksum u32（对 payload 的 CRC32）
         * 总长 = 44 + keyLen + headLen + bodyLen；任何长度不符 / 尾随字节 / 校验不符 / 文件名 hash 不符均拒绝。
         */
        /** 编码一条持久化记录；非法输入（空 key / 负数时间 / 超 u32 长度）返回 null。 */
        fun encodeWebAssetCacheRecord(
            key: String,
            storedAtMs: Long,
            immutable: Boolean,
            maxAgeSeconds: Long,
            head: ByteArray,
            body: ByteArray
        ): ByteArray? {
            if (key.isEmpty()) return null
            if (storedAtMs < 0L || maxAgeSeconds < 0L) return null
            val keyBytes = key.toByteArray(StandardCharsets.UTF_8)
            val keyLen = keyBytes.size
            val headLen = head.size
            val bodyLen = body.size
            val payloadBytes = keyLen.toLong() + headLen.toLong() + bodyLen.toLong()
            if (keyLen.toLong() > 0xFFFFFFFFL || headLen.toLong() > 0xFFFFFFFFL || bodyLen.toLong() > 0xFFFFFFFFL) {
                return null
            }
            val total = RECORD_HEADER_BYTES.toLong() + RECORD_CHECKSUM_BYTES.toLong() + payloadBytes
            if (total > Int.MAX_VALUE.toLong()) return null
            val out = ByteArray(total.toInt())
            out[0] = RECORD_MAGIC_0
            out[1] = RECORD_MAGIC_1
            out[2] = RECORD_MAGIC_2
            out[3] = RECORD_MAGIC_3
            writeU32LE(out, 4, RECORD_VERSION)
            writeU32LE(out, 8, keyLen.toLong())
            writeU64LE(out, 12, storedAtMs)
            writeU64LE(out, 20, maxAgeSeconds)
            writeU32LE(out, 28, if (immutable) 1L else 0L)
            writeU32LE(out, 32, headLen.toLong())
            writeU32LE(out, 36, bodyLen.toLong())
            var off = RECORD_HEADER_BYTES
            System.arraycopy(keyBytes, 0, out, off, keyLen)
            off += keyLen
            System.arraycopy(head, 0, out, off, headLen)
            off += headLen
            System.arraycopy(body, 0, out, off, bodyLen)
            off += bodyLen
            val checksum = crc32(out, RECORD_HEADER_BYTES, payloadBytes.toInt())
            writeU32LE(out, off, checksum)
            return out
        }

        /**
         * 解码持久化记录：magic / version / 长度 / 尾随字节 / checksum / 文件名 hash（expectedKeyHash）
         * 任一不符返回 null。不抛异常；非法 UTF-8 key 也返回 null。
         */
        fun decodeWebAssetCacheRecord(raw: ByteArray, expectedKeyHash: String): WebAssetCacheRecord? {
            if (raw.size < RECORD_MIN_BYTES) return null
            if (raw[0] != RECORD_MAGIC_0 || raw[1] != RECORD_MAGIC_1 ||
                raw[2] != RECORD_MAGIC_2 || raw[3] != RECORD_MAGIC_3
            ) {
                return null
            }
            if (readU32LE(raw, 4) != RECORD_VERSION) return null
            val keyLen = readU32LE(raw, 8)
            val storedAtMs = readU64LE(raw, 12)
            val maxAgeSeconds = readU64LE(raw, 20)
            val immutableRaw = readU32LE(raw, 28)
            val headLen = readU32LE(raw, 32)
            val bodyLen = readU32LE(raw, 36)
            if (keyLen == 0L || storedAtMs < 0L || maxAgeSeconds < 0L) return null
            if (immutableRaw != 0L && immutableRaw != 1L) return null
            val payloadBytes = keyLen + headLen + bodyLen
            val total = RECORD_HEADER_BYTES.toLong() + RECORD_CHECKSUM_BYTES.toLong() + payloadBytes
            if (total != raw.size.toLong()) return null
            if (payloadBytes > Int.MAX_VALUE.toLong()) return null
            val checksumOff = RECORD_HEADER_BYTES + payloadBytes.toInt()
            val storedChecksum = readU32LE(raw, checksumOff)
            val computedChecksum = crc32(raw, RECORD_HEADER_BYTES, payloadBytes.toInt())
            if (storedChecksum != computedChecksum) return null
            val keyStart = RECORD_HEADER_BYTES
            val keyEnd = keyStart + keyLen.toInt()
            val key = strictUtf8Decode(raw.copyOfRange(keyStart, keyEnd)) ?: return null
            if (key.isEmpty()) return null
            if (expectedKeyHash.isEmpty()) return null
            if (webAssetCacheKeyHash(key) != expectedKeyHash) return null
            val headStart = keyEnd
            val bodyStart = headStart + headLen.toInt()
            val bodyEnd = bodyStart + bodyLen.toInt()
            val head = raw.copyOfRange(headStart, bodyStart)
            val body = raw.copyOfRange(bodyStart, bodyEnd)
            return WebAssetCacheRecord(
                key = key,
                storedAtMs = storedAtMs,
                immutable = immutableRaw == 1L,
                maxAgeSeconds = maxAgeSeconds,
                head = head,
                body = body
            )
        }
    }

    /** 实际生效的硬上限（只能收紧、不能突破默认硬上限）。 */
    val totalCapBytes: Long
    val perEntryCapBytes: Long
    val maxEntries: Int

    init {
        this.totalCapBytes = if (totalCapBytes > 0L && totalCapBytes <= WEB_ASSET_CACHE_TOTAL_BYTES) {
            totalCapBytes
        } else {
            WEB_ASSET_CACHE_TOTAL_BYTES
        }
        this.perEntryCapBytes = if (perEntryCapBytes > 0L && perEntryCapBytes <= WEB_ASSET_CACHE_ENTRY_BYTES) {
            perEntryCapBytes
        } else {
            WEB_ASSET_CACHE_ENTRY_BYTES
        }
        this.maxEntries = if (maxEntries > 0 && maxEntries <= WEB_ASSET_CACHE_MAX_ENTRIES) {
            maxEntries
        } else {
            WEB_ASSET_CACHE_MAX_ENTRIES
        }
    }

    private val lock = Any()
    private val entries = LinkedHashMap<String, WebAssetCacheEntry>()
    private var totalBytes = 0L
    private var hitCount = 0L
    private var storeCount = 0L
    private var clock = 0L
    private var loadAttempted = false
    /** fs 初始化 / 写入失败后置位：后续跳过磁盘操作，降级纯内存。 */
    private var diskDisabled = false

    private class LoadedRecord(
        val record: WebAssetCacheRecord,
        val fileName: String,
        val entryBytes: Long
    )

    /**
     * 懒加载：仅首次使用（lookup / store）调用；storageDir 为 null 时直接返回（纯内存）。
     * 读取全部合法记录，校验失败 / 损坏文件 best-effort 删除；残留 .tmp 删除；按 storedAtMs（新→旧）
     * 保留不超过 totalCapBytes / maxEntries 的最近前缀，超限文件删除；重建内存 Map。
     * 任何 fs 错误吞掉并置 diskDisabled，不抛出。
     */
    private fun ensureLoadedLocked() {
        if (loadAttempted) return
        val dir = storageDir ?: return
        loadAttempted = true
        if (diskDisabled) return
        try {
            if (!dir.exists() && !dir.mkdirs()) {
                diskDisabled = true
                return
            }
        } catch (e: Exception) {
            diskDisabled = true
            return
        }
        val names: List<String> = try {
            val files = dir.listFiles()
            if (files == null) {
                diskDisabled = true
                return
            }
            files.map { it.name }
        } catch (e: Exception) {
            diskDisabled = true
            return
        }
        val loaded = ArrayList<LoadedRecord>()
        val maxRecordBytes = perEntryCapBytes + CACHE_MAX_RECORD_OVERHEAD_BYTES
        for (name in names) {
            val fullPath = File(dir, name)
            if (name.endsWith(".tmp")) {
                unlinkBestEffort(fullPath)
                continue
            }
            if (!name.endsWith(".bin")) continue
            val expectedHash = name.substring(0, name.length - 4)
            val raw = readFileBytes(fullPath, maxRecordBytes)
            if (raw == null) {
                unlinkBestEffort(fullPath)
                continue
            }
            val record = decodeWebAssetCacheRecord(raw, expectedHash)
            if (record == null) {
                unlinkBestEffort(fullPath)
                continue
            }
            val entryBytes = record.head.size.toLong() + record.body.size.toLong()
            if (entryBytes > perEntryCapBytes || entryBytes > totalCapBytes) {
                unlinkBestEffort(fullPath)
                continue
            }
            loaded.add(LoadedRecord(record, name, entryBytes))
        }
        loaded.sortWith { a, b ->
            val byStored = b.record.storedAtMs.compareTo(a.record.storedAtMs)
            if (byStored != 0) byStored else a.fileName.compareTo(b.fileName)
        }
        val kept = ArrayList<LoadedRecord>()
        var total = 0L
        var evicting = false
        for (item in loaded) {
            if (!evicting && kept.size < maxEntries && total + item.entryBytes <= totalCapBytes) {
                kept.add(item)
                total += item.entryBytes
            } else {
                evicting = true
                unlinkBestEffort(File(dir, item.fileName))
            }
        }
        // 重建内存 Map（按 storedAtMs 升序分配 LRU 序，最新最大）。
        entries.clear()
        totalBytes = 0L
        clock = 0L
        kept.sortWith { a, b ->
            val byStored = a.record.storedAtMs.compareTo(b.record.storedAtMs)
            if (byStored != 0) byStored else a.fileName.compareTo(b.fileName)
        }
        for (item in kept) {
            clock += 1
            val entry = WebAssetCacheEntry(
                head = item.record.head,
                body = item.record.body,
                bytes = item.entryBytes,
                storedAtMs = item.record.storedAtMs,
                immutable = item.record.immutable,
                maxAgeSeconds = item.record.maxAgeSeconds,
                lastUsed = clock
            )
            val previous = entries.put(item.record.key, entry)
            if (previous != null) totalBytes = maxOf(0L, totalBytes - previous.bytes)
            totalBytes += item.entryBytes
        }
    }

    /**
     * 查缓存：未命中 / 已过期返回 null；命中更新 LRU 使用序并计一次 hits。
     * 过期条目同时从内存与磁盘删除。
     */
    fun lookup(key: String, nowMs: Long): WebAssetCacheEntry? {
        synchronized(lock) {
            ensureLoadedLocked()
            val entry = entries[key] ?: return null
            if (!isWebAssetCacheFresh(entry.immutable, entry.maxAgeSeconds, entry.storedAtMs, nowMs)) {
                entries.remove(key)
                totalBytes = maxOf(0L, totalBytes - entry.bytes)
                deleteDiskEntryLocked(key)
                return null
            }
            clock += 1
            entry.lastUsed = clock
            hitCount += 1
            return entry
        }
    }

    /**
     * 存缓存：按纯规划先淘汰 LRU 再插入；成功写入内存后尝试原子落盘（失败静默降级内存）。
     * 返回 false 表示 key 非法 / 超单项上限 / 规划不允许；磁盘失败仍返回 true（内存已缓存）。
     */
    fun store(
        key: String,
        head: ByteArray,
        body: ByteArray,
        storedAtMs: Long,
        immutable: Boolean,
        maxAgeSeconds: Long
    ): Boolean {
        synchronized(lock) {
            if (key.isEmpty()) return false
            ensureLoadedLocked()
            val entryBytes = head.size.toLong() + body.size.toLong()
            if (entryBytes > perEntryCapBytes || entryBytes > totalCapBytes) return false
            val metas = ArrayList<WebAssetCacheEntryMeta>(entries.size)
            for ((entryKey, entry) in entries) {
                metas.add(WebAssetCacheEntryMeta(entryKey, entry.bytes, entry.lastUsed))
            }
            val plan = planWebAssetCacheEviction(
                metas, key, entryBytes, totalCapBytes, perEntryCapBytes, maxEntries
            )
            if (!plan.allowed) return false
            for (victimKey in plan.evictKeys) {
                val victim = entries.remove(victimKey)
                if (victim != null) {
                    totalBytes = maxOf(0L, totalBytes - victim.bytes)
                    deleteDiskEntryLocked(victimKey)
                }
            }
            val previous = entries.remove(key)
            if (previous != null) totalBytes = maxOf(0L, totalBytes - previous.bytes)
            // 独占副本：调用方的临时缓冲后续可被回收 / 复用，缓存内容不得随之改变。
            val headCopy = head.copyOf()
            val bodyCopy = body.copyOf()
            clock += 1
            val entry = WebAssetCacheEntry(
                head = headCopy,
                body = bodyCopy,
                bytes = entryBytes,
                storedAtMs = storedAtMs,
                immutable = immutable,
                maxAgeSeconds = maxAgeSeconds,
                lastUsed = clock
            )
            entries[key] = entry
            totalBytes += entryBytes
            storeCount += 1
            val dir = storageDir
            if (dir != null && !diskDisabled) {
                val record = encodeWebAssetCacheRecord(key, storedAtMs, immutable, maxAgeSeconds, headCopy, bodyCopy)
                if (record != null) {
                    val fileName = webAssetCacheFileName(key)
                    val finalFile = File(dir, fileName)
                    val tmpFile = File(dir, fileName + ".tmp")
                    if (!writeFileAtomicLocked(finalFile, tmpFile, record)) {
                        diskDisabled = true
                    }
                }
            }
            return true
        }
    }

    private fun deleteDiskEntryLocked(key: String) {
        val dir = storageDir ?: return
        unlinkBestEffort(File(dir, webAssetCacheFileName(key)))
    }

    private fun unlinkBestEffort(file: File) {
        try {
            file.delete()
        } catch (e: Exception) {
            // 文件不存在 / 权限 / IO 错误：best-effort，忽略。
        }
    }

    /** 原子写文件：写 tmpPath → close → rename(tmpPath, finalPath)。失败返回 false。 */
    private fun writeFileAtomicLocked(finalFile: File, tmpFile: File, bytes: ByteArray): Boolean {
        var writtenOk = false
        try {
            FileOutputStream(tmpFile, false).use { out ->
                out.write(bytes)
                out.flush()
            }
            writtenOk = true
        } catch (e: Exception) {
            writtenOk = false
        }
        if (!writtenOk) {
            unlinkBestEffort(tmpFile)
            return false
        }
        var moved = false
        try {
            Files.move(
                tmpFile.toPath(),
                finalFile.toPath(),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING
            )
            moved = true
        } catch (e: Exception) {
            try {
                Files.move(tmpFile.toPath(), finalFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
                moved = true
            } catch (e2: Exception) {
                moved = false
            }
        }
        if (!moved) {
            unlinkBestEffort(tmpFile)
            return false
        }
        return true
    }

    /** 顺序读满整个文件（size 来自 length；超出 maxBytes / 读不完整返回 null，不抛异常）。 */
    private fun readFileBytes(file: File, maxBytes: Long): ByteArray? {
        return try {
            if (!file.isFile) return null
            val size = file.length()
            if (size <= 0L || size > maxBytes || size > Int.MAX_VALUE.toLong()) return null
            val out = ByteArray(size.toInt())
            FileInputStream(file).use { input ->
                var read = 0
                while (read < out.size) {
                    val n = input.read(out, read, out.size - read)
                    if (n <= 0) return null
                    read += n
                }
                if (input.read() != -1) return null
            }
            out
        } catch (e: Exception) {
            null
        }
    }

    /** 清空全部缓存并归零常驻字节（命中 / 存入累计计数保留）；同时删除磁盘记录与残留 .tmp。 */
    fun clear() {
        synchronized(lock) {
            val keys = entries.keys.toList()
            for (key in keys) deleteDiskEntryLocked(key)
            entries.clear()
            totalBytes = 0L
            val dir = storageDir
            if (dir != null && !diskDisabled) {
                try {
                    val files = dir.listFiles()
                    if (files != null) {
                        for (f in files) {
                            if (f.name.endsWith(".bin") || f.name.endsWith(".tmp")) unlinkBestEffort(f)
                        }
                    }
                } catch (e: Exception) {
                    // 目录不可用 / 不存在：忽略。
                }
            }
        }
    }

    fun stats(): WebAssetCacheStats = synchronized(lock) {
        WebAssetCacheStats(hits = hitCount, stores = storeCount, bytes = totalBytes)
    }
}
