/*
 * Copyright (c) 2026 dukedsh.
 * dsh-remote-control-app Web 隧道回环代理（契约 §5.15.6，v1.4.0；2026-12-25 设备验证补订）。
 *
 * 手机 WebView 只加载 `http://127.0.0.1:<port>/<prefix>/`；代理把每个浏览器 HTTP/1.1
 * 请求/升级变成一条 `http`/`ws` 隧道流（E2E，volatile），响应逐字回传。
 *
 * 安全边界（§5.15.6 / §5.15.7）：
 *  - 仅监听 127.0.0.1 随机端口；Host 必须精确等于 `127.0.0.1:<port>`；
 *    路径必须等于 `/<prefix>` 或以 `/<prefix>/` 开头（`/<prefix>` 视为 `/`），其余一律
 *    400/404 门禁拒绝且不转发/不开流；prefix 每次启动随机 ≥128 bit，字符集 [A-Za-z0-9_-]。
 *  - 请求头/体解析、响应头三处改动、chunked 边界状态机全部走纯 TS `webtunnel-plan.ts`
 *    （Node 契约测试直接对拍生产逻辑，避免复制规则）。
 *  - 日志与 stats 绝不包含 bearer、请求头原文、请求体、响应体、query、代理 port/prefix。
 *    日志只记录流 id/kind/字节计数/reason/安全计数；gateRejectedPaths 只记 `?` 前 pathname。
 *
 * 关键补订（2026-12-25）：
 *  - B0：`http` 流一律不发 `tunnel.eof`（请求体由 CL/TE 定界）；仅宿主→客户端发 eof。
 *    浏览器关闭连接而流仍活着时 http 发 `tunnel.abort{client-abort}`，ws 发 `tunnel.eof`。
 *  - S2：401/unknown-stream 到达时请求体未收完 → 停止转发、继续读完并捕获 ≤256KiB 原始字节
 *    （含 chunked 原始分帧）再重放；浏览器连接已关的 exchange 永不复活/不误判 unauthorized。
 *  - S4：pendingBody + WebTunnelStream.queue + keep-alive headerBuf 共享 8MiB 硬上限，
 *    超限 → abort(client-abort) + 浏览器 502/断连 + stats.bufferOverflows++。
 */
import { socket, connection } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { concatBytes, randomBytes, toHex, utf8Decode, utf8Encode } from './crypto';
import { logDshrc } from './logger';
import {
  WebTunnelBufferBudget,
  WebTunnelClient,
  WebTunnelSession,
  WebTunnelStream,
  WebTunnelStreamListener
} from './webtunnel';
import {
  REPLAY_BODY_LIMIT,
  TunnelChunkedParser,
  TunnelGateDecision,
  TunnelResponseRewriteResult,
  bestEffortGatePath,
  gateHttpRequest,
  parseResponseHead,
  rewriteResponseHead
} from './webtunnel-plan';
import { WebAssetCache, WebAssetCacheStats } from './webassetcache';
import {
  WEB_ASSET_CACHE_ENTRY_BYTES,
  WebAssetCacheEntry,
  WebAssetRequestInfo,
  WebAssetResponseDecision,
  analyzeWebAssetRequest,
  decideWebAssetResponseCacheability,
  deriveWebAssetCacheKey,
  responseBodyLengthConstraint
} from './webassetcache-plan';

const TAG: string = 'dshrc-loopback';
const LOOPBACK_ADDR: string = '127.0.0.1';
const MAX_QUEUE: number = 32;
const MAX_RESPONSE_HEAD_BYTES: number = 256 * 1024;
const MAX_INCOMPLETE_HEAD_BYTES: number = 128 * 1024;
const MAX_REJECTED_PATHS: number = 16;
const MAX_REJECTED_PATH_CHARS: number = 256;
const HIGH_PORT_MIN: number = 49152;
const HIGH_PORT_RANGE: number = 16384;
const HIGH_PORT_ATTEMPTS: number = 24;

/** 代理统计（不含任何敏感数据；gateRejectedPaths 仅 pathname、无 query/头/body/port/prefix）。 */
export interface LoopbackProxyStats {
  /** 通过 gate 并进入处理的请求数（含被 401/502/503 结束的）。 */
  requests: number;
  /** 已向浏览器转发的最终响应头数量（不含 401 重认证内部响应）。 */
  responses: number;
  /** 已转发的 101 WebSocket 升级数。 */
  wsUpgrades: number;
  /** 当前已打开的隧道流数。 */
  activeStreams: number;
  /** 等待 maxStreams 空位的排队请求数。 */
  queued: number;
  /** gate 拒绝总数（400/404：无前缀 / Host 不符 / CONNECT / `//` / 畸形头 / 非 chunked TE 等）。 */
  gateRejected: number;
  /** gate 拒绝的 pathname 环形缓冲：最多 16 条、去重、已截断 query、保持最近顺序。 */
  gateRejectedPaths: string[];
  /** `gateRejectedPaths` 的兼容别名。 */
  rejectedPaths: string[];
  status502: number;
  status503: number;
  reauths: number;
  /** 401 / unknown-stream 后实际发起重放的请求数。 */
  replays: number;
  unauthorized: number;
  /** 入站 seq 缺口（client abort seq-gap）次数。 */
  seqGap: number;
  /** 发送窗口耗尽停滞（client abort client-stall）次数。 */
  stall: number;
  /** http 无进展（client abort client-idle）次数。 */
  clientIdle: number;
  /** 三类回环缓冲（pendingBody + stream.queue + headerBuf）超过 8MiB 的次数（只记次数）。 */
  bufferOverflows: number;
  /** 按 reason 分类的 abort 计数（固定安全字段）。 */
  abortsByReason: LoopbackAbortReasonCounts;
  completed: number;
  aborted: number;
  bytesUp: number;
  bytesDown: number;
  /** 命中内存缓存的请求数（不开隧道流；计入 requests/responses，不计入 bytesDown）。 */
  cacheHits: number;
  /** 成功写入内存缓存的响应数。 */
  cacheStores: number;
  /** 当前缓存常驻字节数（head+body）。 */
  cacheBytes: number;
}

/** abort 原因计数（固定字段，日志只输出这些十进制计数，不回显任意字符串）。 */
export interface LoopbackAbortReasonCounts {
  clientAbort: number;
  clientReset: number;
  clientStall: number;
  clientIdle: number;
  seqGap: number;
  unknownStream: number;
  other: number;
}

interface StatsData {
  requests: number;
  responses: number;
  wsUpgrades: number;
  gateRejected: number;
  gateRejectedPaths: string[];
  status502: number;
  status503: number;
  reauths: number;
  replays: number;
  unauthorized: number;
  seqGap: number;
  stall: number;
  clientIdle: number;
  bufferOverflows: number;
  abortsByReason: LoopbackAbortReasonCounts;
  completed: number;
  aborted: number;
  bytesUp: number;
  bytesDown: number;
}

/** 契约 §5.15.4 宿主→客户端 abort reason 的安全白名单（其余归入 other）。 */
function isHostAbortReason(reason: string): boolean {
  return reason === 'connect-failed' || reason === 'head-timeout' || reason === 'head-too-large' ||
    reason === 'bad-head' || reason === 'too-many-streams' || reason === 'window-exceeded' ||
    reason === 'idle-timeout' || reason === 'upstream-reset' || reason === 'bad-payload' ||
    reason === 'no-webserver';
}

/** 解析后的请求头结果（请求行已归一化为 origin-form，目标已剥离 prefix）。 */
interface ParsedRequest {
  ok: boolean;
  status: number;
  upstreamHead: string;
  kind: string;
  method: string;
  bodyMode: string; // none | length | chunked
  contentLength: number;
  requestClose: boolean;
  bodyComplete: boolean;
  /** 已通过 gate 且满足请求侧缓存条件时的缓存 key；否则 null。 */
  cacheKey: string | null;
  cacheEligible: boolean;
}

/** 复制 Uint8Array 的一段为独占数组（避免底层 buffer 被复用）。 */
function sliceCopy(src: Uint8Array, start: number, end: number): Uint8Array {
  const n: number = Math.max(0, end - start);
  const out: Uint8Array = new Uint8Array(n);
  if (n > 0) {
    out.set(src.subarray(start, end));
  }
  return out;
}

/** ArrayBuffer 的独立副本（TCPSocketConnection.send 要求 ArrayBuffer）。 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf: ArrayBuffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

/** 字节 → Latin-1 字符串（响应头/体逐字节保真；纯 TS 规则函数按 Latin-1 输入输出）。 */
function latin1Of(bytes: Uint8Array): string {
  let s: string = '';
  for (let i: number = 0; i < bytes.byteLength; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return s;
}

/** Latin-1 字符串 → 字节（每个 charCode 取低 8 位，不改变原始字节）。 */
function bytesOfLatin1(s: string): Uint8Array {
  const out: Uint8Array = new Uint8Array(s.length);
  for (let i: number = 0; i < s.length; i++) {
    out[i] = s.charCodeAt(i) & 0xff;
  }
  return out;
}

/** 找 `\r\n\r\n` 的起始下标；未找到返回 -1。 */
function findCrlfCrlf(buf: Uint8Array, start: number): number {
  const n: number = buf.byteLength;
  for (let i: number = start; i + 3 < n; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

/** 日志用短 token（不把任意文本写进日志）。 */
function shortToken(s: string): string {
  if (/^[A-Za-z0-9_.-]{1,64}$/.test(s)) {
    return s;
  }
  return 'other';
}

/** 构造简单错误响应（固定文案；不包含任何请求数据）。 */
function simpleResponse(status: number, reason: string, body: string): Uint8Array {
  const bodyBytes: Uint8Array = utf8Encode(body);
  const head: string = 'HTTP/1.1 ' + status.toString() + ' ' + reason + '\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    'Content-Length: ' + bodyBytes.byteLength.toString() + '\r\n' +
    'Connection: close\r\n\r\n';
  return concatBytes(utf8Encode(head), bodyBytes);
}

function reasonOfStatus(status: number): string {
  if (status === 400) {
    return 'Bad Request';
  }
  if (status === 404) {
    return 'Not Found';
  }
  if (status === 431) {
    return 'Request Header Fields Too Large';
  }
  if (status === 502) {
    return 'Bad Gateway';
  }
  if (status === 503) {
    return 'Service Unavailable';
  }
  return 'Error';
}

function simpleBodyOf(status: number): string {
  if (status === 404) {
    return 'Not Found';
  }
  if (status === 503) {
    return 'Service Unavailable';
  }
  if (status === 502) {
    return 'Bad Gateway';
  }
  return reasonOfStatus(status);
}

/**
 * 浏览器侧一条 TCP 连接：keep-alive 复用、请求头/请求体解析、串行发送响应。
 * headerBuf 的字节数计入共享的 8MiB 缓冲预算（S4）。
 */
class BrowserConnection {
  readonly id: number;
  private proxy: LoopbackProxy;
  private conn: socket.TCPSocketConnection;
  private closed: boolean = false;
  private closing: boolean = false;
  private sendTail: Promise<void> = Promise.resolve();
  private headerBuf: Uint8Array = new Uint8Array(0);
  private headerBufBytes: number = 0;
  activeExchange: ProxyExchange | null = null;
  private wsMode: boolean = false;
  private bodyMode: string = 'none'; // none | length | chunked（当前请求体解析）
  private bodyRemaining: number = 0;
  private chunkParser: TunnelChunkedParser = new TunnelChunkedParser();

  constructor(id: number, proxy: LoopbackProxy, conn: socket.TCPSocketConnection) {
    this.id = id;
    this.proxy = proxy;
    this.conn = conn;
    this.conn.on('message', (info: socket.SocketMessageInfo): void => {
      this.onSocketMessage(info);
    });
    this.conn.on('close', (): void => {
      this.onPeerClosed();
    });
    this.conn.on('error', (err: BusinessError): void => {
      this.onPeerClosed();
    });
  }

  private onSocketMessage(info: socket.SocketMessageInfo): void {
    if (this.closed || this.closing) {
      return;
    }
    const raw: ArrayBuffer = info.message;
    const src: Uint8Array = new Uint8Array(raw);
    const copy: Uint8Array = new Uint8Array(src.byteLength);
    copy.set(src);
    this.onDataBytes(copy);
  }

  private onPeerClosed(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closing = true;
    this.clearHeaderBuf();
    this.cancelActiveOnClose();
    this.proxy.onBrowserClosed(this);
  }

  /** 发送字节（按连接串行，保持响应/升级字节顺序；onWritten 在 send 完成后回调）。 */
  writeBytes(data: Uint8Array, onWritten: (() => void) | null = null): void {
    if (this.closed) {
      return;
    }
    const copy: Uint8Array = sliceCopy(data, 0, data.byteLength);
    this.sendTail = this.sendTail.then((): Promise<void> => {
      return this.doSend(copy, onWritten);
    }).catch((e: Error): void => {
      // 单次发送失败由 doSend 内部关闭连接；这里只保证发送链继续可执行。
    });
  }

  private doSend(copy: Uint8Array, onWritten: (() => void) | null): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    const buf: ArrayBuffer = toArrayBuffer(copy);
    return this.conn.send({ data: buf }).then((): void => {
      if (!this.closed && onWritten !== null) {
        try {
          onWritten();
        } catch (e) {
          // 回调异常不影响后续发送。
        }
      }
    }).catch((e: BusinessError): void => {
      this.forceClose();
    });
  }

  /** 只写一个简单错误响应（不自动关闭；调用方决定 closeWhenFlushed 或继续）。 */
  writeSimpleError(status: number): void {
    this.proxy.noteErrorStatus(status);
    const bytes: Uint8Array = simpleResponse(status, reasonOfStatus(status), simpleBodyOf(status));
    this.writeBytes(bytes, null);
  }

  /** 回错误响应并在发送完成后关闭浏览器连接（响应头之前失败统一走这里）。 */
  sendHttpError(status: number): void {
    if (this.closed || this.closing) {
      return;
    }
    this.closing = true;
    this.writeSimpleError(status);
    this.closeWhenFlushed();
  }

  /** 等发送链清空后关闭（不立即切断已排队的 502/响应尾部字节）。 */
  closeWhenFlushed(): void {
    if (this.closed) {
      return;
    }
    this.closing = true;
    this.sendTail = this.sendTail.then((): void => {
      this.finishClose(true);
    });
  }

  private forceClose(): void {
    if (this.closed) {
      return;
    }
    this.finishClose(true);
  }

  /** 立即关闭连接（响应头之后 abort / 链路断开 / 代理停止）。 */
  closeNow(): void {
    if (this.closed) {
      return;
    }
    this.finishClose(true);
  }

  private finishClose(callSocketClose: boolean): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closing = true;
    this.clearHeaderBuf();
    this.cancelActiveOnClose();
    try {
      this.conn.off('message');
      this.conn.off('close');
      this.conn.off('error');
    } catch (e) {
      // 已关闭的 socket off 可能抛错，忽略。
    }
    if (callSocketClose) {
      try {
        this.conn.close().catch((e: BusinessError): void => {
          // 对端已断开时 close 可能失败；连接已不可用，忽略。
        });
      } catch (e) {
        // ignore
      }
    }
    this.proxy.onBrowserClosed(this);
  }

  private cancelActiveOnClose(): void {
    const ex: ProxyExchange | null = this.activeExchange;
    this.activeExchange = null;
    if (ex !== null) {
      this.proxy.cancelExchange(ex);
    }
  }

  /** headerBuf 追加（计入 8MiB 共享预算；超限返回 false，由调用方 502/断连并计数）。 */
  private appendHeader(bytes: Uint8Array): boolean {
    if (bytes.byteLength === 0) {
      return true;
    }
    const budget: WebTunnelBufferBudget = this.proxy.bufferBudget();
    if (!budget.reserve(bytes.byteLength)) {
      return false;
    }
    this.headerBuf = concatBytes(this.headerBuf, bytes);
    this.headerBufBytes += bytes.byteLength;
    return true;
  }

  /** 已从 headerBuf 头部切走 consumed 字节：仅释放被切走部分的预算。 */
  private replaceHeaderBuf(rest: Uint8Array): void {
    const consumed: number = this.headerBufBytes - rest.byteLength;
    if (consumed > 0) {
      this.proxy.bufferBudget().release(consumed);
    }
    this.headerBuf = rest;
    this.headerBufBytes = rest.byteLength;
  }

  private clearHeaderBuf(): void {
    if (this.headerBufBytes > 0) {
      this.proxy.bufferBudget().release(this.headerBufBytes);
      this.headerBufBytes = 0;
    }
    this.headerBuf = new Uint8Array(0);
  }

  /** keep-alive headerBuf 超 8MiB：中止当前交换并 502/断连（只记超限次数）。 */
  private handleHeaderBufferOverflow(): void {
    const ex: ProxyExchange | null = this.activeExchange;
    if (ex !== null) {
      this.proxy.onExchangeBufferOverflow(ex);
      this.activeExchange = null;
      return;
    }
    this.proxy.noteBufferOverflow();
    this.sendHttpError(502);
  }

  /** 把浏览器来的原始字节喂给当前请求/队首待解析请求。 */
  private onDataBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0 || this.closed || this.closing) {
      return;
    }
    const ex: ProxyExchange | null = this.activeExchange;
    if (ex !== null) {
      if (this.wsMode) {
        // ws 升级请求头之后：所有字节原样直穿（不解析 WebSocket 帧）。
        ex.appendBodyPart(bytes);
        return;
      }
      if (this.bodyMode === 'length' || this.bodyMode === 'chunked') {
        this.feedBody(bytes);
        return;
      }
      // 请求体已完整，但响应尚未结束：后续字节是管线化的下一个请求，先缓存。
      if (!this.appendHeader(bytes)) {
        this.handleHeaderBufferOverflow();
      }
      return;
    }
    // 空闲 keep-alive 连接：累积请求头并尝试解析。
    if (!this.appendHeader(bytes)) {
      this.handleHeaderBufferOverflow();
      return;
    }
    this.tryParseNextRequest();
  }

  private tryParseNextRequest(): void {
    while (!this.closed && !this.closing && this.activeExchange === null) {
      const idx: number = findCrlfCrlf(this.headerBuf, 0);
      if (idx < 0) {
        if (this.headerBuf.byteLength > MAX_INCOMPLETE_HEAD_BYTES) {
          // 契约补订：畸形/不完整请求头 → 400 门禁拒绝并计入 gateRejected + 诊断 path。
          this.proxy.rejectIncompleteHead(this.headerBuf);
          this.clearHeaderBuf();
          this.sendHttpError(400);
        }
        return;
      }
      const headBytes: Uint8Array = sliceCopy(this.headerBuf, 0, idx + 4);
      const rest: Uint8Array = sliceCopy(this.headerBuf, idx + 4, this.headerBuf.byteLength);
      this.replaceHeaderBuf(rest);
      const parsed: ParsedRequest = this.proxy.parseRequestHead(headBytes);
      if (!parsed.ok) {
        this.sendHttpError(parsed.status);
        return;
      }
      const exchange: ProxyExchange = new ProxyExchange(this.proxy, this, parsed, this.proxy.nextExchangeId());
      this.activeExchange = exchange;
      this.wsMode = parsed.kind === 'ws';
      this.bodyMode = this.wsMode ? 'none' : parsed.bodyMode;
      this.bodyRemaining = parsed.contentLength;
      this.chunkParser.reset();
      this.proxy.enqueueOrStart(exchange);
      if (this.wsMode) {
        // ws 请求头之后的早期原始字节（若有）直接交给 ws 流缓冲。
        if (this.headerBuf.byteLength > 0) {
          const early: Uint8Array = sliceCopy(this.headerBuf, 0, this.headerBuf.byteLength);
          this.clearHeaderBuf();
          exchange.appendBodyPart(early);
        }
        return;
      }
      if (this.bodyMode === 'none' || parsed.bodyComplete) {
        this.bodyMode = 'none';
        exchange.markBodyComplete();
        // 命中内存缓存：在请求状态就绪后同步回放（与在线响应共用同一状态机）。
        exchange.replayCachedIfPending();
        return; // headerBuf 里剩余字节等当前响应结束后再作为下一请求解析
      }
      // 请求体可能已随请求头一起到达：取出字节（释放 headerBuf 预算）后喂给请求体解析/捕获。
      const pending: Uint8Array = sliceCopy(this.headerBuf, 0, this.headerBuf.byteLength);
      this.clearHeaderBuf();
      this.feedBody(pending);
      return;
    }
  }

  /** 请求体流式转发：CL 按剩余字节数；chunked 按纯 TS 边界状态机消费原始字节后原样转发。 */
  private feedBody(chunk: Uint8Array): void {
    const ex: ProxyExchange | null = this.activeExchange;
    if (ex === null || this.closed || this.closing) {
      return;
    }
    const n: number = chunk.byteLength;
    if (n === 0) {
      return;
    }
    if (this.bodyMode === 'length') {
      const take: number = Math.min(this.bodyRemaining, n);
      if (take > 0) {
        ex.appendBodyPart(sliceCopy(chunk, 0, take));
        this.bodyRemaining -= take;
      }
      if (this.closing) {
        return;
      }
      if (this.bodyRemaining === 0) {
        this.bodyMode = 'none';
        ex.markBodyComplete();
        if (take < n) {
          if (!this.appendHeader(sliceCopy(chunk, take, n))) {
            this.handleHeaderBufferOverflow();
          }
        }
      }
      return;
    }
    if (this.bodyMode === 'chunked') {
      this.feedChunked(chunk);
      return;
    }
    if (!this.appendHeader(chunk)) {
      this.handleHeaderBufferOverflow();
    }
  }

  private failChunkedProtocol(): void {
    const ex: ProxyExchange | null = this.activeExchange;
    this.activeExchange = null;
    if (ex !== null) {
      ex.abortByBadRequestBody();
    }
    this.sendHttpError(400);
  }

  private feedChunked(chunk: Uint8Array): void {
    const ex: ProxyExchange | null = this.activeExchange;
    if (ex === null) {
      return;
    }
    const step = this.chunkParser.feed(chunk);
    const consumed: number = step.consumed;
    if (consumed > 0) {
      ex.appendBodyPart(sliceCopy(chunk, 0, consumed));
    }
    if (this.closing) {
      return;
    }
    if (step.invalid) {
      this.failChunkedProtocol();
      return;
    }
    if (step.complete) {
      ex.markBodyComplete();
      this.bodyMode = 'none';
      if (consumed < chunk.byteLength) {
        if (!this.appendHeader(sliceCopy(chunk, consumed, chunk.byteLength))) {
          this.handleHeaderBufferOverflow();
        }
      }
    }
  }

  /** 响应 eof 且 keep-alive 时：释放当前请求，尝试解析已缓存的管线化下一请求。 */
  onExchangeFinished(exchange: ProxyExchange): void {
    if (this.activeExchange === exchange) {
      this.activeExchange = null;
    }
    this.wsMode = false;
    this.bodyMode = 'none';
    this.chunkParser.reset();
    if (this.closed || this.closing) {
      return;
    }
    if (exchange.closeAfterResponse || this.proxy.isStopping()) {
      this.closeWhenFlushed();
      return;
    }
    this.tryParseNextRequest();
  }

  isClosed(): boolean {
    return this.closed;
  }
}

/**
 * 一次浏览器请求 ↔ 一条隧道流。负责请求体重放捕获、401/unknown-stream 期间继续排空请求体、
 * 响应头缓冲/401 识别、原始字节逐字转交、以及 abort/eof 后的浏览器侧收尾。
 */
class ProxyExchange implements WebTunnelStreamListener {
  readonly id: number;
  readonly proxy: LoopbackProxy;
  readonly conn: BrowserConnection;
  readonly kind: string;
  readonly method: string;
  readonly headUpstream: string;
  readonly requestClose: boolean;
  readonly cacheKey: string | null;
  readonly cacheEligible: boolean;
  /** 0 = 本次请求首次尝试；1 = 401/unknown-stream 重放后（再失败即 unauthorized / 502）。 */
  reauthDepth: number = 0;
  stream: WebTunnelStream | null = null;
  queued: boolean = false;
  finished: boolean = false;
  detached: boolean = false;
  /** 401/unknown-stream 交接后正在等待浏览器把请求体传完（继续捕获、不转发）。 */
  authPending: boolean = false;
  /** 永久取消标志（浏览器连接关闭 / 请求体超限 / 协议错误）；prepareForReplay 绝不复位它。 */
  cancelled: boolean = false;
  requestBodyComplete: boolean = false;
  replayable: boolean = true;
  capturedBody: Uint8Array[] = [];
  capturedBytes: number = 0;
  private pendingBody: Uint8Array[] = [];
  /** pendingBody 中在共享 8MiB 预算内记账的字节数。 */
  pendingBodyBytes: number = 0;
  private bodyWaiters: Array<() => void> = [];
  private respHeadBuf: Uint8Array = new Uint8Array(0);
  headersParsed: boolean = false;
  wsUpgraded: boolean = false;
  closeAfterResponse: boolean = false;
  /** 正在回放缓存条目：不重复写缓存、不把缓存字节计入 bytesDown。 */
  private cacheReplay: boolean = false;
  private pendingCacheEntry: WebAssetCacheEntry | null = null;
  private cacheCaptureActive: boolean = false;
  private cacheCaptureHead: Uint8Array = new Uint8Array(0);
  private cacheCaptureChunks: Uint8Array[] = [];
  private cacheCaptureBytes: number = 0;
  private cacheCaptureImmutable: boolean = false;
  private cacheCaptureMaxAgeSeconds: number = 0;
  private cacheCaptureStoredAtMs: number = 0;

  constructor(proxy: LoopbackProxy, conn: BrowserConnection, parsed: ParsedRequest, id: number) {
    this.proxy = proxy;
    this.conn = conn;
    this.id = id;
    this.kind = parsed.kind;
    this.method = parsed.method;
    this.headUpstream = parsed.upstreamHead;
    this.requestClose = parsed.requestClose;
    this.cacheKey = parsed.cacheKey;
    this.cacheEligible = parsed.cacheEligible;
  }

  /** 记录待回放的缓存条目（由 proxy 在 gate 之后命中缓存时调用；不立即写响应）。 */
  attachCachedResponse(entry: WebAssetCacheEntry): void {
    if (this.finished || this.detached || this.cancelled) {
      return;
    }
    this.pendingCacheEntry = entry;
  }

  /**
   * 命中缓存时回放：把缓存保存的原始响应头 + 完整 body + eof 依次喂给与在线流相同的
   * handleData / handleEof 状态机（响应头改写、Connection 决策、keep-alive/管线化行为完全复用）。
   */
  replayCachedIfPending(): void {
    const entry: WebAssetCacheEntry | null = this.pendingCacheEntry;
    this.pendingCacheEntry = null;
    if (entry === null || this.finished || this.detached || this.cancelled || this.conn.isClosed()) {
      return;
    }
    this.cacheReplay = true;
    this.handleData(entry.head);
    const body: Uint8Array = entry.body;
    const chunkBytes: number = 64 * 1024;
    for (let off: number = 0; off < body.byteLength && !this.finished && !this.detached; off += chunkBytes) {
      const end: number = Math.min(off + chunkBytes, body.byteLength);
      this.handleData(sliceCopy(body, off, end));
    }
    if (!this.finished && !this.detached) {
      this.handleEof();
    }
  }

  /** 放弃响应体缓存捕获并释放已收集的字节（不改变浏览器已收到的内容）。 */
  discardCacheCapture(): void {
    this.cacheCaptureActive = false;
    this.cacheCaptureHead = new Uint8Array(0);
    this.cacheCaptureChunks = [];
    this.cacheCaptureBytes = 0;
    this.cacheCaptureImmutable = false;
    this.cacheCaptureMaxAgeSeconds = 0;
    this.cacheCaptureStoredAtMs = 0;
  }

  private beginCacheCapture(headBytes: Uint8Array, decision: WebAssetResponseDecision,
    storedAtMs: number): void {
    this.discardCacheCapture();
    if (headBytes.byteLength > WEB_ASSET_CACHE_ENTRY_BYTES) {
      return;
    }
    this.cacheCaptureHead = sliceCopy(headBytes, 0, headBytes.byteLength);
    this.cacheCaptureChunks = [];
    this.cacheCaptureBytes = 0;
    this.cacheCaptureImmutable = decision.immutable;
    this.cacheCaptureMaxAgeSeconds = decision.maxAgeSeconds;
    this.cacheCaptureStoredAtMs = storedAtMs;
    this.cacheCaptureActive = true;
  }

  private appendCacheBody(data: Uint8Array): void {
    if (!this.cacheCaptureActive || data.byteLength === 0) {
      return;
    }
    if (this.cacheCaptureHead.byteLength + this.cacheCaptureBytes + data.byteLength >
      WEB_ASSET_CACHE_ENTRY_BYTES) {
      // 超过单项上限：放弃缓存（丢弃缓冲），浏览器侧继续原样流式接收。
      this.discardCacheCapture();
      return;
    }
    const copy: Uint8Array = sliceCopy(data, 0, data.byteLength);
    this.cacheCaptureChunks.push(copy);
    this.cacheCaptureBytes += copy.byteLength;
  }

  /** 仅在宿主→客户端 eof（完整 body）时落缓存；长度与 Content-Length 不符则放弃。 */
  private finishCacheCapture(): void {
    if (!this.cacheCaptureActive) {
      return;
    }
    const key: string | null = this.cacheKey;
    const head: Uint8Array = this.cacheCaptureHead;
    const chunks: Uint8Array[] = this.cacheCaptureChunks;
    const bodyBytes: number = this.cacheCaptureBytes;
    const immutable: boolean = this.cacheCaptureImmutable;
    const maxAgeSeconds: number = this.cacheCaptureMaxAgeSeconds;
    const storedAtMs: number = this.cacheCaptureStoredAtMs;
    const constraint: number = responseBodyLengthConstraint(latin1Of(head));
    this.discardCacheCapture();
    if (key === null || constraint === -2) {
      return;
    }
    if (constraint >= 0 && bodyBytes !== constraint) {
      return;
    }
    let body: Uint8Array;
    if (chunks.length === 0) {
      body = new Uint8Array(0);
    } else if (chunks.length === 1) {
      body = chunks[0];
    } else {
      body = new Uint8Array(bodyBytes);
      let offset: number = 0;
      for (let i: number = 0; i < chunks.length; i++) {
        body.set(chunks[i], offset);
        offset += chunks[i].byteLength;
      }
    }
    this.proxy.storeCacheEntry(key, head, body, storedAtMs, immutable, maxAgeSeconds);
  }

  onTunnelData(stream: WebTunnelStream, data: Uint8Array): void {
    this.handleData(data);
  }

  onTunnelEof(stream: WebTunnelStream): void {
    this.handleEof();
    this.proxy.onStreamGone();
  }

  onTunnelAbort(stream: WebTunnelStream, reason: string, byHost: boolean): void {
    this.handleAbort(reason, byHost);
    this.proxy.onStreamGone();
  }

  /** 请求体原始字节：捕获（≤256KiB 供重放）+ 转发（或 401 恢复期间只捕获不转发）。 */
  appendBodyPart(data: Uint8Array): void {
    if (data.byteLength === 0 || this.finished || this.cancelled) {
      return;
    }
    const chunk: Uint8Array = sliceCopy(data, 0, data.byteLength);
    if (this.replayable) {
      if (this.capturedBytes + chunk.byteLength <= REPLAY_BODY_LIMIT) {
        this.capturedBody.push(chunk);
        this.capturedBytes += chunk.byteLength;
      } else {
        // 超过 256KiB：放弃重放捕获（释放已收集的副本引用；当前正常请求仍继续转发）。
        this.replayable = false;
        this.capturedBody = [];
        this.capturedBytes = 0;
      }
    }
    this.proxy.noteBytesUp(chunk.byteLength);
    if (this.authPending) {
      // S2①：401/unknown-stream 恢复中，停止转发但继续捕获；超限立即 502。
      if (!this.replayable) {
        this.proxy.onRecoveryBodyTooLarge(this);
      }
      return;
    }
    if (this.stream !== null) {
      if (!this.stream.write(chunk)) {
        this.proxy.onExchangeBufferOverflow(this);
      }
      return;
    }
    const budget: WebTunnelBufferBudget = this.proxy.bufferBudget();
    if (!budget.reserve(chunk.byteLength)) {
      this.proxy.onExchangeBufferOverflow(this);
      return;
    }
    this.pendingBody.push(chunk);
    this.pendingBodyBytes += chunk.byteLength;
  }

  /** 请求体已收完（CL 收满 / chunked 终止 / 无 body）。仅保留状态并唤醒等待者，绝不发 http eof（B0）。 */
  markBodyComplete(): void {
    if (this.requestBodyComplete) {
      return;
    }
    this.requestBodyComplete = true;
    this.wakeBodyWaiters();
  }

  /** 等待请求体收完（或取消/超限/协议错误时被唤醒）；调用方醒后需检查 cancelled/finished。 */
  waitBodyDrained(): Promise<void> {
    if (this.requestBodyComplete || this.finished || this.cancelled) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve: () => void): void => {
      this.bodyWaiters.push(resolve);
    });
  }

  wakeBodyWaiters(): void {
    if (this.bodyWaiters.length === 0) {
      return;
    }
    const waiters: Array<() => void> = this.bodyWaiters;
    this.bodyWaiters = [];
    for (let i: number = 0; i < waiters.length; i++) {
      try {
        waiters[i]();
      } catch (e) {
        // 唤醒异常不影响其它等待者。
      }
    }
  }

  /** 释放 pendingBody 在共享预算中的记账（取消/超限/收尾时）。 */
  clearPendingBody(): void {
    if (this.pendingBodyBytes > 0) {
      this.proxy.bufferBudget().release(this.pendingBodyBytes);
      this.pendingBodyBytes = 0;
    }
    this.pendingBody = [];
  }

  /** 挂接新开的隧道流：发 head → 释放 pending 预算并移交流队列；http 绝不发 eof。 */
  attachStream(stream: WebTunnelStream): void {
    if (this.finished || this.detached || this.cancelled) {
      return;
    }
    this.stream = stream;
    if (!stream.sendHead(this.headUpstream)) {
      this.handleEof();
      this.proxy.onStreamGone();
      return;
    }
    const budget: WebTunnelBufferBudget = this.proxy.bufferBudget();
    while (this.pendingBody.length > 0) {
      const chunk: Uint8Array | undefined = this.pendingBody.shift();
      if (chunk === undefined) {
        break;
      }
      this.pendingBodyBytes = Math.max(0, this.pendingBodyBytes - chunk.byteLength);
      budget.release(chunk.byteLength);
      if (this.finished || this.cancelled || this.detached) {
        return;
      }
      if (!stream.write(chunk)) {
        this.proxy.onExchangeBufferOverflow(this);
        return;
      }
    }
    // B0：http 流一律不发 tunnel.eof（请求体边界由 Content-Length / chunked 定界）。
  }

  /**
   * 401/unknown-stream 重放前：校验未取消并把捕获的原始请求体重新计入 8MiB 预算。
   * 返回 false 表示已取消或预算不足（调用方按 502 收尾）。
   */
  canReplayForReauth(): boolean {
    if (this.kind === 'ws') {
      return true;
    }
    return this.replayable && this.requestBodyComplete && !this.cancelled;
  }

  prepareForReplay(): boolean {
    if (this.cancelled || this.finished || this.conn.isClosed()) {
      return false;
    }
    const total: number = this.capturedBytes;
    if (total > 0 && !this.proxy.bufferBudget().reserve(total)) {
      return false;
    }
    this.pendingBody = this.capturedBody.slice();
    this.pendingBodyBytes = total;
    this.reauthDepth += 1;
    this.finished = false;
    this.detached = false;
    this.authPending = false;
    this.stream = null;
    this.respHeadBuf = new Uint8Array(0);
    this.headersParsed = false;
    this.wsUpgraded = false;
    this.closeAfterResponse = false;
    this.cacheReplay = false;
    this.pendingCacheEntry = null;
    this.discardCacheCapture();
    return true;
  }

  /** 401/unknown-stream 交接：忽略旧流回调，但继续接收浏览器请求体用于捕获。 */
  beginReauthHandoff(): void {
    this.detached = true;
    this.authPending = true;
    this.stream = null;
    this.respHeadBuf = new Uint8Array(0);
    this.pendingCacheEntry = null;
    this.discardCacheCapture();
  }

  /** 缓冲超限（S4）：abort 流并置永久取消；浏览器响应由代理统一 502/断连。 */
  abortForOverflow(): void {
    const s: WebTunnelStream | null = this.stream;
    this.stream = null;
    this.finished = true;
    this.detached = true;
    this.authPending = false;
    this.cancelled = true;
    this.clearPendingBody();
    this.wakeBodyWaiters();
    this.discardCacheCapture();
    this.pendingCacheEntry = null;
    if (s !== null && s.state === 'open') {
      s.abort('client-abort');
    }
  }

  /** 浏览器请求体分帧协议错误：abort 流（client-abort）并永久结束本 exchange。 */
  abortByBadRequestBody(): void {
    const s: WebTunnelStream | null = this.stream;
    this.stream = null;
    this.finished = true;
    this.detached = true;
    this.authPending = false;
    this.cancelled = true;
    this.clearPendingBody();
    this.wakeBodyWaiters();
    this.discardCacheCapture();
    this.pendingCacheEntry = null;
    if (s !== null && s.state === 'open') {
      s.abort('client-abort');
    }
  }

  private forwardBytesToBrowser(data: Uint8Array, ackBytes: number): void {
    const s: WebTunnelStream | null = this.stream;
    if (!this.cacheReplay) {
      // bytesDown 只表示从隧道收到的字节；缓存回放不得计入。
      this.proxy.noteBytesDown(ackBytes);
    }
    this.conn.writeBytes(data, (): void => {
      if (s !== null) {
        s.ackDelivered(ackBytes);
      }
    });
  }

  private handleData(data: Uint8Array): void {
    if (this.finished || this.detached) {
      return;
    }
    if (this.headersParsed) {
      // 响应头之后：字节原样转交浏览器（ws 升级后含所有 WS 帧/双向原始字节）。
      this.appendCacheBody(data);
      this.forwardBytesToBrowser(data, data.byteLength);
      return;
    }
    this.respHeadBuf = concatBytes(this.respHeadBuf, data);
    this.processResponseBuffer();
  }

  /** 响应头非法/超限：abort 流并在未回头部时回 502。 */
  private failBadResponse(): void {
    const s: WebTunnelStream | null = this.stream;
    this.stream = null;
    this.respHeadBuf = new Uint8Array(0);
    this.finished = true;
    this.detached = true;
    this.authPending = false;
    this.cancelled = true;
    this.clearPendingBody();
    this.wakeBodyWaiters();
    this.discardCacheCapture();
    this.pendingCacheEntry = null;
    if (s !== null && s.state === 'open') {
      s.abort('client-abort');
    }
    this.proxy.noteAborted();
    this.conn.sendHttpError(502);
  }

  private processResponseBuffer(): void {
    while (!this.finished && !this.detached) {
      const raw: string = latin1Of(this.respHeadBuf);
      const sep: number = raw.indexOf('\r\n\r\n');
      if (sep < 0) {
        if (this.respHeadBuf.byteLength > MAX_RESPONSE_HEAD_BYTES) {
          this.failBadResponse();
        }
        return;
      }
      const headEnd: number = sep + 4;
      const headStr: string = raw.substring(0, headEnd);
      const restStr: string = raw.substring(headEnd);
      const headBytes: Uint8Array = bytesOfLatin1(headStr);
      this.respHeadBuf = bytesOfLatin1(restStr);
      const parsed = parseResponseHead(headStr);
      if (parsed === null) {
        this.failBadResponse();
        return;
      }
      if (parsed.status === 401) {
        // 401 不转发给浏览器：交给代理停止转发/排空请求体 → 重认证一次 → 重放。
        this.respHeadBuf = new Uint8Array(0);
        this.proxy.handleUnauthorized(this).catch((e: Error): void => {
          // handleUnauthorized 内部已处理所有失败路径。
        });
        return;
      }
      if (parsed.status >= 100 && parsed.status < 200 && parsed.status !== 101) {
        // 1xx（非 101）：同样只做 Set-Cookie 删除 / 同源 Location 改写，不补 Connection: close；
        // 其余逐字透传，随后继续解析最终响应头。
        const interim: TunnelResponseRewriteResult | null = rewriteResponseHead(headStr,
          this.proxy.getSessionOrigin(), this.proxy.getPort(), this.proxy.getPrefix(),
          this.method, false, true);
        if (interim === null) {
          this.failBadResponse();
          return;
        }
        this.forwardBytesToBrowser(bytesOfLatin1(interim.text), headBytes.byteLength);
        if (this.respHeadBuf.byteLength === 0) {
          return;
        }
        continue;
      }
      const isWs: boolean = this.kind === 'ws';
      if (isWs && parsed.status === 101) {
        // 升级响应原样直穿（不解析/不重写 101 头）。
        this.headersParsed = true;
        this.wsUpgraded = true;
        this.closeAfterResponse = true;
        this.proxy.noteFinalStatus(101);
        this.proxy.noteWsUpgrade();
        this.forwardBytesToBrowser(headBytes, headBytes.byteLength);
        if (this.respHeadBuf.byteLength > 0) {
          const rest: Uint8Array = this.respHeadBuf;
          this.respHeadBuf = new Uint8Array(0);
          this.forwardBytesToBrowser(rest, rest.byteLength);
        }
        return;
      }
      const origin: string = this.proxy.getSessionOrigin();
      const rewritten: TunnelResponseRewriteResult | null = rewriteResponseHead(headStr, origin,
        this.proxy.getPort(), this.proxy.getPrefix(), this.method, this.requestClose);
      if (rewritten === null) {
        this.failBadResponse();
        return;
      }
      this.headersParsed = true;
      // 参考口径：mustClose 只由请求 Connection: close 或「无 CL/TE 且非 HEAD」兜底决定；
      // ws 非 101 响应（升级失败）固定关闭浏览器侧。
      this.closeAfterResponse = rewritten.mustClose || isWs;
      // 只有在线响应才尝试写缓存；保存的是**原始上游响应头**（Connection 调整之前），
      // 回放时由 rewriteResponseHead 按当前请求重新决定 Connection。
      if (!this.cacheReplay && this.cacheEligible && this.cacheKey !== null) {
        const cacheDecision: WebAssetResponseDecision = decideWebAssetResponseCacheability(this.method,
          parsed.status, headStr);
        if (cacheDecision.cacheable) {
          this.beginCacheCapture(headBytes, cacheDecision, Date.now());
        }
      }
      this.proxy.noteFinalStatus(rewritten.status);
      this.forwardBytesToBrowser(bytesOfLatin1(rewritten.text), headBytes.byteLength);
      if (this.respHeadBuf.byteLength > 0) {
        const rest: Uint8Array = this.respHeadBuf;
        this.respHeadBuf = new Uint8Array(0);
        this.appendCacheBody(rest);
        this.forwardBytesToBrowser(rest, rest.byteLength);
      }
      return;
    }
  }

  private handleEof(): void {
    if (this.finished || this.detached) {
      return;
    }
    this.stream = null;
    if (!this.headersParsed) {
      // 主机在响应头之前 eof：按 502 收尾（契约 §5.15.6）。
      this.finished = true;
      this.proxy.noteAborted();
      this.conn.sendHttpError(502);
      return;
    }
    if (this.cacheCaptureActive) {
      // 完整 body 已随 eof 收完：落缓存（超限/长度不符时内部放弃）。
      this.finishCacheCapture();
    }
    this.finished = true;
    this.closeAfterResponse = this.closeAfterResponse || this.kind === 'ws';
    this.proxy.noteCompleted();
    this.conn.onExchangeFinished(this);
  }

  private handleAbort(reason: string, byHost: boolean): void {
    this.stream = null;
    this.discardCacheCapture();
    this.pendingCacheEntry = null;
    const counted: boolean = reason === 'client-abort' || reason === 'client-reset' || reason === 'client-stall' ||
      reason === 'client-idle' || reason === 'seq-gap' || reason === 'unknown-stream' ||
      isHostAbortReason(reason);
    if (counted) {
      // 已知 abort reason 分类计数；即使请求已被取消/分离，client-abort 仍计入统计。
      this.proxy.noteAbortReason(reason);
    }
    if (this.finished || this.detached) {
      return;
    }
    if (byHost && reason === 'unknown-stream' && !this.headersParsed) {
      // 宿主会话被静默 reset：与 401 同口径——拆全部流、重开一次 web.session 并重放（仅一次）。
      this.proxy.handleUnauthorized(this).catch((e: Error): void => {
        // handleUnauthorized 内部已兜底失败路径。
      });
      return;
    }
    this.finished = true;
    this.proxy.noteAborted();
    if (this.proxy.isStopping() || this.proxy.isReauthInFlight()) {
      this.conn.closeNow();
      return;
    }
    if (!this.headersParsed) {
      // 响应头之前 abort → 502（统一带 Connection: close）。
      this.conn.sendHttpError(502);
      return;
    }
    // 响应头已经送出：body 中途 abort → 立即断开浏览器侧连接（不伪造结尾）。
    this.conn.closeNow();
  }
}

/**
 * 回环代理（契约 §5.15.6）。一次 start 对应一个随机端口 + 随机 prefix；stop 后不可复用，
 * 控制器每次前台生命周期新建实例。
 */
export class LoopbackProxy {
  private tunnel: WebTunnelClient;
  private onFatal: (reason: string) => void;
  /** 由 WebRemoteController 跨会话持有的不可变静态资源缓存；代理自身不创建缓存。 */
  private assetCache: WebAssetCache;
  /** 宿主身份（远程档案的配对 channel）；为空时禁用缓存（不拿 port/origin 兜底）。 */
  private hostIdentity: string;
  private server: socket.TCPSocketServer | null = null;
  private acceptHandler: (conn: socket.TCPSocketConnection) => void;
  private port: number = 0;
  private prefix: string = '';
  private running: boolean = false;
  private stopping: boolean = false;
  private closed: boolean = false;
  private fatalNotified: boolean = false;
  private conns: Map<number, BrowserConnection> = new Map<number, BrowserConnection>();
  private nextConnId: number = 1;
  private nextExId: number = 1;
  private waitQueue: ProxyExchange[] = [];
  private reauthInFlight: boolean = false;
  private statsData: StatsData = {
    requests: 0,
    responses: 0,
    wsUpgrades: 0,
    gateRejected: 0,
    gateRejectedPaths: [],
    status502: 0,
    status503: 0,
    reauths: 0,
    replays: 0,
    unauthorized: 0,
    seqGap: 0,
    stall: 0,
    clientIdle: 0,
    bufferOverflows: 0,
    abortsByReason: {
      clientAbort: 0,
      clientReset: 0,
      clientStall: 0,
      clientIdle: 0,
      seqGap: 0,
      unknownStream: 0,
      other: 0
    },
    completed: 0,
    aborted: 0,
    bytesUp: 0,
    bytesDown: 0
  };

  constructor(tunnel: WebTunnelClient, onFatal: (reason: string) => void, assetCache: WebAssetCache,
    hostIdentity: string) {
    this.tunnel = tunnel;
    this.onFatal = onFatal;
    this.assetCache = assetCache;
    this.hostIdentity = hostIdentity;
    this.acceptHandler = (conn: socket.TCPSocketConnection): void => {
      this.onAccept(conn);
    };
  }

  /** 启动回环监听（仅 127.0.0.1 随机端口；port 0 优先，失败时高位端口随机重试）。 */
  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    if (this.tunnel.getSession() === null) {
      throw new Error('no web session');
    }
    this.stopping = false;
    this.closed = false;
    // 每次启动新 prefix：20 字节 CSPRNG → 40 位 hex（160 bit，字符集 [A-Za-z0-9_-]）。
    this.prefix = toHex(randomBytes(20));
    let boundPort: number = await this.tryListen(0);
    if (boundPort <= 0) {
      for (let i: number = 0; i < HIGH_PORT_ATTEMPTS && boundPort <= 0 && !this.closed; i++) {
        const candidate: number = HIGH_PORT_MIN + Math.floor(Math.random() * HIGH_PORT_RANGE);
        boundPort = await this.tryListen(candidate);
      }
    }
    if (boundPort <= 0 || this.closed) {
      if (this.server !== null) {
        this.closeServer();
      }
      throw new Error('proxy-bind-failed');
    }
    this.port = boundPort;
    this.running = true;
    // 安全：日志不输出代理 port / prefix / URL。
    logDshrc(TAG, 'info', 'loopback proxy started');
  }

  private async tryListen(port: number): Promise<number> {
    let srv: socket.TCPSocketServer;
    try {
      srv = socket.constructTCPSocketServerInstance();
    } catch (e) {
      return 0;
    }
    const addr: connection.NetAddress = {
      address: LOOPBACK_ADDR,
      port: port,
      family: 1
    };
    try {
      await srv.listen(addr);
    } catch (e) {
      try {
        srv.close().catch((err: BusinessError): void => {
          // ignore
        });
      } catch (err) {
        // ignore
      }
      return 0;
    }
    let assigned: number = 0;
    try {
      const local: connection.NetAddress = await srv.getLocalAddress();
      if (local !== undefined && local !== null && local.port !== undefined && local.port > 0) {
        assigned = local.port;
      }
    } catch (e) {
      assigned = 0;
    }
    if (port > 0) {
      assigned = port;
    }
    if (assigned <= 0 || assigned > 65535) {
      try {
        srv.close().catch((err: BusinessError): void => {
          // ignore
        });
      } catch (err) {
        // ignore
      }
      return 0;
    }
    try {
      srv.on('connect', this.acceptHandler);
    } catch (e) {
      try {
        srv.close().catch((err: BusinessError): void => {
          // ignore
        });
      } catch (err) {
        // ignore
      }
      return 0;
    }
    this.server = srv;
    return assigned;
  }

  entryUrl(): string {
    return 'http://' + LOOPBACK_ADDR + ':' + this.port.toString() + '/' + this.prefix + '/';
  }

  getPort(): number {
    return this.port;
  }

  getPrefix(): string {
    return this.prefix;
  }

  isRunning(): boolean {
    return this.running;
  }

  isStopping(): boolean {
    return this.stopping;
  }

  isReauthInFlight(): boolean {
    return this.reauthInFlight;
  }

  getSessionOrigin(): string {
    const s: WebTunnelSession | null = this.tunnel.getSession();
    return s !== null ? s.origin : '';
  }

  /** 共享缓冲预算（pendingBody + stream.queue + headerBuf 合计 ≤ 8MiB）。 */
  bufferBudget(): WebTunnelBufferBudget {
    return this.tunnel.bufferBudget();
  }

  nextExchangeId(): number {
    const id: number = this.nextExId;
    this.nextExId += 1;
    return id;
  }

  stats(): LoopbackProxyStats {
    const cacheStats: WebAssetCacheStats = this.assetCache.stats();
    return {
      requests: this.statsData.requests,
      responses: this.statsData.responses,
      wsUpgrades: this.statsData.wsUpgrades,
      activeStreams: this.tunnel.activeStreamCount(),
      queued: this.waitQueue.length,
      gateRejected: this.statsData.gateRejected,
      gateRejectedPaths: this.statsData.gateRejectedPaths.slice(),
      rejectedPaths: this.statsData.gateRejectedPaths.slice(),
      status502: this.statsData.status502,
      status503: this.statsData.status503,
      reauths: this.statsData.reauths,
      replays: this.statsData.replays,
      unauthorized: this.statsData.unauthorized,
      seqGap: this.statsData.seqGap,
      stall: this.statsData.stall,
      clientIdle: this.statsData.clientIdle,
      bufferOverflows: this.statsData.bufferOverflows,
      abortsByReason: {
        clientAbort: this.statsData.abortsByReason.clientAbort,
        clientReset: this.statsData.abortsByReason.clientReset,
        clientStall: this.statsData.abortsByReason.clientStall,
        clientIdle: this.statsData.abortsByReason.clientIdle,
        seqGap: this.statsData.abortsByReason.seqGap,
        unknownStream: this.statsData.abortsByReason.unknownStream,
        other: this.statsData.abortsByReason.other
      },
      completed: this.statsData.completed,
      aborted: this.statsData.aborted,
      bytesUp: this.statsData.bytesUp,
      bytesDown: this.statsData.bytesDown,
      cacheHits: cacheStats.hits,
      cacheStores: cacheStats.stores,
      cacheBytes: cacheStats.bytes
    };
  }

  /** 写入缓存（只做有界缓存写入；不写日志、不暴露 key）。 */
  storeCacheEntry(key: string, head: Uint8Array, body: Uint8Array, storedAtMs: number, immutable: boolean,
    maxAgeSeconds: number): boolean {
    return this.assetCache.store(key, head, body, storedAtMs, immutable, maxAgeSeconds);
  }

  noteBytesUp(n: number): void {
    this.statsData.bytesUp += n;
  }

  noteBytesDown(n: number): void {
    this.statsData.bytesDown += n;
  }

  noteCompleted(): void {
    this.statsData.completed += 1;
  }

  noteAborted(): void {
    this.statsData.aborted += 1;
  }

  noteBufferOverflow(): void {
    this.statsData.bufferOverflows += 1;
  }

  /** 记录流级 abort reason 的分类计数（只记计数，不记任何内容）。 */
  noteAbortReason(reason: string): void {
    const byReason: LoopbackAbortReasonCounts = this.statsData.abortsByReason;
    if (reason === 'seq-gap') {
      this.statsData.seqGap += 1;
      byReason.seqGap += 1;
    } else if (reason === 'client-stall') {
      this.statsData.stall += 1;
      byReason.clientStall += 1;
    } else if (reason === 'client-idle') {
      this.statsData.clientIdle += 1;
      byReason.clientIdle += 1;
    } else if (reason === 'client-abort') {
      byReason.clientAbort += 1;
    } else if (reason === 'client-reset') {
      byReason.clientReset += 1;
    } else if (reason === 'unknown-stream') {
      byReason.unknownStream += 1;
    } else if (isHostAbortReason(reason)) {
      byReason.other += 1;
    }
  }

  noteFinalStatus(status: number): void {
    // 仅记录计数器，不记录响应内容。
    this.statsData.responses += 1;
    if (status === 502) {
      this.statsData.status502 += 1;
    }
    if (status === 503) {
      this.statsData.status503 += 1;
    }
  }

  noteWsUpgrade(): void {
    this.statsData.wsUpgrades += 1;
  }

  noteErrorStatus(status: number): void {
    if (status === 502) {
      this.statsData.status502 += 1;
    } else if (status === 503) {
      this.statsData.status503 += 1;
    }
  }

  private recordRejectedPath(path: string): void {
    let p: string = path;
    if (p.length === 0) {
      return;
    }
    // 安全：统计/日志绝不出现代理 prefix（即便被拒请求本身带了它）；无前缀诊断路径保持不变。
    if (this.prefix.length > 0 && p.indexOf(this.prefix) >= 0) {
      p = p.split(this.prefix).join('<prefix>');
    }
    if (p.length > MAX_REJECTED_PATH_CHARS) {
      p = p.substring(0, MAX_REJECTED_PATH_CHARS);
    }
    const paths: string[] = this.statsData.gateRejectedPaths;
    const dup: number = paths.indexOf(p);
    if (dup >= 0) {
      paths.splice(dup, 1);
    }
    paths.push(p);
    while (paths.length > MAX_REJECTED_PATHS) {
      paths.shift();
    }
  }

  private emptyParsedRequest(status: number): ParsedRequest {
    return {
      ok: false,
      status: status,
      upstreamHead: '',
      kind: 'http',
      method: '',
      bodyMode: 'none',
      contentLength: 0,
      requestClose: true,
      bodyComplete: true,
      cacheKey: null,
      cacheEligible: false
    };
  }

  /** 不完整/畸形请求头超过 128KiB 缓冲上限：按 400 门禁拒绝计数并尽量记录不含 query 的 path。 */
  rejectIncompleteHead(buf: Uint8Array): void {
    this.statsData.gateRejected += 1;
    const path: string = bestEffortGatePath(latin1Of(buf));
    let diagnosticPath: string = path;
    if (diagnosticPath.length === 0) {
      diagnosticPath = '<malformed>';
    } else if (!diagnosticPath.startsWith('/') && diagnosticPath !== '*') {
      diagnosticPath = '<other>';
    }
    this.recordRejectedPath(diagnosticPath);
  }

  /**
   * 门禁/请求头解析（纯逻辑在 webtunnel-plan.gateHttpRequest）。
   * 所有拒绝（400/404）都计入 gateRejected 并记录诊断 path（只到 `?` 之前、无 header/body/query）；
   * 统计里绝不出现代理 port/prefix（CONNECT 记占位符）。
   */
  parseRequestHead(headBytes: Uint8Array): ParsedRequest {
    const decision: TunnelGateDecision = gateHttpRequest(utf8Decode(headBytes), this.port, this.prefix);
    if (!decision.ok) {
      this.statsData.gateRejected += 1;
      let diagnosticPath: string = decision.path;
      if (decision.reason === 'connect') {
        diagnosticPath = '<connect>';
      } else if (diagnosticPath.length === 0) {
        diagnosticPath = '<malformed>';
      } else if (!diagnosticPath.startsWith('/') && diagnosticPath !== '*') {
        diagnosticPath = '<other>';
      }
      this.recordRejectedPath(diagnosticPath);
      return this.emptyParsedRequest(decision.status);
    }
    this.statsData.requests += 1;
    // 门禁已通过后才分析请求侧缓存条件并派生 key（gate 拒绝的请求不会到达这里）。
    const requestInfo: WebAssetRequestInfo = analyzeWebAssetRequest(decision.tunnelHead, decision.method,
      decision.strippedTarget, decision.isWs, decision.bodyMode, decision.bodyRemaining);
    let cacheKey: string | null = null;
    if (requestInfo.eligible) {
      cacheKey = deriveWebAssetCacheKey(this.hostIdentity, requestInfo.target, requestInfo.acceptEncoding);
    }
    return {
      ok: true,
      status: 200,
      upstreamHead: decision.tunnelHead,
      kind: decision.isWs ? 'ws' : 'http',
      method: decision.method,
      bodyMode: decision.isWs ? 'none' : decision.bodyMode,
      contentLength: decision.bodyMode === 'length' ? decision.bodyRemaining : 0,
      requestClose: decision.connClose,
      bodyComplete: decision.bodyComplete,
      cacheKey: cacheKey,
      cacheEligible: cacheKey !== null
    };
  }

  private onAccept(conn: socket.TCPSocketConnection): void {
    if (this.stopping || this.closed) {
      try {
        conn.close().catch((e: BusinessError): void => {
          // ignore
        });
      } catch (e) {
        // ignore
      }
      return;
    }
    const id: number = this.nextConnId;
    this.nextConnId += 1;
    const bc: BrowserConnection = new BrowserConnection(id, this, conn);
    this.conns.set(id, bc);
  }

  onBrowserClosed(conn: BrowserConnection): void {
    this.conns.delete(conn.id);
  }

  /** 三类缓冲超限（S4）：abort(client-abort) + 浏览器 502/断连 + 只记超限次数。 */
  onExchangeBufferOverflow(exchange: ProxyExchange): void {
    if (exchange.finished) {
      return;
    }
    this.noteBufferOverflow();
    const headersSent: boolean = exchange.headersParsed;
    exchange.abortForOverflow();
    if (headersSent || exchange.conn.isClosed()) {
      exchange.conn.closeNow();
    } else {
      exchange.conn.sendHttpError(502);
    }
    this.pumpWaitQueue();
  }

  /** 401/unknown-stream 恢复期间请求体超过 256KiB 重放上限：立即 502 收尾（不标记 unauthorized）。 */
  onRecoveryBodyTooLarge(exchange: ProxyExchange): void {
    if (exchange.finished) {
      return;
    }
    exchange.finished = true;
    exchange.detached = true;
    exchange.authPending = false;
    exchange.cancelled = true;
    exchange.clearPendingBody();
    exchange.wakeBodyWaiters();
    exchange.conn.sendHttpError(502);
    this.pumpWaitQueue();
  }

  /** 浏览器关闭连接：取消该 exchange；http 活流 abort(client-abort)，ws 活流发 tunnel.eof。 */
  cancelExchange(exchange: ProxyExchange): void {
    const wasFinished: boolean = exchange.finished;
    exchange.cancelled = true;
    exchange.wakeBodyWaiters();
    exchange.discardCacheCapture();
    if (wasFinished) {
      return;
    }
    exchange.finished = true;
    exchange.detached = true;
    exchange.authPending = false;
    const s: WebTunnelStream | null = exchange.stream;
    exchange.stream = null;
    exchange.clearPendingBody();
    if (exchange.queued) {
      exchange.queued = false;
      const idx: number = this.waitQueue.indexOf(exchange);
      if (idx >= 0) {
        this.waitQueue.splice(idx, 1);
      }
    }
    if (s !== null && s.state === 'open') {
      if (exchange.kind === 'ws') {
        // B0 / 契约 §5.15.2：ws 保留半关闭语义（浏览器关闭 → eof）。
        s.eof();
      } else {
        s.abort('client-abort');
      }
    }
    this.pumpWaitQueue();
  }

  /** 活流未达 maxStreams → 直接开流；否则 FIFO 排队（上限 32，超出 503 只计一次）。 */
  enqueueOrStart(exchange: ProxyExchange): void {
    if (this.stopping || this.closed) {
      exchange.finished = true;
      exchange.conn.closeNow();
      return;
    }
    // 缓存命中：不开隧道流、不占 stream id、不进排队；响应在请求状态就绪后经同一状态机回放。
    const cacheKey: string | null = exchange.cacheKey;
    if (cacheKey !== null && exchange.cacheEligible) {
      const cached: WebAssetCacheEntry | null = this.assetCache.lookup(cacheKey, Date.now());
      if (cached !== null) {
        exchange.attachCachedResponse(cached);
        return;
      }
    }
    const limits = this.tunnel.getLimits();
    const maxStreams: number = limits !== null ? limits.maxStreams : 0;
    const blocked: boolean = this.waitQueue.length > 0 || this.reauthInFlight || !this.tunnel.hasSession();
    if (!blocked && limits !== null && this.tunnel.activeStreamCount() < maxStreams) {
      this.startExchangeStream(exchange);
      return;
    }
    if (this.waitQueue.length >= MAX_QUEUE) {
      exchange.finished = true;
      exchange.conn.sendHttpError(503); // noteErrorStatus 统一计一次 status503（S3）
      return;
    }
    exchange.queued = true;
    this.waitQueue.push(exchange);
  }

  private startExchangeStream(exchange: ProxyExchange): void {
    if (exchange.finished || exchange.detached || exchange.cancelled || this.stopping || this.closed) {
      return;
    }
    let stream: WebTunnelStream;
    try {
      stream = this.tunnel.openStream(exchange.kind, exchange);
    } catch (e) {
      exchange.finished = true;
      exchange.detached = true;
      exchange.conn.sendHttpError(502);
      return;
    }
    exchange.attachStream(stream);
  }

  onStreamGone(): void {
    this.pumpWaitQueue();
  }

  private pumpWaitQueue(): void {
    if (this.stopping || this.closed || this.reauthInFlight || !this.tunnel.hasSession()) {
      return;
    }
    const limits = this.tunnel.getLimits();
    if (limits === null) {
      return;
    }
    while (this.waitQueue.length > 0 && this.tunnel.activeStreamCount() < limits.maxStreams) {
      const ex: ProxyExchange | undefined = this.waitQueue.shift();
      if (ex === undefined) {
        break;
      }
      ex.queued = false;
      if (ex.finished || ex.detached || ex.cancelled || ex.conn.isClosed()) {
        ex.clearPendingBody();
        continue;
      }
      this.startExchangeStream(ex);
    }
  }

  /**
   * 401 / 宿主 unknown-stream：拆全部流（在途流发 client-reset）、重新 web.session 一次并重放。
   * - 请求体未收完时先停止转发、继续从浏览器读完并捕获原始字节（≤256KiB）再重放；
   * - 浏览器关闭的 exchange 不复活、不误判 unauthorized；重放仍 401 → unauthorized 停代理。
   */
  async handleUnauthorized(exchange: ProxyExchange): Promise<void> {
    if (this.stopping || this.closed) {
      return;
    }
    if (exchange.cancelled || exchange.conn.isClosed()) {
      exchange.finished = true;
      exchange.detached = true;
      exchange.authPending = false;
      exchange.clearPendingBody();
      return;
    }
    if (exchange.reauthDepth >= 1) {
      this.failUnauthorized(exchange);
      return;
    }
    if (this.reauthInFlight) {
      // 并发 401 理论上不应出现（第一条已拆全部流）；保守 502，不重复重认证。
      exchange.finished = true;
      exchange.detached = true;
      exchange.authPending = false;
      exchange.clearPendingBody();
      exchange.conn.sendHttpError(502);
      return;
    }
    this.reauthInFlight = true;
    exchange.beginReauthHandoff();
    // 契约补订：401/unknown-stream 拆流时对在途流发 tunnel.abort{reason:"client-reset"}。
    this.tunnel.abortAllStreams('client-reset');
    // S2①：http 请求体未收完 → 停止转发，继续读完并捕获原始请求体（≤256KiB）再重放。
    if (exchange.kind === 'http' && !exchange.requestBodyComplete) {
      await exchange.waitBodyDrained();
    }
    if (this.stopping || this.closed) {
      this.reauthInFlight = false;
      return;
    }
    let nextSession: WebTunnelSession;
    try {
      nextSession = await this.tunnel.openSession();
    } catch (e) {
      if (this.stopping || this.closed) {
        this.reauthInFlight = false;
        return;
      }
      this.reauthInFlight = false;
      const err: Error = e as Error;
      const reason: string = err !== null && err.message !== undefined ? err.message : 'web-session-failed';
      const alive: boolean = !exchange.cancelled && !exchange.conn.isClosed();
      exchange.finished = true;
      exchange.detached = true;
      exchange.authPending = false;
      exchange.clearPendingBody();
      if (alive) {
        exchange.conn.writeSimpleError(502);
      }
      this.shutdown('reauth:' + reason, alive ? exchange.conn : null, true, 'client-reset');
      this.notifyFatal(reason);
      return;
    }
    if (this.stopping || this.closed) {
      this.reauthInFlight = false;
      return;
    }
    this.reauthInFlight = false;
    this.statsData.reauths += 1;
    // openSession 成功即代表新 limits/origin 已生效；后续请求严格使用新会话回包值。
    void nextSession;
    if (exchange.cancelled || exchange.conn.isClosed()) {
      // S2②：浏览器连接已关的 exchange 不得被重放复活，也不得判整页 unauthorized。
      exchange.finished = true;
      exchange.detached = true;
      exchange.authPending = false;
      exchange.clearPendingBody();
      this.pumpWaitQueue();
      return;
    }
    if (exchange.finished) {
      // 恢复期间已因 256KiB 超限/协议错误回过 502 并收尾。
      this.pumpWaitQueue();
      return;
    }
    const canReplay: boolean = exchange.kind === 'ws' ? true : exchange.canReplayForReauth();
    if (!canReplay) {
      exchange.finished = true;
      exchange.detached = true;
      exchange.authPending = false;
      exchange.clearPendingBody();
      exchange.conn.sendHttpError(502);
      this.pumpWaitQueue();
      return;
    }
    if (!exchange.prepareForReplay()) {
      this.onExchangeBufferOverflow(exchange);
      return;
    }
    this.statsData.replays += 1;
    this.startExchangeStream(exchange);
    // 重认证期间排队的新请求现在可以按 FIFO 补位（最多补到 maxStreams）。
    this.pumpWaitQueue();
  }

  /** 重放仍 401/unknown-stream：标记 unauthorized、502 回当前浏览器，并停止代理。 */
  private failUnauthorized(exchange: ProxyExchange): void {
    if (this.stopping || this.closed) {
      return;
    }
    if (exchange.cancelled || exchange.conn.isClosed()) {
      // S2②：浏览器已关不得把整页判 unauthorized。
      exchange.finished = true;
      exchange.detached = true;
      exchange.authPending = false;
      exchange.stream = null;
      exchange.clearPendingBody();
      this.pumpWaitQueue();
      return;
    }
    exchange.finished = true;
    exchange.detached = true;
    exchange.authPending = false;
    exchange.stream = null;
    exchange.clearPendingBody();
    exchange.conn.writeSimpleError(502);
    // 401 拆流：在途流统一发 client-reset；随后 web.close 收会话。
    this.shutdown('unauthorized', exchange.conn, true, 'client-reset');
    this.notifyFatal('unauthorized');
  }

  private notifyFatal(reason: string): void {
    if (this.fatalNotified) {
      return;
    }
    this.fatalNotified = true;
    try {
      this.onFatal(reason);
    } catch (e) {
      // 回调异常不影响代理清理。
    }
  }

  private closeServer(): void {
    const srv: socket.TCPSocketServer | null = this.server;
    this.server = null;
    if (srv === null) {
      return;
    }
    try {
      srv.off('connect');
    } catch (e) {
      // ignore
    }
    try {
      srv.close().catch((e: BusinessError): void => {
        // ignore
      });
    } catch (e) {
      // ignore
    }
  }

  /**
   * 停止代理：拆全部流（abortReason 默认 client-abort；401 失败路径传 client-reset）、
   * 发 web.close（sendClose=true）、关监听与全部浏览器连接。
   * 401 等失败场景传 graceConn：该连接先刷完已排队的 502 再关闭，其余立即关闭。
   */
  private shutdown(reason: string, graceConn: BrowserConnection | null, sendClose: boolean,
    abortReason: string = 'client-abort'): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stopping = true;
    this.running = false;
    this.reauthInFlight = false;
    this.closeServer();
    // 排队请求全部作废（不再开流）；释放 pendingBody 预算。
    const queued: ProxyExchange[] = this.waitQueue;
    this.waitQueue = [];
    for (let i: number = 0; i < queued.length; i++) {
      const q: ProxyExchange = queued[i];
      if (q.finished) {
        continue;
      }
      q.finished = true;
      q.detached = true;
      q.queued = false;
      q.clearPendingBody();
      q.wakeBodyWaiters();
      if (q.conn !== graceConn) {
        q.conn.closeNow();
      }
    }
    if (sendClose) {
      this.tunnel.abortAllStreams(abortReason);
      this.tunnel.closeSession();
    } else {
      // 链路断开/重连：不发任何消息（§5.15.5），静默销毁全部流。
      this.tunnel.reset('stopped');
    }
    const live: BrowserConnection[] = [];
    this.conns.forEach((c: BrowserConnection): void => {
      live.push(c);
    });
    for (let i: number = 0; i < live.length; i++) {
      if (live[i] !== graceConn) {
        live[i].closeNow();
      }
    }
    if (graceConn !== null && !graceConn.isClosed()) {
      graceConn.closeWhenFlushed();
    }
    // 安全：日志不输出 port/prefix/URL。
    logDshrc(TAG, 'info', 'loopback proxy stopped reason=' + shortToken(reason) +
      ' gateRejected=' + this.statsData.gateRejected.toString());
  }

  /** 前台生命周期停止（页面隐藏 / App 退后台 / 返回原生）：client-abort + web.close + 关监听与连接。 */
  stop(sendClose: boolean = true): void {
    this.shutdown('stop', null, sendClose);
  }

  /**
   * 丢弃一个已过期的代理实例（仅关监听与本实例浏览器连接，绝不触碰共享 TunnelClient）。
   * 用于控制器 runToken 过期后收敛迟到的 start() 结果，避免误关新会话。
   */
  discard(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stopping = true;
    this.running = false;
    this.reauthInFlight = false;
    this.closeServer();
    const queued: ProxyExchange[] = this.waitQueue;
    this.waitQueue = [];
    for (let i: number = 0; i < queued.length; i++) {
      queued[i].finished = true;
      queued[i].detached = true;
      queued[i].queued = false;
      queued[i].clearPendingBody();
      queued[i].wakeBodyWaiters();
    }
    const live: BrowserConnection[] = [];
    this.conns.forEach((c: BrowserConnection): void => {
      live.push(c);
    });
    for (let i: number = 0; i < live.length; i++) {
      live[i].closeNow();
    }
    this.conns.clear();
  }
}
