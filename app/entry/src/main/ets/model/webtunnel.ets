/*
 * Copyright (c) 2026 dukedsh.
 * dsh-remote-control-app Web 隧道客户端（契约 §5.15，v1.4.0）。
 *
 * 职责：
 *  - `web.session` 协商（仅当 `welcome.caps` 含 `volatile` 才发，且标 volatile）；
 *    严格使用回包里的 origin / auth / dshVersion / limits（不写死限额）。
 *  - 多路流 `tunnel.open/head/data/credit/eof/abort`：每流每方向窗口、
 *    累计到窗口一半归还 credit、跨流全局在途上限 + 轮转调度、
 *    每流每方向 seq 从 1 连续、入站 seq 缺口 → abort(seq-gap) 并销毁流、
 *    窗口满且 stallMs（默认 15000）无 credit/data/eof/abort → abort(client-stall)、
 *    http 流 httpIdleMs（取会话 limits）内既无入站帧、本流也无出站进展 → abort(client-idle)
 *    （双向口径补订；ws 不设此兜底）；入站 seq 缺口才用 seq-gap，其它入站违例用 client-abort。
 *  - 缓冲预算：排队请求体 / 流发送队列 / keep-alive 请求头共享 8MiB 硬上限（webtunnel-plan）。
 *  - 生命周期（§5.15.5）：link 代次失效（断线/重连/stop/peer-left）或重新 web.session
 *    立即静默销毁全部流；closeSession() 发 web.close（volatile，无回包）。
 *  - 安全：bearer 只存在 session 对象内存中，绝不写日志；日志只记录 id/kind/字节数/reason。
 */
import { util } from '@kit.ArkTS';
import { logDshrc } from './logger';
import { DshrcLink, dshrcLink } from './link';
import { randomBytes, toHex } from './crypto';
import { MAX_BUFFERED_BYTES } from './webtunnel-plan';
import {
  DshrcMsg,
  DshrcPayload,
  DshrcValue,
  DshrcWebTunnelLimits,
  MSG_TUNNEL_ABORT,
  MSG_TUNNEL_CREDIT,
  MSG_TUNNEL_DATA,
  MSG_TUNNEL_EOF,
  MSG_TUNNEL_HEAD,
  MSG_TUNNEL_OPEN,
  MSG_WEB_CLOSE,
  MSG_WEB_SESSION
} from './protocol';

const TAG: string = 'dshrc-webtunnel';
const DEFAULT_STALL_MS: number = 15000;
const STREAM_ID_PATTERN: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64_PATTERN: RegExp = /^[A-Za-z0-9+/]*={0,2}$/;
const b64: util.Base64Helper = new util.Base64Helper();

/**
 * 回环侧缓冲预算（契约 §5.15.6 补订 / 审查 S4）：
 * `pendingBody` + `WebTunnelStream.queue` + keep-alive `headerBuf` 合计 ≤ 8MiB。
 * 由 WebTunnelClient 与 LoopbackProxy/连接/交换对象共享；只记字节数，不含任何内容。
 */
export class WebTunnelBufferBudget {
  private used: number = 0;
  private limit: number;

  constructor(limit: number = MAX_BUFFERED_BYTES) {
    this.limit = limit > 0 ? limit : MAX_BUFFERED_BYTES;
  }

  reserve(bytes: number): boolean {
    if (bytes <= 0) {
      return true;
    }
    if (this.used + bytes > this.limit) {
      return false;
    }
    this.used += bytes;
    return true;
  }

  release(bytes: number): void {
    if (bytes <= 0) {
      return;
    }
    this.used = Math.max(0, this.used - bytes);
  }

  usedBytes(): number {
    return this.used;
  }

  limitBytes(): number {
    return this.limit;
  }
}

/** 契约 §5.15.1：web.session 失败时 error.message 的六种取值。 */
export const WEB_UNAVAILABLE_MESSAGES: string[] = [
  'no-webserver',
  'no-connection',
  'disabled',
  'no-auth-provider',
  'not-ready',
  'relay-no-volatile'
];

/** 判断 `web.session` 失败 message 是否属于 §5.15.1 的六种 web-unavailable 原因。 */
export function isWebUnavailableMessage(msg: string): boolean {
  return WEB_UNAVAILABLE_MESSAGES.indexOf(msg) >= 0;
}

/** web.session 成功后的会话事实（auth 为 bearer，禁止落日志/落盘）。 */
export interface WebTunnelSession {
  origin: string;
  auth: string;
  dshVersion: string;
  limits: DshrcWebTunnelLimits;
}

/** 环回代理对每条流的事件订阅（由 openStream 时传入）。 */
export interface WebTunnelStreamListener {
  /** 收到一块主机→客户端原始字节（需交给目标 socket 后调用 stream.ackDelivered）。 */
  onTunnelData(stream: WebTunnelStream, data: Uint8Array): void;
  /** 主机方向半关闭（http 响应发完 / ws 上游结束）；流已从客户端表移除。 */
  onTunnelEof(stream: WebTunnelStream): void;
  /** 流出错：byHost=true 时 reason 是宿主原文；false 是本地 abort/reset。 */
  onTunnelAbort(stream: WebTunnelStream, reason: string, byHost: boolean): void;
}

/** 正整数校验（限额/序号/credit 都必须是 JSON 安全正整数）。 */
function isPositiveInt(v: number | undefined): boolean {
  return v !== undefined && typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/** 校验回包 limits 的 8 个字段；任何缺失/非法都判会话不可用（不补默认值）。 */
function validLimits(l: DshrcWebTunnelLimits | undefined): boolean {
  if (l === undefined) {
    return false;
  }
  return isPositiveInt(l.chunkBytes) && isPositiveInt(l.windowBytes) &&
    isPositiveInt(l.maxInFlightBytes) && isPositiveInt(l.maxStreams) &&
    isPositiveInt(l.maxHeadBytes) && isPositiveInt(l.connectTimeoutMs) &&
    isPositiveInt(l.headTimeoutMs) && isPositiveInt(l.httpIdleMs);
}

/** 严格解码 canonical 标准 base64，并校验明文长度 ≤ chunkBytes（契约 §5.15.2 / §5.15.4）。 */
function decodeCanonicalBase64(data: string, maxBytes: number): Uint8Array | null {
  if (typeof data !== 'string' || data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    return null;
  }
  let bytes: Uint8Array;
  try {
    bytes = b64.decodeSync(data, util.Type.BASIC);
  } catch (e) {
    return null;
  }
  if (bytes.byteLength > maxBytes) {
    return null;
  }
  let roundtrip: string;
  try {
    roundtrip = b64.encodeToStringSync(bytes, util.Type.BASIC);
  } catch (e) {
    return null;
  }
  return roundtrip === data ? bytes : null;
}

/** 日志用短 reason：宿主/本地 reason 只允许短 token，避免任意长文本进日志。 */
function safeReason(reason: string): string {
  if (/^[a-zA-Z0-9_-]{1,48}$/.test(reason)) {
    return reason;
  }
  return 'other';
}

/**
 * 一条 Web 隧道流（契约 §5.15.2 / §5.15.4）。
 * 队列与流控状态由 WebTunnelClient 统一调度；proxy 只读事件并调用 write/eof/abort/ackDelivered。
 */
export class WebTunnelStream {
  readonly id: string;
  readonly kind: string;
  readonly listener: WebTunnelStreamListener;
  readonly limits: DshrcWebTunnelLimits;
  /** 本流 client→host 下一个 tunnel.data seq（首帧 1）。 */
  sendSeq: number = 0;
  /** 本流 host→client 下一期待 seq（首帧 1）。 */
  recvSeq: number = 0;
  /** 本流 client→host 已发未归还字节（≤ windowBytes）。 */
  outstanding: number = 0;
  /** 已收未归还 host 字节（交给浏览器 socket 后累计，≥ 窗口一半才回 credit）。 */
  uncredited: number = 0;
  /** open | ended（收到 eof）| aborted | reset（本地生命周期销毁）。 */
  state: string = 'open';
  abortReason: string = '';
  recvEof: boolean = false;
  headSent: boolean = false;
  eofQueued: boolean = false;
  eofSent: boolean = false;
  /** 待发送的原始字节块队列（仅 TunnelClient.pump 消费）。 */
  queue: Uint8Array[] = [];
  queueOffset: number = 0;
  /** 队列中尚未发出的字节数（已在共享缓冲预算中记账）。 */
  queuedBytes: number = 0;
  /** 停滞检测定时器 id（-1 = 未启用）。 */
  stallTimerId: number = -1;
  /** http 无进展兜底定时器 id（镜像宿主 httpIdleMs；ws 不启用）。 */
  idleTimerId: number = -1;
  private client: WebTunnelClient;

  constructor(client: WebTunnelClient, id: string, kind: string, listener: WebTunnelStreamListener,
    limits: DshrcWebTunnelLimits) {
    this.client = client;
    this.id = id;
    this.kind = kind;
    this.listener = listener;
    this.limits = limits;
  }

  /** 发送完整请求头（每流一次，必须在 data 之前；契约 §5.15.2）。 */
  sendHead(head: string): boolean {
    if (this.state !== 'open' || this.headSent || head.length === 0) {
      return false;
    }
    this.headSent = true;
    const ok: boolean = this.client.sendFrame(MSG_TUNNEL_HEAD, { id: this.id, head: head });
    if (ok) {
      // 补订：head 已发也算本流 http 出站进展（双向 client-idle 口径）。
      this.touchOutboundActivity();
    }
    return ok;
  }

  /**
   * 追加本方向字节（由调度器按 chunkBytes / 每流窗口 / 全局在途限额切帧发送）。
   * 数据块在调用方已复制为独占 Uint8Array；队列保持顺序。
   */
  write(data: Uint8Array): boolean {
    if (this.state !== 'open') {
      return false;
    }
    if (data.byteLength === 0) {
      return true;
    }
    if (!this.client.bufferBudget().reserve(data.byteLength)) {
      return false;
    }
    this.queue.push(data);
    this.queuedBytes += data.byteLength;
    this.client.requestPump();
    return true;
  }

  /** 本方向半关闭：队列里的 data 全部发完后再发 tunnel.eof（顺序不变）。 */
  eof(): void {
    if (this.state !== 'open' || this.eofQueued) {
      return;
    }
    this.eofQueued = true;
    this.client.requestPump();
  }

  /** 主动 abort 本流（seq-gap / client-stall / client-abort / client-reset 等）。 */
  abort(reason: string): void {
    if (this.state !== 'open') {
      return;
    }
    this.client.localAbortStream(this, reason);
  }

  /**
   * 接收方向字节已交给浏览器 socket（send Promise 完成）后调用；
   * 累计到窗口一半才回 tunnel.credit（契约 §5.15.4）。
   */
  ackDelivered(bytes: number): void {
    if (this.state !== 'open' || bytes <= 0) {
      return;
    }
    this.uncredited += bytes;
    const threshold: number = Math.max(1, Math.ceil(this.limits.windowBytes / 2));
    if (this.uncredited >= threshold) {
      const n: number = this.uncredited;
      this.uncredited = 0;
      this.client.sendFrame(MSG_TUNNEL_CREDIT, { id: this.id, bytes: n });
    }
  }

  hasQueuedData(): boolean {
    return this.queue.length > 0;
  }

  /** 从队首取 ≤ maxBytes 的切片（不复制；TunnelClient.pump 编码前复制）。 */
  takeQueued(maxBytes: number): Uint8Array | null {
    if (this.queue.length === 0 || maxBytes <= 0) {
      return null;
    }
    const head: Uint8Array = this.queue[0];
    const take: number = Math.min(maxBytes, head.byteLength - this.queueOffset);
    if (take <= 0) {
      this.queue.shift();
      this.queueOffset = 0;
      return null;
    }
    const view: Uint8Array = head.subarray(this.queueOffset, this.queueOffset + take);
    this.queueOffset += take;
    this.queuedBytes = Math.max(0, this.queuedBytes - take);
    this.client.bufferBudget().release(take);
    if (this.queueOffset >= head.byteLength) {
      this.queue.shift();
      this.queueOffset = 0;
    }
    return view;
  }

  clearOutbound(): void {
    if (this.queuedBytes > 0) {
      this.client.bufferBudget().release(this.queuedBytes);
      this.queuedBytes = 0;
    }
    this.queue = [];
    this.queueOffset = 0;
    this.uncredited = 0;
  }

  /**
   * v1.4.0 补订（契约 §5.15.4 / §5.15.6，2026-12-25 设备验证再补订）：http 流无进展兜底。
   * 宿主 reset 不通知在途流；客户端为每条 http 流镜像宿主空闲口径（**双向**）：
   * httpIdleMs（取会话 limits，不写死）内既没有入站帧（data/credit/eof/abort），
   * 本流也没有出站进展（head 已发 / 调度器又发出一块 data）→ abort(client-idle)。
   * ws 长连接不设此超时。
   */
  armIdleTimer(): void {
    if (this.kind !== 'http' || this.state !== 'open') {
      return;
    }
    this.clearIdleTimer();
    const idleMs: number = this.limits.httpIdleMs;
    if (!(idleMs > 0)) {
      return;
    }
    this.idleTimerId = setTimeout((): void => {
      this.idleTimerId = -1;
      if (this.state === 'open' && this.kind === 'http') {
        this.client.localAbortStream(this, 'client-idle');
      }
    }, idleMs);
  }

  /** 收到本流任何入站帧（data/credit/eof/abort）时重置 http 无进展计时。 */
  touchInboundActivity(): void {
    if (this.kind === 'http' && this.state === 'open') {
      this.armIdleTimer();
    }
  }

  /** 本流出站进展（head 已发 / 调度器发出一块 data）同样重置 http 无进展计时。 */
  touchOutboundActivity(): void {
    if (this.kind === 'http' && this.state === 'open') {
      this.armIdleTimer();
    }
  }

  clearIdleTimer(): void {
    if (this.idleTimerId >= 0) {
      clearTimeout(this.idleTimerId);
      this.idleTimerId = -1;
    }
  }

  clearStallTimer(): void {
    if (this.stallTimerId >= 0) {
      clearTimeout(this.stallTimerId);
      this.stallTimerId = -1;
    }
  }

  /** 已发未归还 ≥ 窗口时启用/续期停滞检测，否则清除。 */
  armStallIfNeeded(): void {
    if (this.state !== 'open') {
      this.clearStallTimer();
      return;
    }
    if (this.outstanding >= this.limits.windowBytes) {
      this.armStallTimer();
    } else {
      this.clearStallTimer();
    }
  }

  /** 收到本流任何 credit/data/eof/abort 时续期（仅窗口满时计时）。 */
  touchReceiveActivity(): void {
    if (this.state === 'open' && this.outstanding >= this.limits.windowBytes) {
      this.armStallTimer();
    }
  }

  armStallTimer(): void {
    this.clearStallTimer();
    const stallMs: number = this.client.getStallMs();
    this.stallTimerId = setTimeout((): void => {
      this.stallTimerId = -1;
      if (this.state === 'open' && this.outstanding >= this.limits.windowBytes) {
        this.client.localAbortStream(this, 'client-stall');
      }
    }, stallMs);
  }
}

/**
 * Web 隧道客户端（契约 §5.15.1 / §5.15.2 / §5.15.4）。
 * 通过 DshrcLink 的原始监听器消费 tunnel.*；web.session 的 result 仍走链路 Correlator。
 */
export class WebTunnelClient {
  private link: DshrcLink;
  private session: WebTunnelSession | null = null;
  private limits: DshrcWebTunnelLimits | null = null;
  private streams: Map<string, WebTunnelStream> = new Map<string, WebTunnelStream>();
  private streamCounter: number = 0;
  private globalInFlight: number = 0;
  /** 会话代次：并发/迟到的 web.session 回包不得覆盖或清掉更新的会话。 */
  private sessionEpoch: number = 0;
  /** 实际发出的 web.session 尝试序号：用于判断迟到成功回包是否仍需发 web.close 清孤儿。 */
  private openAttempt: number = 0;
  /** 回环侧三类缓冲共享预算（pendingBody + stream.queue + headerBuf ≤ 8MiB）。 */
  private bufferBudgetValue: WebTunnelBufferBudget = new WebTunnelBufferBudget(MAX_BUFFERED_BYTES);
  private rrCursor: number = 0;
  private pumping: boolean = false;
  private pumpAgain: boolean = false;
  private stallMs: number;
  private rawListener: (m: DshrcMsg) => boolean;
  private resetListener: (reason: string) => void;

  constructor(link: DshrcLink = dshrcLink, stallMs: number = DEFAULT_STALL_MS) {
    this.link = link;
    this.stallMs = stallMs > 0 ? stallMs : DEFAULT_STALL_MS;
    this.rawListener = (m: DshrcMsg): boolean => this.handleMessage(m);
    this.link.addRawListener(this.rawListener);
    this.resetListener = (reason: string): void => this.reset(reason);
    this.link.addResetListener(this.resetListener);
  }

  getStallMs(): number {
    return this.stallMs;
  }

  hasSession(): boolean {
    return this.session !== null;
  }

  getSession(): WebTunnelSession | null {
    return this.session;
  }

  getLimits(): DshrcWebTunnelLimits | null {
    return this.limits;
  }

  /** 回环代理与隧道流共享的缓冲预算（S4）。 */
  bufferBudget(): WebTunnelBufferBudget {
    return this.bufferBudgetValue;
  }

  activeStreamCount(): number {
    return this.streams.size;
  }

  /**
   * 打开/刷新 Web 会话（契约 §5.15.1）。
   * - caps 不含 volatile → 不发任何帧，直接抛 Error('relay-no-volatile')；
   * - 链路非 online / 宿主未加入（peer mode unknown）→ 抛 Error('host-offline')（可重试失败，不是不可用）；
   * - 宿主 web-unavailable → Error.message 为六种原文之一；
   * - 其它失败：request-timeout / web-session-failed / web-session-invalid / web-session-stale。
   */
  async openSession(timeoutMs: number = 15000): Promise<WebTunnelSession> {
    if (this.link.getState() !== 'online') {
      this.reset('host-offline');
      throw new Error('host-offline');
    }
    if (this.link.getRelayCaps().indexOf('volatile') < 0) {
      this.reset('relay-no-volatile');
      throw new Error('relay-no-volatile');
    }
    this.reset('web.session');
    this.openAttempt += 1;
    const attempt: number = this.openAttempt;
    const epoch: number = this.sessionEpoch;
    let v: DshrcValue;
    try {
      // 契约 §5.15.1：web.session 请求（以及回包）标 volatile。
      v = await this.link.request(MSG_WEB_SESSION, {}, timeoutMs, true);
    } catch (e) {
      if (epoch === this.sessionEpoch) {
        this.reset('web.session-failed');
      }
      const err: Error = e as Error;
      const raw: string = err !== null && err.message !== undefined ? err.message : '';
      const pref: string = 'web-unavailable: ';
      if (raw.startsWith(pref)) {
        throw new Error(raw.substring(pref.length));
      }
      if (raw === 'link not online' || raw.startsWith('peer mode unknown')) {
        throw new Error('host-offline');
      }
      if (raw.startsWith('request timeout')) {
        throw new Error('request-timeout');
      }
      throw new Error('web-session-failed');
    }
    if (epoch !== this.sessionEpoch) {
      // 已被生命周期/更新的 openSession 取代：不触碰当前会话。
      // S2③：若没有更新的 web.session 尝试（例如 stop/页面隐藏后才成功），宿主侧刚打开的
      // 会话必须用 web.close 收掉，避免孤儿 Web 会话；有更新的尝试时新 web.session 会重置宿主。
      if (attempt === this.openAttempt) {
        this.sendOrphanWebClose();
      }
      throw new Error('web-session-stale');
    }
    const origin: string = typeof v.origin === 'string' ? v.origin : '';
    const auth: string = typeof v.auth === 'string' ? v.auth : '';
    const dshVersion: string = typeof v.dshVersion === 'string' ? v.dshVersion : '';
    const rawLimits: DshrcWebTunnelLimits | undefined = v.limits;
    if (origin.length === 0 || auth.length === 0 || !validLimits(rawLimits) || rawLimits === undefined) {
      // 会话已成功建立但回包畸形：发 web.close 收掉宿主会话，再清本地态。
      this.sendOrphanWebClose();
      this.reset('web.session-invalid');
      throw new Error('web-session-invalid');
    }
    // 严格使用回包 limits（逐字段复制，不写死任何默认值；stallMs 是客户端本地检测参数）。
    const limits: DshrcWebTunnelLimits = {
      chunkBytes: rawLimits.chunkBytes,
      windowBytes: rawLimits.windowBytes,
      maxInFlightBytes: rawLimits.maxInFlightBytes,
      maxStreams: rawLimits.maxStreams,
      maxHeadBytes: rawLimits.maxHeadBytes,
      connectTimeoutMs: rawLimits.connectTimeoutMs,
      headTimeoutMs: rawLimits.headTimeoutMs,
      httpIdleMs: rawLimits.httpIdleMs
    };
    this.limits = limits;
    this.session = { origin: origin, auth: auth, dshVersion: dshVersion, limits: limits };
    // 安全：绝不打印 auth；只打 origin / 版本 / 限额。
    logDshrc(TAG, 'info', 'web session open origin=' + origin + ' dsh=' + dshVersion +
      ' limits=' + JSON.stringify(limits));
    return this.session;
  }

  /** 发送一次尽力而为的 web.close（volatile 由 link 按 caps 门控）；不改本地会话状态。 */
  private sendOrphanWebClose(): void {
    try {
      this.link.sendNoReply(MSG_WEB_CLOSE, {}, true);
    } catch (e) {
      // 链路已断时宿主会话也会随链路失效；忽略发送异常。
    }
  }

  /** 关闭会话：发 web.close（volatile，无回包）并静默销毁全部流（契约 §5.15.1 / §5.15.5）。 */
  closeSession(): void {
    const hadSession: boolean = this.session !== null;
    if (hadSession) {
      this.sendFrame(MSG_WEB_CLOSE, {});
    }
    this.reset('web.close');
  }

  /**
   * 仅当传入会话仍是当前会话时才关闭（避免过期启动的迟到回调误关新启动刚建立的会话）。
   * 用于控制器 runToken 过期后收敛已成功打开、但页面已隐藏/已重启的旧会话。
   */
  closeSessionIf(session: WebTunnelSession | null): void {
    if (session === null || this.session !== session) {
      return;
    }
    this.closeSession();
  }

  /**
   * 静默销毁全部流并清空会话/限额（不发任何隧道消息）。
   * 用于 link 代次失效、openSession 前重置、停止/401 重认证前的本地清理。
   */
  reset(reason: string): void {
    this.sessionEpoch += 1;
    const list: WebTunnelStream[] = this.snapshotStreams();
    const had: boolean = list.length > 0 || this.session !== null;
    this.streams.clear();
    this.globalInFlight = 0;
    this.session = null;
    this.limits = null;
    for (let i: number = 0; i < list.length; i++) {
      this.resetStreamLocal(list[i], reason);
    }
    if (had) {
      logDshrc(TAG, 'info', 'web tunnel reset reason=' + safeReason(reason) +
        ' streams=' + list.length.toString());
    }
  }

  /** 主动 abort 全部活流（发 tunnel.abort，供 proxy.stop 的 client-reset 使用）。 */
  abortAllStreams(reason: string): void {
    const list: WebTunnelStream[] = this.snapshotStreams();
    for (let i: number = 0; i < list.length; i++) {
      if (list[i].state === 'open') {
        this.localAbortStream(list[i], reason);
      }
    }
  }

  /**
   * 开一条流（契约 §5.15.2）：id 客户端生成，[A-Za-z0-9_-]{1,64}，单实例内永不重复。
   * 返回后调用方应立即 sendHead（与 open 保持出站队列顺序）。
   */
  openStream(kind: string, listener: WebTunnelStreamListener): WebTunnelStream {
    const limits: DshrcWebTunnelLimits | null = this.limits;
    if (this.session === null || limits === null) {
      throw new Error('no web session');
    }
    if (kind !== 'http' && kind !== 'ws') {
      throw new Error('bad stream kind');
    }
    this.streamCounter += 1;
    const id: string = 's' + this.streamCounter.toString() + '-' + toHex(randomBytes(4));
    if (!STREAM_ID_PATTERN.test(id)) {
      throw new Error('bad stream id');
    }
    const stream: WebTunnelStream = new WebTunnelStream(this, id, kind, listener, limits);
    this.streams.set(id, stream);
    // http 流从开流起即开始 httpIdleMs 无进展计时（与宿主空闲口径对齐）；ws 计时器为空操作。
    stream.armIdleTimer();
    logDshrc(TAG, 'info', 'tunnel stream open id=' + id + ' kind=' + kind +
      ' active=' + this.streams.size.toString());
    if (!this.sendFrame(MSG_TUNNEL_OPEN, { id: id, kind: kind })) {
      throw new Error('link-down');
    }
    return stream;
  }

  /** 发一条 volatile 隧道帧（web.close / tunnel.*）；链路失败 → 重置全部流。 */
  sendFrame(type: string, payload: DshrcPayload): boolean {
    const ok: boolean = this.link.sendNoReply(type, payload, true);
    if (!ok) {
      this.reset('link-down');
      return false;
    }
    return true;
  }

  /** 供流队列追加数据后唤醒调度器。 */
  requestPump(): void {
    this.pump();
  }

  /** 本地 abort 一条流：先脱离表/释放在途额度，再发 tunnel.abort，最后回调 proxy。 */
  localAbortStream(stream: WebTunnelStream, reason: string): void {
    if (stream.state !== 'open') {
      return;
    }
    stream.clearStallTimer();
    stream.clearIdleTimer();
    stream.clearOutbound();
    if (this.streams.get(stream.id) === stream) {
      this.streams.delete(stream.id);
    }
    this.releaseInFlight(stream);
    stream.state = 'aborted';
    stream.abortReason = reason;
    logDshrc(TAG, 'warn', 'tunnel stream local abort id=' + stream.id + ' kind=' + stream.kind +
      ' reason=' + safeReason(reason));
    this.sendFrame(MSG_TUNNEL_ABORT, { id: stream.id, reason: reason });
    this.notifyAbort(stream, reason, false);
    this.pump();
  }

  /** 消费一条解密后的原始业务消息（由 DshrcLink 原始监听器调用）。 */
  handleMessage(m: DshrcMsg): boolean {
    if (m.type.indexOf('tunnel.') !== 0) {
      return false;
    }
    const id: string = typeof m.payload.id === 'string' ? m.payload.id : '';
    const stream: WebTunnelStream | undefined = this.streams.get(id);
    if (stream === undefined) {
      return true; // 未知/已结束 id：忽略（宿主对未知流最多回一次 unknown-stream）
    }
    if (m.type === MSG_TUNNEL_DATA) {
      this.onTunnelData(stream, m.payload);
    } else if (m.type === MSG_TUNNEL_CREDIT) {
      this.onTunnelCredit(stream, m.payload);
    } else if (m.type === MSG_TUNNEL_EOF) {
      this.onTunnelEof(stream);
    } else if (m.type === MSG_TUNNEL_ABORT) {
      this.onTunnelAbort(stream, m.payload);
    }
    return true;
  }

  private onTunnelData(stream: WebTunnelStream, p: DshrcPayload): void {
    if (stream.state !== 'open') {
      return;
    }
    stream.touchInboundActivity();
    stream.touchReceiveActivity();
    const seq: number | undefined = p.seq;
    const data: string = typeof p.data === 'string' ? p.data : '';
    const limits: DshrcWebTunnelLimits | null = this.limits;
    if (limits === null) {
      return;
    }
    if (seq === undefined || typeof seq !== 'number' || !Number.isInteger(seq) || seq !== stream.recvSeq + 1) {
      this.localAbortStream(stream, 'seq-gap');
      return;
    }
    if (typeof p.data !== 'string') {
      // 契约 §5.15.4 / S8：只有 seq 不连续才用 seq-gap；其它入站违例统一 client-abort。
      this.localAbortStream(stream, 'client-abort');
      return;
    }
    const bytes: Uint8Array | null = decodeCanonicalBase64(data, limits.chunkBytes);
    if (bytes === null) {
      // 非 canonical base64 / 超过 chunkBytes：client-abort（与 Kotlin/参考实现一致）。
      this.localAbortStream(stream, 'client-abort');
      return;
    }
    if (stream.uncredited + bytes.byteLength > limits.windowBytes) {
      // 宿主超出本流接收窗口（协议违例）：client-abort 销毁，避免窗口状态被破坏。
      this.localAbortStream(stream, 'client-abort');
      return;
    }
    stream.recvSeq = seq;
    stream.touchReceiveActivity();
    try {
      stream.listener.onTunnelData(stream, bytes);
    } catch (e) {
      this.localAbortStream(stream, 'client-abort');
    }
  }

  private onTunnelCredit(stream: WebTunnelStream, p: DshrcPayload): void {
    if (stream.state !== 'open') {
      return;
    }
    stream.touchInboundActivity();
    if (p.bytes !== undefined && isPositiveInt(p.bytes)) {
      const actual: number = Math.min(p.bytes, stream.outstanding);
      stream.outstanding -= actual;
      this.globalInFlight = Math.max(0, this.globalInFlight - actual);
    }
    // 契约 §5.15.6：收到任何 credit（即使字节非法/已清零）都算本流有入站活动。
    stream.touchReceiveActivity();
    stream.armStallIfNeeded();
    this.pump();
  }

  private onTunnelEof(stream: WebTunnelStream): void {
    if (stream.state !== 'open') {
      return;
    }
    stream.clearStallTimer();
    stream.clearIdleTimer();
    stream.clearOutbound();
    if (this.streams.get(stream.id) === stream) {
      this.streams.delete(stream.id);
    }
    this.releaseInFlight(stream);
    stream.state = 'ended';
    stream.recvEof = true;
    logDshrc(TAG, 'info', 'tunnel stream eof id=' + stream.id + ' kind=' + stream.kind);
    try {
      stream.listener.onTunnelEof(stream);
    } catch (e) {
      // 监听器异常不影响其它流；浏览器侧已由响应超时/断开兜底。
    }
    this.pump();
  }

  private onTunnelAbort(stream: WebTunnelStream, p: DshrcPayload): void {
    if (stream.state !== 'open') {
      return;
    }
    const reason: string = typeof p.reason === 'string' && p.reason.length > 0 ? p.reason : 'unknown';
    stream.clearStallTimer();
    stream.clearIdleTimer();
    stream.clearOutbound();
    if (this.streams.get(stream.id) === stream) {
      this.streams.delete(stream.id);
    }
    this.releaseInFlight(stream);
    stream.state = 'aborted';
    stream.abortReason = reason;
    logDshrc(TAG, 'warn', 'tunnel stream aborted by host id=' + stream.id + ' kind=' + stream.kind +
      ' reason=' + safeReason(reason));
    // 契约 §5.15.6：宿主 abort reason 原样暴露（不替换、不折叠）。
    this.notifyAbort(stream, reason, true);
    this.pump();
  }

  private resetStreamLocal(stream: WebTunnelStream, reason: string): void {
    if (stream.state !== 'open') {
      return;
    }
    stream.clearStallTimer();
    stream.clearIdleTimer();
    stream.clearOutbound();
    this.releaseInFlight(stream);
    stream.state = 'reset';
    stream.abortReason = reason;
    this.notifyAbort(stream, reason, false);
  }

  private notifyAbort(stream: WebTunnelStream, reason: string, byHost: boolean): void {
    try {
      stream.listener.onTunnelAbort(stream, reason, byHost);
    } catch (e) {
      // 监听器异常隔离，避免影响其它流清理。
    }
  }

  private releaseInFlight(stream: WebTunnelStream): void {
    if (stream.outstanding > 0) {
      this.globalInFlight = Math.max(0, this.globalInFlight - stream.outstanding);
      stream.outstanding = 0;
    }
  }

  private snapshotStreams(): WebTunnelStream[] {
    const list: WebTunnelStream[] = [];
    this.streams.forEach((s: WebTunnelStream): void => {
      list.push(s);
    });
    return list;
  }

  /**
   * 跨流轮转调度（契约 §5.15.4）：
   *  - 每帧 ≤ chunkBytes，且不超过本流发送窗口余量与全局在途余量；
   *  - 每一轮每条有待发数据的流最多发一帧，轮转起点逐轮后移（大下载不饿死小 RPC）；
   *  - 队列排空后按序发送 tunnel.eof（data 一定先于 eof）。
   */
  private pump(): void {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    const limits: DshrcWebTunnelLimits | null = this.limits;
    if (limits === null) {
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        const list: WebTunnelStream[] = this.snapshotStreams();
        if (list.length === 0) {
          break;
        }
        let roundProgress: boolean = true;
        while (roundProgress) {
          roundProgress = false;
          const n: number = list.length;
          const start: number = this.rrCursor % n;
          for (let k: number = 0; k < n; k++) {
            const s: WebTunnelStream = list[(start + k) % n];
            if (s.state !== 'open') {
              continue;
            }
            const room: number = Math.min(limits.chunkBytes,
              limits.windowBytes - s.outstanding,
              limits.maxInFlightBytes - this.globalInFlight);
            if (room > 0 && s.hasQueuedData()) {
              const view: Uint8Array | null = s.takeQueued(room);
              if (view !== null && view.byteLength > 0) {
                // 复制成独占 Uint8Array（Base64Helper 编码可能读底层整块 buffer）。
                const copy: Uint8Array = new Uint8Array(view.byteLength);
                copy.set(view);
                s.sendSeq += 1;
                s.outstanding += copy.byteLength;
                this.globalInFlight += copy.byteLength;
                const data: string = b64.encodeToStringSync(copy, util.Type.BASIC);
                const ok: boolean = this.sendFrame(MSG_TUNNEL_DATA, {
                  id: s.id,
                  seq: s.sendSeq,
                  data: data
                });
                if (!ok) {
                  return; // sendFrame 内部已 reset 全部流
                }
                if (s.outstanding >= limits.windowBytes) {
                  s.armStallTimer();
                }
                // 补订：调度器又发出一块 data 属于本流 http 出站进展，重置无进展计时。
                s.touchOutboundActivity();
                roundProgress = true;
              }
            }
            if (s.state === 'open' && s.eofQueued && !s.eofSent && !s.hasQueuedData()) {
              s.eofSent = true;
              if (!this.sendFrame(MSG_TUNNEL_EOF, { id: s.id })) {
                return;
              }
            }
          }
          if (n > 0) {
            this.rrCursor = (this.rrCursor + 1) % n;
          }
        }
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }
}
