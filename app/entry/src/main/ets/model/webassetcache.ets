/*
 * Copyright (c) 2026 dukedsh.
 * Web 隧道回环代理「不可变静态资源」内存 + 磁盘持久化缓存（2026-12-28）。
 *
 * 由 WebRemoteController 跨会话持有，每个 LoopbackProxy 实例共享同一份缓存；key 已包含
 * 宿主身份（远程档案 channel），因此跨会话/跨主机不会串数据。
 *  - 纯规则（key / 可缓存性 / 新鲜度 / LRU 淘汰规划 / 记录编解码）在 webassetcache-plan.ts；
 *  - 本文件做 Map 状态、字节记账、LRU 使用序，以及 filesDir 下的持久化；
 *  - 硬上限：总 32MiB、单项 12MiB（head+body）、最多 256 项；内存/磁盘同一套上限；
 *  - 持久化目录由 EntryAbility.onCreate → webRemote.attachContext → attachStorage 注入；
 *    无目录（未绑定 context）时纯内存、不触碰文件系统；首次 lookup/store/代理构造才懒加载；
 *  - 写入 temp + rename 原子替换；淘汰 / 过期 / clear 删除对应文件；坏文件/校验失败删除；
 *  - 任何 fs 错误静默吞掉并降级为内存缓存，绝不向代理路径抛异常；
 *  - 统计只暴露命中/存入次数与当前常驻字节数，绝不暴露 key/路径/内容/URL。
 */
import { fileIo as fs } from '@kit.CoreFileKit';
import {
  WEB_ASSET_CACHE_ENTRY_BYTES,
  WEB_ASSET_CACHE_MAX_ENTRIES,
  WEB_ASSET_CACHE_TOTAL_BYTES,
  WebAssetCacheEntry,
  WebAssetCacheEntryMeta,
  WebAssetCacheEvictionPlan,
  WebAssetCacheRecord,
  decodeWebAssetCacheRecord,
  encodeWebAssetCacheRecord,
  isWebAssetCacheFresh,
  planWebAssetCacheEviction,
  webAssetCacheFileName
} from './webassetcache-plan';

const CACHE_READ_CHUNK_BYTES: number = 128 * 1024;
const CACHE_WRITE_CHUNK_BYTES: number = 256 * 1024;
/** 记录头 + key 的最大额外开销保护（避免读入异常超大文件）。 */
const CACHE_MAX_RECORD_OVERHEAD_BYTES: number = 1024 * 1024;

/** 缓存安全统计（只有计数与字节总数，无 key/内容/路径）。 */
export interface WebAssetCacheStats {
  hits: number;
  stores: number;
  bytes: number;
}

interface WebAssetLoadedRecord {
  record: WebAssetCacheRecord;
  fileName: string;
  entryBytes: number;
}

/** 顺序读满整个文件（size 来自 stat；超出 maxBytes / 读不完整返回 null，不抛异常）。 */
function webAssetCacheReadFileBytes(path: string, maxBytes: number): Uint8Array | null {
  let file: fs.File | null = null;
  try {
    const stat: fs.Stat = fs.statSync(path);
    const size: number = stat.size;
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) {
      return null;
    }
    file = fs.openSync(path, fs.OpenMode.READ_ONLY);
    const out: Uint8Array = new Uint8Array(size);
    const chunkSize: number = Math.min(CACHE_READ_CHUNK_BYTES, size);
    const temp: ArrayBuffer = new ArrayBuffer(chunkSize);
    const tempView: Uint8Array = new Uint8Array(temp);
    let read: number = 0;
    while (read < size) {
      const remain: number = size - read;
      const want: number = remain > chunkSize ? chunkSize : remain;
      const n: number = fs.readSync(file.fd, temp, { length: want });
      if (n <= 0) {
        return null;
      }
      out.set(tempView.subarray(0, n), read);
      read += n;
    }
    if (read !== size) {
      return null;
    }
    return out;
  } catch (e) {
    return null;
  } finally {
    if (file !== null) {
      try {
        fs.closeSync(file);
      } catch (e) {
        // ignore
      }
    }
  }
}

/** 原子写文件：写 tmpPath（分块 writeSync）→ close → renameSync(tmpPath, finalPath)。失败返回 false。 */
function webAssetCacheWriteFileAtomic(finalPath: string, tmpPath: string, bytes: Uint8Array): boolean {
  let file: fs.File | null = null;
  let writtenOk: boolean = false;
  try {
    file = fs.openSync(tmpPath, fs.OpenMode.WRITE_ONLY | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
    let written: number = 0;
    while (written < bytes.byteLength) {
      const remain: number = bytes.byteLength - written;
      const want: number = remain > CACHE_WRITE_CHUNK_BYTES ? CACHE_WRITE_CHUNK_BYTES : remain;
      const chunk: ArrayBuffer = new ArrayBuffer(want);
      new Uint8Array(chunk).set(bytes.subarray(written, written + want));
      const n: number = fs.writeSync(file.fd, chunk, { length: want });
      if (n <= 0) {
        break;
      }
      written += n;
    }
    writtenOk = written === bytes.byteLength;
  } catch (e) {
    writtenOk = false;
  }
  if (file !== null) {
    try {
      fs.closeSync(file);
    } catch (e) {
      // ignore
    }
  }
  if (!writtenOk) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (e) {
      // ignore
    }
    return false;
  }
  try {
    fs.renameSync(tmpPath, finalPath);
    return true;
  } catch (e) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (e) {
      // ignore
    }
    return false;
  }
}

export class WebAssetCache {
  private entries: Map<string, WebAssetCacheEntry> = new Map<string, WebAssetCacheEntry>();
  private totalBytes: number = 0;
  private hitCount: number = 0;
  private storeCount: number = 0;
  private clock: number = 0;
  private totalCapBytes: number;
  private perEntryCapBytes: number;
  private maxEntries: number;
  /** 持久化目录（<filesDir>/web-asset-cache）；空串 = 未绑定 context，纯内存。 */
  private storageDir: string = '';
  private loadAttempted: boolean = false;
  /** fs 初始化/写入失败后置位：后续跳过磁盘操作，降级纯内存。 */
  private diskDisabled: boolean = false;

  constructor(totalCapBytes: number = WEB_ASSET_CACHE_TOTAL_BYTES,
    perEntryCapBytes: number = WEB_ASSET_CACHE_ENTRY_BYTES,
    maxEntries: number = WEB_ASSET_CACHE_MAX_ENTRIES) {
    // 参数只能收紧、不能突破硬上限。
    this.totalCapBytes = totalCapBytes > 0 && totalCapBytes <= WEB_ASSET_CACHE_TOTAL_BYTES ?
      totalCapBytes : WEB_ASSET_CACHE_TOTAL_BYTES;
    this.perEntryCapBytes = perEntryCapBytes > 0 && perEntryCapBytes <= WEB_ASSET_CACHE_ENTRY_BYTES ?
      perEntryCapBytes : WEB_ASSET_CACHE_ENTRY_BYTES;
    this.maxEntries = maxEntries > 0 && maxEntries <= WEB_ASSET_CACHE_MAX_ENTRIES ?
      maxEntries : WEB_ASSET_CACHE_MAX_ENTRIES;
  }

  /**
   * 绑定持久化目录（EntryAbility.onCreate → webRemote.attachContext → 此处）。
   * 只记录目录、不读盘：加载延迟到首次 ensureLoaded（lookup/store/代理构造）。
   */
  attachStorage(dir: string): void {
    if (typeof dir !== 'string' || dir.length === 0) {
      return;
    }
    if (this.storageDir === dir) {
      return;
    }
    this.storageDir = dir;
    this.loadAttempted = false;
    this.diskDisabled = false;
  }

  /**
   * 懒加载：仅首次使用（lookup/store/代理构造）调用；未绑定目录时直接返回（纯内存）。
   * 读取全部合法记录，校验失败/损坏文件 best-effort 删除；按 storedAtMs（新→旧）保留
   * 不超过 32MiB / 256 项的最近前缀，超限文件删除；重建内存 Map（body 全在内存）。
   */
  ensureLoaded(): void {
    if (this.loadAttempted) {
      return;
    }
    if (this.storageDir.length === 0) {
      return;
    }
    this.loadAttempted = true;
    if (this.diskDisabled) {
      return;
    }
    try {
      if (!fs.accessSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir);
      }
    } catch (e) {
      this.diskDisabled = true;
      return;
    }
    let names: string[];
    try {
      names = fs.listFileSync(this.storageDir);
    } catch (e) {
      this.diskDisabled = true;
      return;
    }
    const loaded: WebAssetLoadedRecord[] = [];
    const maxRecordBytes: number = this.perEntryCapBytes + CACHE_MAX_RECORD_OVERHEAD_BYTES;
    for (let i: number = 0; i < names.length; i++) {
      const name: string = names[i];
      const fullPath: string = this.storageDir + '/' + name;
      if (name.endsWith('.tmp')) {
        this.unlinkPathBestEffort(fullPath);
        continue;
      }
      if (!name.endsWith('.bin')) {
        continue;
      }
      const expectedHash: string = name.substring(0, name.length - 4);
      const raw: Uint8Array | null = webAssetCacheReadFileBytes(fullPath, maxRecordBytes);
      if (raw === null) {
        this.unlinkPathBestEffort(fullPath);
        continue;
      }
      const record: WebAssetCacheRecord | null = decodeWebAssetCacheRecord(raw, expectedHash);
      if (record === null) {
        this.unlinkPathBestEffort(fullPath);
        continue;
      }
      const entryBytes: number = record.head.byteLength + record.body.byteLength;
      if (entryBytes > this.perEntryCapBytes || entryBytes > this.totalCapBytes) {
        this.unlinkPathBestEffort(fullPath);
        continue;
      }
      const item: WebAssetLoadedRecord = {
        record: record,
        fileName: name,
        entryBytes: entryBytes
      };
      loaded.push(item);
    }
    loaded.sort((a: WebAssetLoadedRecord, b: WebAssetLoadedRecord): number => {
      if (a.record.storedAtMs !== b.record.storedAtMs) {
        return b.record.storedAtMs - a.record.storedAtMs;
      }
      if (a.fileName < b.fileName) {
        return -1;
      }
      if (a.fileName > b.fileName) {
        return 1;
      }
      return 0;
    });
    const kept: WebAssetLoadedRecord[] = [];
    let total: number = 0;
    let evicting: boolean = false;
    for (let i: number = 0; i < loaded.length; i++) {
      const item: WebAssetLoadedRecord = loaded[i];
      if (!evicting && kept.length < this.maxEntries && total + item.entryBytes <= this.totalCapBytes) {
        kept.push(item);
        total += item.entryBytes;
      } else {
        evicting = true;
        this.unlinkPathBestEffort(this.storageDir + '/' + item.fileName);
      }
    }
    // 重建内存 Map（按 storedAtMs 升序分配 LRU 序，最新最大）。
    this.entries.clear();
    this.totalBytes = 0;
    this.clock = 0;
    kept.sort((a: WebAssetLoadedRecord, b: WebAssetLoadedRecord): number => {
      if (a.record.storedAtMs !== b.record.storedAtMs) {
        return a.record.storedAtMs - b.record.storedAtMs;
      }
      if (a.fileName < b.fileName) {
        return -1;
      }
      if (a.fileName > b.fileName) {
        return 1;
      }
      return 0;
    });
    for (let i: number = 0; i < kept.length; i++) {
      const item: WebAssetLoadedRecord = kept[i];
      this.clock += 1;
      const entry: WebAssetCacheEntry = {
        head: item.record.head,
        body: item.record.body,
        bytes: item.entryBytes,
        storedAtMs: item.record.storedAtMs,
        immutable: item.record.immutable,
        maxAgeSeconds: item.record.maxAgeSeconds,
        lastUsed: this.clock
      };
      this.entries.set(item.record.key, entry);
      this.totalBytes += item.entryBytes;
    }
  }

  /** 查缓存：未命中/已过期返回 null；命中更新 LRU 使用序并计一次 cacheHits。 */
  lookup(key: string, nowMs: number): WebAssetCacheEntry | null {
    this.ensureLoaded();
    const entry: WebAssetCacheEntry | undefined = this.entries.get(key);
    if (entry === undefined) {
      return null;
    }
    if (!isWebAssetCacheFresh(entry.immutable, entry.maxAgeSeconds, entry.storedAtMs, nowMs)) {
      this.removeMemoryEntry(key, entry);
      this.deleteDiskEntry(key);
      return null;
    }
    this.clock += 1;
    entry.lastUsed = this.clock;
    this.hitCount += 1;
    return entry;
  }

  /** 存缓存：按纯规划先淘汰 LRU 再插入；成功写入内存后尝试原子落盘（失败静默降级内存）。 */
  store(key: string, head: Uint8Array, body: Uint8Array, storedAtMs: number, immutable: boolean,
    maxAgeSeconds: number): boolean {
    if (key.length === 0) {
      return false;
    }
    this.ensureLoaded();
    const entryBytes: number = head.byteLength + body.byteLength;
    if (entryBytes > this.perEntryCapBytes || entryBytes > this.totalCapBytes) {
      return false;
    }
    const metas: WebAssetCacheEntryMeta[] = [];
    this.entries.forEach((entry: WebAssetCacheEntry, entryKey: string): void => {
      const meta: WebAssetCacheEntryMeta = {
        key: entryKey,
        bytes: entry.bytes,
        lastUsed: entry.lastUsed
      };
      metas.push(meta);
    });
    const plan: WebAssetCacheEvictionPlan = planWebAssetCacheEviction(metas, key, entryBytes,
      this.totalCapBytes, this.perEntryCapBytes, this.maxEntries);
    if (!plan.allowed) {
      return false;
    }
    for (let i: number = 0; i < plan.evictKeys.length; i++) {
      const victimKey: string = plan.evictKeys[i];
      const victim: WebAssetCacheEntry | undefined = this.entries.get(victimKey);
      if (victim !== undefined) {
        this.removeMemoryEntry(victimKey, victim);
        this.deleteDiskEntry(victimKey);
      }
    }
    const previous: WebAssetCacheEntry | undefined = this.entries.get(key);
    if (previous !== undefined) {
      // 同 key 替换：只移除内存旧条目，旧文件由随后的原子 rename 覆盖。
      this.removeMemoryEntry(key, previous);
    }
    // 独占副本：调用方的临时缓冲后续可被回收/复用，缓存内容不得随之改变。
    const headCopy: Uint8Array = new Uint8Array(head.byteLength);
    headCopy.set(head);
    const bodyCopy: Uint8Array = new Uint8Array(body.byteLength);
    bodyCopy.set(body);
    this.clock += 1;
    const entry: WebAssetCacheEntry = {
      head: headCopy,
      body: bodyCopy,
      bytes: entryBytes,
      storedAtMs: storedAtMs,
      immutable: immutable,
      maxAgeSeconds: maxAgeSeconds,
      lastUsed: this.clock
    };
    this.entries.set(key, entry);
    this.totalBytes += entryBytes;
    this.storeCount += 1;
    if (this.storageDir.length > 0 && !this.diskDisabled) {
      const recordBytes: Uint8Array | null = encodeWebAssetCacheRecord(key, storedAtMs, immutable,
        maxAgeSeconds, headCopy, bodyCopy);
      if (recordBytes !== null) {
        const fileName: string = webAssetCacheFileName(key);
        const finalPath: string = this.storageDir + '/' + fileName;
        const tmpPath: string = finalPath + '.tmp';
        if (!webAssetCacheWriteFileAtomic(finalPath, tmpPath, recordBytes)) {
          this.diskDisabled = true;
        }
      }
    }
    return true;
  }

  private removeMemoryEntry(key: string, entry: WebAssetCacheEntry): void {
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  private deleteDiskEntry(key: string): void {
    if (this.storageDir.length === 0) {
      return;
    }
    this.unlinkPathBestEffort(this.storageDir + '/' + webAssetCacheFileName(key));
  }

  private unlinkPathBestEffort(path: string): void {
    try {
      fs.unlinkSync(path);
    } catch (e) {
      // 文件不存在/权限/IO 错误：best-effort，忽略。
    }
  }

  /** 清空全部缓存并归零常驻字节（命中/存入累计计数保留）；同时删除磁盘记录。 */
  clear(): void {
    const keys: string[] = [];
    this.entries.forEach((entry: WebAssetCacheEntry, key: string): void => {
      keys.push(key);
    });
    for (let i: number = 0; i < keys.length; i++) {
      this.deleteDiskEntry(keys[i]);
    }
    this.entries.clear();
    this.totalBytes = 0;
    if (this.storageDir.length > 0 && !this.diskDisabled) {
      try {
        const names: string[] = fs.listFileSync(this.storageDir);
        for (let i: number = 0; i < names.length; i++) {
          const name: string = names[i];
          if (name.endsWith('.bin') || name.endsWith('.tmp')) {
            this.unlinkPathBestEffort(this.storageDir + '/' + name);
          }
        }
      } catch (e) {
        // 目录不可用/不存在：忽略。
      }
    }
  }

  stats(): WebAssetCacheStats {
    return {
      hits: this.hitCount,
      stores: this.storeCount,
      bytes: this.totalBytes
    };
  }
}
