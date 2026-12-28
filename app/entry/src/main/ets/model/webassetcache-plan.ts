/*
 * Copyright (c) 2026 dukedsh.
 * Web 隧道回环代理「不可变静态资源」内存缓存纯规划逻辑（2026-12-28）。
 *
 * 本文件是**纯 TypeScript**（不依赖 @kit.* / 平台 API），同时被：
 *  - entry/src/main/ets/model/webassetcache.ets（ArkTS 状态封装）
 *  - entry/src/main/ets/model/loopbackproxy.ets（请求/响应判定）
 *  - app/web-tunnel-contract-test.mjs（Node 单元测试）
 * 引用。
 *
 * 口径：
 *  - 缓存 key = 配对 channel（宿主身份）+ 剥前缀后的上游 target（path + query）+ Accept-Encoding；
 *    channel 为空（拿不到真实宿主身份）时不得生成 key（禁用缓存，不拿 port/origin/随机值兜底）。
 *  - 仅 GET（非 HEAD/ws/带请求体）、无 Range、无 Cache-Control no-cache/no-store、无 Pragma no-cache
 *    的请求允许查/存。
 *  - 仅 200、无 Set-Cookie/Set-Cookie2、Cache-Control 含 immutable 或 max-age>=3600 且不含
 *    no-store/no-cache/private/max-age=0、内容类型为 JS/CSS/font/image/wasm 的响应允许存。
 *  - 硬上限：总 32MiB、单项 12MiB（head+body）、最多 256 项；LRU 淘汰，插入前先规划淘汰。
 */

/** 缓存常驻字节硬上限（32 MiB）。 */
export const WEB_ASSET_CACHE_TOTAL_BYTES: number = 32 * 1024 * 1024;
/** 单条缓存（响应头 + 响应体）字节硬上限（12 MiB）。 */
export const WEB_ASSET_CACHE_ENTRY_BYTES: number = 12 * 1024 * 1024;
/** 缓存最大条目数。 */
export const WEB_ASSET_CACHE_MAX_ENTRIES: number = 256;

/** 请求侧缓存分析结果（全部由门禁通过后的上游请求头推导）。 */
export interface WebAssetRequestInfo {
  method: string;
  target: string;
  acceptEncoding: string;
  hasRange: boolean;
  noCache: boolean;
  eligible: boolean;
}

/** 响应侧缓存判定结果。 */
export interface WebAssetResponseDecision {
  cacheable: boolean;
  reason: string;
  immutable: boolean;
  maxAgeSeconds: number;
}

/** 一条缓存记录（head 为未经 Connection 调整的原始上游响应头）。 */
export interface WebAssetCacheEntry {
  head: Uint8Array;
  body: Uint8Array;
  bytes: number;
  storedAtMs: number;
  immutable: boolean;
  maxAgeSeconds: number;
  lastUsed: number;
}

/** LRU 淘汰规划输入（只含 key 与字节/使用序，不含内容）。 */
export interface WebAssetCacheEntryMeta {
  key: string;
  bytes: number;
  lastUsed: number;
}

/** LRU 淘汰规划结果。 */
export interface WebAssetCacheEvictionPlan {
  allowed: boolean;
  evictKeys: string[];
}

interface CacheHeaderLine {
  name: string;
  lower: string;
  value: string;
}

/** 解析 HTTP 头块（请求或响应）：首行跳过；obs-fold 续行在允许时并入前一个头。 */
function parseHeadHeaderLines(rawHead: string, allowContinuation: boolean): CacheHeaderLine[] {
  const out: CacheHeaderLine[] = [];
  if (typeof rawHead !== 'string') {
    return out;
  }
  const sep: number = rawHead.indexOf('\r\n\r\n');
  if (sep < 0) {
    return out;
  }
  const lines: string[] = rawHead.substring(0, sep).split('\r\n');
  for (let i: number = 1; i < lines.length; i++) {
    const line: string = lines[i];
    if (line.startsWith(' ') || line.startsWith('\t')) {
      if (allowContinuation && out.length > 0) {
        const last: CacheHeaderLine = out[out.length - 1];
        last.value = last.value + ' ' + line.trim();
      }
      continue;
    }
    const colon: number = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const name: string = line.substring(0, colon).trim();
    const value: string = line.substring(colon + 1).trim();
    out.push({
      name: name,
      lower: name.toLowerCase(),
      value: value
    });
  }
  return out;
}

function headerValues(headers: CacheHeaderLine[], lowerName: string): string[] {
  const out: string[] = [];
  for (let i: number = 0; i < headers.length; i++) {
    if (headers[i].lower === lowerName) {
      out.push(headers[i].value);
    }
  }
  return out;
}

/** 逗号分隔指令切分（去空白、转小写、丢弃空项）。 */
function splitCommaTokens(values: string[]): string[] {
  const out: string[] = [];
  for (let i: number = 0; i < values.length; i++) {
    const parts: string[] = values[i].split(',');
    for (let k: number = 0; k < parts.length; k++) {
      const t: string = parts[k].trim().toLowerCase();
      if (t.length > 0) {
        out.push(t);
      }
    }
  }
  return out;
}

function directiveName(token: string): string {
  const eq: number = token.indexOf('=');
  return (eq >= 0 ? token.substring(0, eq) : token).trim();
}

function directiveValue(token: string): string {
  const eq: number = token.indexOf('=');
  if (eq < 0) {
    return '';
  }
  let v: string = token.substring(eq + 1).trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    v = v.substring(1, v.length - 1);
  }
  return v;
}

function requestForbidsCache(headers: CacheHeaderLine[]): boolean {
  const cc: string[] = splitCommaTokens(headerValues(headers, 'cache-control'));
  for (let i: number = 0; i < cc.length; i++) {
    const name: string = directiveName(cc[i]);
    if (name === 'no-cache' || name === 'no-store') {
      return true;
    }
  }
  const pragma: string[] = splitCommaTokens(headerValues(headers, 'pragma'));
  for (let i: number = 0; i < pragma.length; i++) {
    if (directiveName(pragma[i]) === 'no-cache') {
      return true;
    }
  }
  return false;
}

/**
 * 分析一条**已通过 gate** 的上游请求头，得出缓存 key 所需字段与请求侧可缓存性。
 * rawHead 为剥离前缀后的 tunnelHead（请求行 target 即上游 target）；target 显式传入以免重复解析。
 */
export function analyzeWebAssetRequest(rawHead: string, method: string, target: string, isWs: boolean,
  bodyMode: string, bodyRemaining: number): WebAssetRequestInfo {
  const headers: CacheHeaderLine[] = parseHeadHeaderLines(rawHead, false);
  const aeValues: string[] = [];
  const rawAe: string[] = headerValues(headers, 'accept-encoding');
  for (let i: number = 0; i < rawAe.length; i++) {
    const v: string = rawAe[i].trim();
    if (v.length > 0) {
      aeValues.push(v);
    }
  }
  const acceptEncoding: string = aeValues.join(', ');
  const hasRange: boolean = headerValues(headers, 'range').length > 0;
  const noCache: boolean = requestForbidsCache(headers);
  const noBody: boolean = bodyMode === 'none' || (bodyMode === 'length' && bodyRemaining === 0);
  const eligible: boolean = method === 'GET' && !isWs && !hasRange && !noCache && noBody &&
    typeof target === 'string' && target.startsWith('/');
  return {
    method: method,
    target: target,
    acceptEncoding: acceptEncoding,
    hasRange: hasRange,
    noCache: noCache,
    eligible: eligible
  };
}

/**
 * 缓存 key：配对 channel（宿主身份）+ 上游 target（path + query）+ Accept-Encoding。
 * 无真实宿主身份（channel 为空）或 target 非法时返回 null（禁用缓存）。
 * 长度前缀避免字段拼接歧义；key 本身绝不写日志/统计。
 */
export function deriveWebAssetCacheKey(hostIdentity: string, target: string, acceptEncoding: string): string | null {
  if (typeof hostIdentity !== 'string' || hostIdentity.length === 0) {
    return null;
  }
  if (typeof target !== 'string' || target.length === 0 || !target.startsWith('/')) {
    return null;
  }
  const ae: string = typeof acceptEncoding === 'string' ? acceptEncoding : '';
  return hostIdentity.length.toString() + ':' + hostIdentity + '|' + target.length.toString() + ':' + target +
    '|' + ae.length.toString() + ':' + ae;
}

/** 允许缓存的内容类型（JavaScript / CSS / font / image / wasm）。 */
export function isWebAssetCacheableContentType(value: string): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const semi: number = value.indexOf(';');
  const type: string = (semi >= 0 ? value.substring(0, semi) : value).trim().toLowerCase();
  if (type === 'text/javascript' || type === 'application/javascript' || type === 'application/x-javascript' ||
    type === 'text/ecmascript' || type === 'application/ecmascript') {
    return true;
  }
  if (type === 'text/css') {
    return true;
  }
  if (type === 'font/woff' || type === 'font/woff2' || type === 'font/ttf' || type === 'font/otf' ||
    type === 'font/sfnt' || type === 'application/font-woff' || type === 'application/font-woff2' ||
    type === 'application/x-font-ttf' || type === 'application/x-font-otf' ||
    type === 'application/vnd.ms-fontobject') {
    return true;
  }
  if (type.startsWith('image/')) {
    return true;
  }
  if (type === 'application/wasm') {
    return true;
  }
  return false;
}

/**
 * 响应可缓存性判定（请求侧已确认 eligible 后调用）：
 *  - method 必须精确为 GET（HEAD 不存）；
 *  - status 必须精确为 200；
 *  - 无 Set-Cookie / Set-Cookie2；
 *  - Cache-Control 含 immutable 或 max-age>=3600，且不含 no-store/no-cache/private/max-age=0；
 *  - Content-Type 为 JS/CSS/font/image/wasm。
 */
export function decideWebAssetResponseCacheability(method: string, status: number,
  rawHead: string): WebAssetResponseDecision {
  if (method !== 'GET') {
    return { cacheable: false, reason: 'method', immutable: false, maxAgeSeconds: 0 };
  }
  if (status !== 200) {
    return { cacheable: false, reason: 'status', immutable: false, maxAgeSeconds: 0 };
  }
  const headers: CacheHeaderLine[] = parseHeadHeaderLines(rawHead, true);
  if (headerValues(headers, 'set-cookie').length > 0 || headerValues(headers, 'set-cookie2').length > 0) {
    return { cacheable: false, reason: 'set-cookie', immutable: false, maxAgeSeconds: 0 };
  }
  const ctValues: string[] = headerValues(headers, 'content-type');
  if (ctValues.length === 0) {
    return { cacheable: false, reason: 'content-type', immutable: false, maxAgeSeconds: 0 };
  }
  for (let i: number = 0; i < ctValues.length; i++) {
    if (!isWebAssetCacheableContentType(ctValues[i])) {
      return { cacheable: false, reason: 'content-type', immutable: false, maxAgeSeconds: 0 };
    }
  }
  const ccTokens: string[] = splitCommaTokens(headerValues(headers, 'cache-control'));
  let immutable: boolean = false;
  let maxAgeSeconds: number = -1;
  let maxAgeZero: boolean = false;
  let maxAgeInvalid: boolean = false;
  for (let i: number = 0; i < ccTokens.length; i++) {
    const token: string = ccTokens[i];
    const name: string = directiveName(token);
    if (name === 'no-store' || name === 'no-cache' || name === 'private') {
      return { cacheable: false, reason: 'cache-control-forbidden', immutable: false, maxAgeSeconds: 0 };
    }
    if (name === 'immutable') {
      immutable = true;
      continue;
    }
    if (name === 'max-age') {
      const rawValue: string = directiveValue(token);
      if (!/^\d+$/.test(rawValue)) {
        maxAgeInvalid = true;
        continue;
      }
      const n: number = Number(rawValue);
      if (!Number.isSafeInteger(n) || n < 0) {
        maxAgeInvalid = true;
        continue;
      }
      if (n === 0) {
        maxAgeZero = true;
      }
      if (n > maxAgeSeconds) {
        maxAgeSeconds = n;
      }
    }
  }
  if (maxAgeInvalid || maxAgeZero) {
    return { cacheable: false, reason: 'cache-control-forbidden', immutable: false, maxAgeSeconds: 0 };
  }
  const freshEnough: boolean = immutable || maxAgeSeconds >= 3600;
  if (!freshEnough) {
    return { cacheable: false, reason: 'not-fresh-enough', immutable: immutable, maxAgeSeconds: maxAgeSeconds };
  }
  return {
    cacheable: true,
    reason: '',
    immutable: immutable,
    maxAgeSeconds: maxAgeSeconds < 0 ? 0 : maxAgeSeconds
  };
}

/**
 * 响应体长度约束：
 *  - 有 Transfer-Encoding → -1（不按 CL 校验，body 为原始传输字节）；
 *  - 无 Content-Length → -1（eof 定界）；
 *  - 合法且一致的非负整数 CL → 该长度；
 *  - 非法/冲突 CL → -2（不得缓存）。
 */
export function responseBodyLengthConstraint(rawHead: string): number {
  const headers: CacheHeaderLine[] = parseHeadHeaderLines(rawHead, true);
  let hasTe: boolean = false;
  const clValues: string[] = [];
  for (let i: number = 0; i < headers.length; i++) {
    const h: CacheHeaderLine = headers[i];
    if (h.lower === 'transfer-encoding') {
      hasTe = true;
    }
    if (h.lower === 'content-length') {
      const parts: string[] = h.value.split(',');
      for (let k: number = 0; k < parts.length; k++) {
        const trimmed: string = parts[k].trim();
        if (trimmed.length === 0) {
          continue;
        }
        if (!/^\d+$/.test(trimmed)) {
          return -2;
        }
        clValues.push(trimmed);
      }
    }
  }
  if (hasTe) {
    return -1;
  }
  if (clValues.length === 0) {
    return -1;
  }
  for (let i: number = 1; i < clValues.length; i++) {
    if (clValues[i] !== clValues[0]) {
      return -2;
    }
  }
  const n: number = Number(clValues[0]);
  if (!Number.isSafeInteger(n) || n < 0) {
    return -2;
  }
  return n;
}

/** 条目是否仍在新鲜期内：immutable 视为进程内一直新鲜；否则按 max-age 计算。 */
export function isWebAssetCacheFresh(immutable: boolean, maxAgeSeconds: number, storedAtMs: number,
  nowMs: number): boolean {
  if (immutable) {
    return true;
  }
  if (!(maxAgeSeconds > 0)) {
    return false;
  }
  return nowMs - storedAtMs < maxAgeSeconds * 1000;
}

/**
 * 插入前的 LRU 淘汰规划：总字节 <= totalCap、单项 <= perEntryCap、条目数 <= maxEntries。
 * 返回需要淘汰的 key（按 lastUsed 升序，最久未用先淘汰）；newKey 已存在时按替换处理（不重复计数，
 * 也不会把自己列为淘汰对象）。新条目本身超限时 allowed=false 且不淘汰任何条目。
 */
export function planWebAssetCacheEviction(entries: WebAssetCacheEntryMeta[], newKey: string,
  newEntryBytes: number, totalCapBytes: number = WEB_ASSET_CACHE_TOTAL_BYTES,
  perEntryCapBytes: number = WEB_ASSET_CACHE_ENTRY_BYTES,
  maxEntries: number = WEB_ASSET_CACHE_MAX_ENTRIES): WebAssetCacheEvictionPlan {
  if (typeof newKey !== 'string' || newKey.length === 0 || !Number.isFinite(newEntryBytes) ||
    newEntryBytes < 0 || newEntryBytes > perEntryCapBytes || newEntryBytes > totalCapBytes ||
    !Number.isFinite(totalCapBytes) || !Number.isFinite(perEntryCapBytes) || maxEntries < 1) {
    return { allowed: false, evictKeys: [] };
  }
  const candidates: WebAssetCacheEntryMeta[] = [];
  let total: number = newEntryBytes;
  for (let i: number = 0; i < entries.length; i++) {
    const e: WebAssetCacheEntryMeta = entries[i];
    if (e.key === newKey) {
      continue;
    }
    candidates.push(e);
    total += e.bytes;
  }
  candidates.sort((a: WebAssetCacheEntryMeta, b: WebAssetCacheEntryMeta): number => {
    if (a.lastUsed !== b.lastUsed) {
      return a.lastUsed - b.lastUsed;
    }
    if (a.key < b.key) {
      return -1;
    }
    if (a.key > b.key) {
      return 1;
    }
    return 0;
  });
  const evictKeys: string[] = [];
  let count: number = candidates.length + 1;
  let idx: number = 0;
  while ((total > totalCapBytes || count > maxEntries) && idx < candidates.length) {
    const victim: WebAssetCacheEntryMeta = candidates[idx];
    idx += 1;
    total -= victim.bytes;
    count -= 1;
    evictKeys.push(victim.key);
  }
  if (total > totalCapBytes || count > maxEntries) {
    return { allowed: false, evictKeys: [] };
  }
  return { allowed: true, evictKeys: evictKeys };
}

// ---------------------------------------------------------------------------
// 4) 磁盘持久化记录编码 / 解码 / 稳定文件名 hash（纯 Uint8Array，无平台 API）
// ---------------------------------------------------------------------------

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
 * 总长 = 44 + keyLen + headLen + bodyLen；任何长度不符/尾随字节/校验不符/文件名 hash 不符均拒绝。
 */
export interface WebAssetCacheRecord {
  key: string;
  storedAtMs: number;
  immutable: boolean;
  maxAgeSeconds: number;
  head: Uint8Array;
  body: Uint8Array;
}

const WEB_ASSET_CACHE_RECORD_MAGIC_0: number = 0x44;
const WEB_ASSET_CACHE_RECORD_MAGIC_1: number = 0x41;
const WEB_ASSET_CACHE_RECORD_MAGIC_2: number = 0x43;
const WEB_ASSET_CACHE_RECORD_MAGIC_3: number = 0x31;
const WEB_ASSET_CACHE_RECORD_VERSION: number = 1;
const WEB_ASSET_CACHE_RECORD_HEADER_BYTES: number = 40;
const WEB_ASSET_CACHE_RECORD_CHECKSUM_BYTES: number = 4;
const WEB_ASSET_CACHE_RECORD_MIN_BYTES: number = 44;

function webAssetCacheWriteU32LE(out: Uint8Array, off: number, value: number): void {
  const v: number = value >>> 0;
  out[off] = v & 0xff;
  out[off + 1] = (v >>> 8) & 0xff;
  out[off + 2] = (v >>> 16) & 0xff;
  out[off + 3] = (v >>> 24) & 0xff;
}

function webAssetCacheReadU32LE(raw: Uint8Array, off: number): number {
  return (raw[off] | (raw[off + 1] << 8) | (raw[off + 2] << 16) | (raw[off + 3] << 24)) >>> 0;
}

function webAssetCacheWriteU64LE(out: Uint8Array, off: number, value: number): void {
  const low: number = value % 4294967296;
  const high: number = Math.floor(value / 4294967296);
  webAssetCacheWriteU32LE(out, off, low);
  webAssetCacheWriteU32LE(out, off + 4, high);
}

function webAssetCacheReadU64LE(raw: Uint8Array, off: number): number {
  const low: number = webAssetCacheReadU32LE(raw, off);
  const high: number = webAssetCacheReadU32LE(raw, off + 4);
  const value: number = high * 4294967296 + low;
  return Number.isSafeInteger(value) ? value : -1;
}

function webAssetCacheCopySlice(src: Uint8Array, start: number, end: number): Uint8Array {
  const n: number = Math.max(0, end - start);
  const out: Uint8Array = new Uint8Array(n);
  if (n > 0) {
    out.set(src.subarray(start, end));
  }
  return out;
}

/** 纯 TS UTF-8 编码（不依赖平台 TextEncoder；支持代理对）。 */
function webAssetCacheUtf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (let i: number = 0; i < text.length; i++) {
    let cp: number = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const low: number = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (cp <= 0x7f) {
      out.push(cp);
    } else if (cp <= 0x7ff) {
      out.push(0xc0 | (cp >> 6));
      out.push(0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      out.push(0xe0 | (cp >> 12));
      out.push(0x80 | ((cp >> 6) & 0x3f));
      out.push(0x80 | (cp & 0x3f));
    } else {
      out.push(0xf0 | (cp >> 18));
      out.push(0x80 | ((cp >> 12) & 0x3f));
      out.push(0x80 | ((cp >> 6) & 0x3f));
      out.push(0x80 | (cp & 0x3f));
    }
  }
  const bytes: Uint8Array = new Uint8Array(out.length);
  for (let i: number = 0; i < out.length; i++) {
    bytes[i] = out[i] & 0xff;
  }
  return bytes;
}

/** 严格 UTF-8 解码：非法序列/过长编码/代理区码点返回 null。 */
function webAssetCacheUtf8Decode(bytes: Uint8Array): string | null {
  let out: string = '';
  let i: number = 0;
  const n: number = bytes.byteLength;
  while (i < n) {
    const b0: number = bytes[i];
    let cp: number = 0;
    if (b0 < 0x80) {
      cp = b0;
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i + 1 >= n) {
        return null;
      }
      const b1: number = bytes[i + 1];
      if ((b1 & 0xc0) !== 0x80) {
        return null;
      }
      cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) {
        return null;
      }
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 2 >= n) {
        return null;
      }
      const b1: number = bytes[i + 1];
      const b2: number = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        return null;
      }
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        return null;
      }
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 3 >= n) {
        return null;
      }
      const b1: number = bytes[i + 1];
      const b2: number = bytes[i + 2];
      const b3: number = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        return null;
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        return null;
      }
      i += 4;
    } else {
      return null;
    }
    if (cp <= 0xffff) {
      out += String.fromCharCode(cp);
    } else {
      const v: number = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10));
      out += String.fromCharCode(0xdc00 + (v & 0x3ff));
    }
  }
  return out;
}

function webAssetCacheCrc32(bytes: Uint8Array, start: number, length: number): number {
  const table: Uint32Array = new Uint32Array(256);
  for (let n: number = 0; n < 256; n++) {
    let c: number = n;
    for (let k: number = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  let crc: number = 0xffffffff;
  const end: number = start + length;
  for (let i: number = start; i < end; i++) {
    crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function webAssetCacheDjb2(bytes: Uint8Array): number {
  let h: number = 5381;
  for (let i: number = 0; i < bytes.byteLength; i++) {
    h = (((h << 5) + h) + bytes[i]) >>> 0;
  }
  return h >>> 0;
}

function webAssetCacheHex8(value: number): string {
  let s: string = (value >>> 0).toString(16);
  while (s.length < 8) {
    s = '0' + s;
  }
  return s;
}

/** key 的稳定文件名 hash：16 位小写 hex（CRC32 + DJB2 两路 32-bit），不含 key/路径/query。 */
export function webAssetCacheKeyHash(key: string): string {
  const bytes: Uint8Array = webAssetCacheUtf8Encode(key);
  return webAssetCacheHex8(webAssetCacheCrc32(bytes, 0, bytes.byteLength)) + webAssetCacheHex8(webAssetCacheDjb2(bytes));
}

/** 稳定文件名：`<16位 hex hash>.bin`。 */
export function webAssetCacheFileName(key: string): string {
  return webAssetCacheKeyHash(key) + '.bin';
}

/** 编码一条持久化记录；非法输入（空 key / 负数时间 / 超 u32 长度）返回 null。 */
export function encodeWebAssetCacheRecord(key: string, storedAtMs: number, immutable: boolean,
  maxAgeSeconds: number, head: Uint8Array, body: Uint8Array): Uint8Array | null {
  if (typeof key !== 'string' || key.length === 0) {
    return null;
  }
  if (!Number.isSafeInteger(storedAtMs) || storedAtMs < 0) {
    return null;
  }
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0) {
    return null;
  }
  const keyBytes: Uint8Array = webAssetCacheUtf8Encode(key);
  const keyLen: number = keyBytes.byteLength;
  const headLen: number = head.byteLength;
  const bodyLen: number = body.byteLength;
  if (keyLen > 0xffffffff || headLen > 0xffffffff || bodyLen > 0xffffffff) {
    return null;
  }
  const payloadBytes: number = keyLen + headLen + bodyLen;
  const total: number = WEB_ASSET_CACHE_RECORD_HEADER_BYTES + WEB_ASSET_CACHE_RECORD_CHECKSUM_BYTES + payloadBytes;
  if (!Number.isSafeInteger(payloadBytes) || !Number.isSafeInteger(total)) {
    return null;
  }
  const out: Uint8Array = new Uint8Array(total);
  out[0] = WEB_ASSET_CACHE_RECORD_MAGIC_0;
  out[1] = WEB_ASSET_CACHE_RECORD_MAGIC_1;
  out[2] = WEB_ASSET_CACHE_RECORD_MAGIC_2;
  out[3] = WEB_ASSET_CACHE_RECORD_MAGIC_3;
  webAssetCacheWriteU32LE(out, 4, WEB_ASSET_CACHE_RECORD_VERSION);
  webAssetCacheWriteU32LE(out, 8, keyLen);
  webAssetCacheWriteU64LE(out, 12, storedAtMs);
  webAssetCacheWriteU64LE(out, 20, maxAgeSeconds);
  webAssetCacheWriteU32LE(out, 28, immutable ? 1 : 0);
  webAssetCacheWriteU32LE(out, 32, headLen);
  webAssetCacheWriteU32LE(out, 36, bodyLen);
  let off: number = WEB_ASSET_CACHE_RECORD_HEADER_BYTES;
  out.set(keyBytes, off);
  off += keyLen;
  out.set(head, off);
  off += headLen;
  out.set(body, off);
  off += bodyLen;
  const checksum: number = webAssetCacheCrc32(out, WEB_ASSET_CACHE_RECORD_HEADER_BYTES, payloadBytes);
  webAssetCacheWriteU32LE(out, off, checksum);
  return out;
}

/**
 * 解码持久化记录：magic/version/长度/尾随字节/checksum/文件名 hash（expectedKeyHash）任一不符返回 null。
 * 不抛异常；非法 UTF-8 key 也返回 null。
 */
export function decodeWebAssetCacheRecord(raw: Uint8Array, expectedKeyHash: string): WebAssetCacheRecord | null {
  if (raw === null || raw === undefined || raw.byteLength < WEB_ASSET_CACHE_RECORD_MIN_BYTES) {
    return null;
  }
  if (raw[0] !== WEB_ASSET_CACHE_RECORD_MAGIC_0 || raw[1] !== WEB_ASSET_CACHE_RECORD_MAGIC_1 ||
    raw[2] !== WEB_ASSET_CACHE_RECORD_MAGIC_2 || raw[3] !== WEB_ASSET_CACHE_RECORD_MAGIC_3) {
    return null;
  }
  if (webAssetCacheReadU32LE(raw, 4) !== WEB_ASSET_CACHE_RECORD_VERSION) {
    return null;
  }
  const keyLen: number = webAssetCacheReadU32LE(raw, 8);
  const storedAtMs: number = webAssetCacheReadU64LE(raw, 12);
  const maxAgeSeconds: number = webAssetCacheReadU64LE(raw, 20);
  const immutableRaw: number = webAssetCacheReadU32LE(raw, 28);
  const headLen: number = webAssetCacheReadU32LE(raw, 32);
  const bodyLen: number = webAssetCacheReadU32LE(raw, 36);
  if (keyLen === 0 || storedAtMs < 0 || maxAgeSeconds < 0) {
    return null;
  }
  if (immutableRaw !== 0 && immutableRaw !== 1) {
    return null;
  }
  const payloadBytes: number = keyLen + headLen + bodyLen;
  const total: number = WEB_ASSET_CACHE_RECORD_HEADER_BYTES + WEB_ASSET_CACHE_RECORD_CHECKSUM_BYTES + payloadBytes;
  if (!Number.isSafeInteger(payloadBytes) || !Number.isSafeInteger(total) || total !== raw.byteLength) {
    return null;
  }
  const checksumOff: number = WEB_ASSET_CACHE_RECORD_HEADER_BYTES + payloadBytes;
  const storedChecksum: number = webAssetCacheReadU32LE(raw, checksumOff);
  const computedChecksum: number = webAssetCacheCrc32(raw, WEB_ASSET_CACHE_RECORD_HEADER_BYTES, payloadBytes);
  if (storedChecksum !== computedChecksum) {
    return null;
  }
  const keyBytes: Uint8Array = raw.subarray(WEB_ASSET_CACHE_RECORD_HEADER_BYTES,
    WEB_ASSET_CACHE_RECORD_HEADER_BYTES + keyLen);
  const key: string | null = webAssetCacheUtf8Decode(keyBytes);
  if (key === null || key.length === 0) {
    return null;
  }
  if (typeof expectedKeyHash !== 'string' || expectedKeyHash.length === 0) {
    return null;
  }
  if (webAssetCacheKeyHash(key) !== expectedKeyHash) {
    return null;
  }
  const headStart: number = WEB_ASSET_CACHE_RECORD_HEADER_BYTES + keyLen;
  const bodyStart: number = headStart + headLen;
  const head: Uint8Array = webAssetCacheCopySlice(raw, headStart, bodyStart);
  const body: Uint8Array = webAssetCacheCopySlice(raw, bodyStart, bodyStart + bodyLen);
  return {
    key: key,
    storedAtMs: storedAtMs,
    immutable: immutableRaw === 1,
    maxAgeSeconds: maxAgeSeconds,
    head: head,
    body: body
  };
}
