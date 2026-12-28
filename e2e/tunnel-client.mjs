// e2e/tunnel-client.mjs — 手机侧 Web 隧道**参考实现**（契约 §5.15，v1.4.0）
//
// 用途：
//   - e2e/web-tunnel-test.mjs 用它当「手机」经真实中继驱动插件的 WebTunnel；
//   - Phase 2 的 App 回环代理照它实现（流 id / 窗口 / credit / seq 连续性口径）。
//
// 它只依赖 e2e/link.mjs 的链路层（RelayLink / LoopbackLink 均可）：
//   - `web.session` 请求与回包、全部隧道帧都走 **volatile** 发送（契约 §5.15.1 / §5.15.2），
//     但**仅当中继 `welcome.caps` 声明了 `volatile`**；旧中继不带 caps → 一律按普通帧发（§4）；
//   - 每流每方向窗口 `windowBytes`，累计到一半归还 credit（§5.15.4）；
//   - 收到 seq 缺口（中继背压丢 volatile 帧时会发生）→ 立即 abort 该流。
//
// Phase 2 扩展（契约 §5.15.6）：
//   - `TunnelStream` 额外发 `activity`（收到 credit/data/eof/abort）、`send`（已发未归还增加）与
//     `blocked`（发送方因窗口不足被挡住）事件，供回环代理做窗口满且长期无回音的停滞检测；
//   - `TunnelClient.testHooks` 是**测试钩子**（生产不设置）：可丢弃一条入站帧或扣住入站 credit，
//     用来确定性复现 seq-gap / client-stall；
//   - §5.15.2 补订：客户端**不得对 `http` 流发 `tunnel.eof`**（半关闭只保留给 `ws`）；`eof()` 对 http no-op；
//   - §5.15.1：业务 `hello.features` 应当声明 `web-tunnel-v1`（仅信息性）；提供
//     `buildWebTunnelHello()` / `TunnelClient.hello()` 供参考客户端合并该 feature（不会自动发业务 hello，
//     因为 tunnel-client 只负责隧道，现有 e2e 假宿主也不实现业务 hello）；
//   - 不起本地回环代理、不渲染页面；`request()` 只是把「一次 HTTP 交换」跑完并解析响应。
//     Phase 2 的代理实现见 `e2e/loopback-proxy.mjs`。
import { randomBytes } from "node:crypto";
import { msg } from "./protocol.mjs";

/** 流 id 形状（契约 §5.15.2）：[A-Za-z0-9_-]{1,64} */
const STREAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 契约 §5.15.1：客户端业务 hello 应当声明的 Web 隧道 feature（仅信息性）。 */
export const WEB_TUNNEL_CLIENT_FEATURE = "web-tunnel-v1";

/**
 * 构造带 `web-tunnel-v1` 的业务 hello payload（§5.1 / §5.15.1）。
 * 只有在调用方选择发送业务 hello 时使用；不会改变 relay link 的 transport hello。
 * @param {{clientName?:string, appVersion?:string, features?:string[]}} [opts]
 */
export function buildWebTunnelHello({ clientName = "e2e-web-tunnel", appVersion = "1.0.0", features = [] } = {}) {
  const merged = [];
  for (const f of [...(Array.isArray(features) ? features : []), WEB_TUNNEL_CLIENT_FEATURE]) {
    if (typeof f === "string" && f !== "" && !merged.includes(f)) merged.push(f);
  }
  return { proto: 1, clientName, appVersion, features: merged };
}

/** 拼请求头：请求行 + 全部头，每行 CRLF，以空行结束（契约 §5.15.2）。 */
export function buildHead({ method = "GET", target, headers = {} }) {
  if (typeof target !== "string" || target === "") throw new Error("buildHead: target required");
  let out = `${method} ${target} HTTP/1.1\r\n`;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) out += `${name}: ${String(v)}\r\n`;
  }
  return out + "\r\n";
}

/** 解 chunked 传输编码（测试与冒烟用；真实 App 的 WebView 自己会解）。 */
export function decodeChunked(buf) {
  const parts = [];
  let off = 0;
  for (;;) {
    const eol = buf.indexOf("\r\n", off);
    if (eol < 0) throw new Error("decodeChunked: truncated size line");
    const sizeText = buf.subarray(off, eol).toString("latin1").split(";")[0].trim();
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isInteger(size) || size < 0) throw new Error("decodeChunked: bad size " + sizeText);
    off = eol + 2;
    if (size === 0) break;
    if (off + size > buf.length) throw new Error("decodeChunked: truncated chunk");
    parts.push(buf.subarray(off, off + size));
    off += size + 2; // 跳过块尾 CRLF
  }
  return Buffer.concat(parts);
}

/** 解析完整 HTTP 响应（头 + body；chunked 自动解码）。 */
export function parseHttpResponse(buf) {
  const sep = buf.indexOf("\r\n\r\n");
  if (sep < 0) throw new Error("parseHttpResponse: incomplete head");
  const lines = buf.subarray(0, sep).toString("latin1").split("\r\n");
  const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0] ?? "");
  if (m === null) throw new Error("parseHttpResponse: bad status line " + JSON.stringify(lines[0]));
  /** @type {Record<string, string>} */
  const headers = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    headers[name] = headers[name] === undefined ? value : headers[name] + ", " + value;
  }
  let body = buf.subarray(sep + 4);
  if (/chunked/i.test(headers["transfer-encoding"] ?? "")) body = decodeChunked(body);
  return { status: Number(m[1]), statusText: m[2] ?? "", headers, body };
}

/** 一条隧道流（契约 §5.15.2 / §5.15.4）。 */
export class TunnelStream {
  #waiters = [];
  #listeners = { data: [], eof: [], abort: [], activity: [], send: [], blocked: [] };

  /**
   * @param {TunnelClient} client
   * @param {string} id
   * @param {"http"|"ws"} kind
   * @param {{chunkBytes:number, windowBytes:number}} limits
   */
  constructor(client, id, kind, limits) {
    this.client = client;
    this.id = id;
    this.kind = kind;
    this.limits = limits;
    this.sendSeq = 0; // client→host 每流从 1 连续
    this.recvSeq = 0; // host→client 每流从 1 连续
    this.outstanding = 0; // client→host 已发未归还（credit 回来才减）
    this.uncredited = 0; // host→client 已收未归还
    this.state = "open"; // open | eof | aborted | reset
    this.abortReason = null;
    this.eofSent = false;
    this.headSent = false;
    /** 收到的原始字节（host→client，按到达顺序）。 */
    this.chunks = [];
  }

  /** @param {"data"|"eof"|"abort"|"activity"|"send"|"blocked"} event */
  on(event, cb) {
    this.#listeners[event]?.push(cb);
    return this;
  }

  #emit(event, arg) {
    for (const cb of this.#listeners[event]) {
      try {
        cb(arg);
      } catch {
        /* 监听器异常不影响流 */
      }
    }
  }

  /** 发送请求头（每流一次；必须在 data 之前）。 */
  sendHead(headText) {
    if (this.state !== "open") throw new Error("stream not open: " + this.state);
    if (this.headSent) throw new Error("head already sent");
    this.headSent = true;
    this.client._send("tunnel.head", { id: this.id, head: headText });
  }

  /** 发送请求体 / 任意字节：按 chunkBytes 切块，受发送窗口约束。 */
  async send(buf) {
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    for (let off = 0; off < data.length; off += this.limits.chunkBytes) {
      const chunk = data.subarray(off, Math.min(off + this.limits.chunkBytes, data.length));
      await this.#awaitWindow(chunk.length);
      if (this.state !== "open") throw new Error("stream not open: " + this.state + (this.abortReason ? " (" + this.abortReason + ")" : ""));
      this.sendSeq += 1;
      this.outstanding += chunk.length;
      // Phase 2：回环代理据此在「已发未归还达到窗口」时开始停滞计时（契约 §5.15.6）。
      this.#emit("send", chunk.length);
      this.client._send("tunnel.data", { id: this.id, seq: this.sendSeq, data: chunk.toString("base64") });
    }
  }

  /**
   * 本方向半关闭（不再发 data）。
   * 契约 §5.15.2 补订（2026-12-25）：`tunnel.eof` 只有宿主→客户端方向适用于 http 流；
   * 客户端**不得**对 kind:"http" 发 eof（请求体由 Content-Length / Transfer-Encoding 定界，
   * 中止 http 流一律用 abort("client-abort")）。半关闭语义只保留给 ws 流。
   */
  eof() {
    if (this.kind !== "ws") return;
    if (this.state !== "open" || this.eofSent) return;
    this.eofSent = true;
    this.client._send("tunnel.eof", { id: this.id });
  }

  /** 立即中止该流。 */
  abort(reason = "client-abort") {
    if (this.state !== "open") return;
    this.state = "aborted";
    this.abortReason = reason;
    this.client._send("tunnel.abort", { id: this.id, reason });
    this.#failWaiters(new Error("stream aborted: " + reason));
    this.#emit("abort", reason);
  }

  /** 等对端 eof（响应收完）；abort / reset / 超时则 reject。 */
  waitEnd(timeoutMs = 30_000) {
    if (this.state === "eof") return Promise.resolve(Buffer.concat(this.chunks));
    if (this.state === "aborted" || this.state === "reset") {
      return Promise.reject(new Error("stream " + this.state + ": " + (this.abortReason ?? "")));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("stream timeout after " + timeoutMs + "ms")), timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve(Buffer.concat(this.chunks));
      };
      this.on("eof", done);
      this.on("abort", (reason) => {
        clearTimeout(timer);
        reject(new Error("stream aborted: " + reason));
      });
    });
  }

  #awaitWindow(bytes) {
    if (this.outstanding + bytes <= this.limits.windowBytes) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.#waiters.push({ bytes, resolve, reject });
      // 窗口耗尽（剩余额度放不下下一块）——即使已发未归还略小于 windowBytes 也是满窗等待站。
      this.#emit("blocked", bytes);
    });
  }

  /** 当前是否有发送块因窗口不足在等 credit（停滞检测用）。 */
  get waitingForCredit() {
    return this.#waiters.length > 0;
  }

  #wakeWaiters() {
    const still = [];
    for (const w of this.#waiters) {
      if (this.outstanding + w.bytes <= this.limits.windowBytes) w.resolve();
      else still.push(w);
    }
    this.#waiters = still;
  }

  #failWaiters(err) {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) w.reject(err);
  }

  /** 链路断开 / 会话重置：全部流视为已死（契约 §5.15.5）。 */
  _reset(reason) {
    if (this.state === "open" || this.state === "eof") {
      this.state = "reset";
      this.abortReason = reason;
      this.#failWaiters(new Error("stream reset: " + reason));
      this.#emit("abort", "reset:" + reason);
    } else {
      this.#failWaiters(new Error("stream reset: " + reason));
    }
  }

  /** 处理宿主发来的隧道消息（由 TunnelClient 分发）。 */
  _handle(m) {
    const p = m.payload ?? {};
    switch (m.type) {
      case "tunnel.data": {
        if (this.state !== "open") return;
        const seq = p.seq;
        const data = typeof p.data === "string" ? p.data : "";
        const buf = Buffer.from(data, "base64");
        // seq 必须严格连续；缺口 = 中继丢过 volatile 帧 → 该流作废（§5.15.4）
        if (!Number.isInteger(seq) || seq !== this.recvSeq + 1 || buf.toString("base64") !== data) {
          this.abort("seq-gap");
          return;
        }
        this.recvSeq = seq;
        this.chunks.push(buf);
        this.uncredited += buf.length;
        this.#emit("data", buf);
        this.#emit("activity", "tunnel.data");
        // 交给业务后归还窗口（累计到一半再发，§5.15.4）
        if (this.uncredited >= this.limits.windowBytes / 2) {
          this.client._send("tunnel.credit", { id: this.id, bytes: this.uncredited });
          this.uncredited = 0;
        }
        return;
      }
      case "tunnel.credit": {
        const bytes = p.bytes;
        if (!Number.isInteger(bytes) || bytes <= 0) return;
        this.outstanding = Math.max(0, this.outstanding - bytes);
        this.#emit("activity", "tunnel.credit");
        this.#wakeWaiters();
        return;
      }
      case "tunnel.eof": {
        if (this.state !== "open") return;
        this.state = "eof";
        this.#failWaiters(new Error("stream ended by host"));
        this.#emit("activity", "tunnel.eof");
        this.#emit("eof");
        return;
      }
      case "tunnel.abort": {
        if (this.state !== "open") return;
        this.state = "aborted";
        this.abortReason = typeof p.reason === "string" ? p.reason : "unknown";
        this.#failWaiters(new Error("stream aborted: " + this.abortReason));
        this.#emit("activity", "tunnel.abort");
        this.#emit("abort", this.abortReason);
        return;
      }
      default:
        return;
    }
  }
}

/** 手机侧隧道客户端：会话 + 多路流（契约 §5.15.1 / §5.15.2）。 */
export class TunnelClient {
  #link;
  #streams = new Map();
  #limits = null;
  #session = null;
  #counter = 0;

  /**
   * @param {{send:(m:any, urgent?:boolean, volatile?:boolean)=>boolean, corr:any}} link
   *        e2e/link.mjs 的 RelayLink / LoopbackLink
   * @param {{onReset?:(reason:string)=>void}} [opts]
   */
  constructor(link, opts = {}) {
    this.#link = link;
    this.onReset = opts.onReset;
    /** 没有对应流的消息（如宿主对未知流的 abort）——测试据此断言。 */
    this.unhandled = [];
    /**
     * Phase 2 测试钩子（生产不设置）：
     *   - `dropInbound(m, stream)` 返回 true → 该入站隧道帧不交给流（复现 seq-gap）；
     *   - `holdCredit: true` → 暂不把入站 `tunnel.credit` 交给流（复现满窗停滞）。
     */
    this.testHooks = { dropInbound: null, holdCredit: false, beforeOpenSession: null, onSend: null };
    /** 统计：实际发出的帧数（测试断言 volatile 发送口径）。 */
    this.sent = { "web.session": 0, "web.close": 0, "tunnel.open": 0, "tunnel.head": 0, "tunnel.data": 0, "tunnel.credit": 0, "tunnel.eof": 0, "tunnel.abort": 0 };
  }

  get session() {
    return this.#session;
  }

  get limits() {
    return this.#limits;
  }

  get streamCount() {
    return this.#streams.size;
  }

  /** 取一条流（已结束的不在表里）。 */
  stream(id) {
    return this.#streams.get(id);
  }

  /**
   * 打开 / 刷新 Web 会话（契约 §5.15.1）。失败时 link 的 correlator 会 reject，
   * message 形如 `web-unavailable: <reason>`。
   */
  async openSession(timeoutMs = 15_000) {
    this.reset("web.session");
    // 测试钩子：可在真正发 web.session 前挂起/拒绝，用于验证「重认证期间排队等待新会话」。
    if (typeof this.testHooks?.beforeOpenSession === "function") {
      await this.testHooks.beforeOpenSession({ timeoutMs });
    }
    const value = await this.#link.corr.request(
      (m) => {
        this.sent["web.session"] += 1;
        return this.#link.send(m, false, this.#volatile());
      },
      "web.session",
      {},
      timeoutMs,
    );
    if (!value || typeof value.origin !== "string" || typeof value.auth !== "string" || !value.limits) {
      throw new Error("web.session: malformed value");
    }
    this.#session = value;
    this.#limits = value.limits;
    return value;
  }

  /**
   * 可选：给需要发业务 hello（§5.1）的参考客户端用；自动并入 `web-tunnel-v1`（§5.15.1）。
   * TunnelClient 本身打开隧道时不会自动发 hello（假宿主可能不实现业务 hello）。
   */
  async hello({ clientName = "e2e-web-tunnel", appVersion = "1.0.0", features = [] } = {}, timeoutMs = 15_000) {
    return this.#link.request("hello", buildWebTunnelHello({ clientName, appVersion, features }), timeoutMs);
  }

  /** 关闭会话（契约 §5.15.1）。 */
  closeSession() {
    if (this.#session === null) return;
    this._send("web.close", {});
    this.reset("web.close");
  }

  /** 开一条流。 */
  openStream(kind = "http") {
    if (this.#session === null) throw new Error("no web session");
    this.#counter += 1;
    const id = `s${this.#counter}-${randomBytes(3).toString("hex")}`;
    if (!STREAM_ID_RE.test(id)) throw new Error("bad stream id");
    const stream = new TunnelStream(this, id, kind, this.#limits);
    this.#streams.set(id, stream);
    this._send("tunnel.open", { id, kind });
    return stream;
  }

  /**
   * 跑完一次 HTTP 交换并解析响应。
   * @param {{method?:string, target:string, headers?:Record<string, any>, body?:Buffer|string, timeoutMs?:number}} req
   * @returns {Promise<{status:number, statusText:string, headers:Record<string,string>, body:Buffer, stream:TunnelStream}>}
   */
  async request(req) {
    const { method = "GET", target, headers = {}, body, timeoutMs = 30_000 } = req;
    const stream = this.openStream("http");
    const h = { ...headers };
    const bodyBuf = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const hasLen = Object.keys(h).some((k) => k.toLowerCase() === "content-length");
    if (bodyBuf !== null && !hasLen) h["Content-Length"] = String(bodyBuf.length);
    stream.sendHead(buildHead({ method, target, headers: h }));
    if (bodyBuf !== null && bodyBuf.length > 0) await stream.send(bodyBuf);
    const raw = await stream.waitEnd(timeoutMs);
    return { ...parseHttpResponse(raw), stream };
  }

  /**
   * 发一条 WebSocket 升级请求并等 101；返回已升级的流（原始字节，测试自己读写）。
   * 之后收到的字节**含** 101 响应头，调用方用 `headLength` 切开。
   */
  async openWebSocket({ target, headers = {}, timeoutMs = 15_000 }) {
    const stream = this.openStream("ws");
    const key = randomBytes(16).toString("base64");
    stream.sendHead(
      buildHead({
        method: "GET",
        target,
        headers: {
          Host: headers.Host ?? "127.0.0.1",
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": key,
          ...headers,
        },
      }),
    );
    // 等到攒够响应头
    await new Promise((resolve, reject) => {
      if (stream.state !== "open") {
        reject(new Error("ws upgrade " + stream.state + ": " + (stream.abortReason ?? "")));
        return;
      }
      const timer = setTimeout(() => reject(new Error("ws upgrade timeout")), timeoutMs);
      const check = () => {
        if (Buffer.concat(stream.chunks).indexOf("\r\n\r\n") >= 0) {
          clearTimeout(timer);
          resolve(undefined);
        }
      };
      stream.on("data", check);
      stream.on("abort", (reason) => {
        clearTimeout(timer);
        reject(new Error("ws upgrade aborted: " + reason));
      });
      check();
    });
    const raw = Buffer.concat(stream.chunks);
    const sep = raw.indexOf("\r\n\r\n");
    const res = parseHttpResponse(raw.subarray(0, sep + 4));
    if (res.status !== 101) throw new Error("ws upgrade failed: " + res.status);
    stream.headLength = sep + 4;
    return stream;
  }

  /** 销毁全部流与会话（契约 §5.15.5）。 */
  reset(reason) {
    const had = this.#streams.size > 0 || this.#session !== null;
    for (const s of this.#streams.values()) s._reset(reason);
    this.#streams.clear();
    this.#session = null;
    this.#limits = null;
    if (had) {
      try {
        this.onReset?.(reason);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 喂入一条解密后的消息（link 的 onMessage）。返回 true = 已消费。
   * `result` 信封留给 link 的 correlator。
   */
  handle(m) {
    if (m === null || typeof m !== "object" || typeof m.type !== "string") return false;
    if (!m.type.startsWith("tunnel.")) return false;
    const id = m.payload?.id;
    const stream = typeof id === "string" ? this.#streams.get(id) : undefined;
    const hooks = this.testHooks;
    if (hooks && typeof hooks === "object") {
      if (m.type === "tunnel.credit" && hooks.holdCredit === true) return true;
      if (typeof hooks.dropInbound === "function") {
        let drop = false;
        try {
          drop = hooks.dropInbound(m, stream) === true;
        } catch {
          drop = false;
        }
        if (drop === true) return true;
      }
    }
    if (stream !== undefined) {
      stream._handle(m);
      if (stream.state === "aborted" || stream.state === "reset") this.#streams.delete(id);
      return true;
    }
    this.unhandled.push(m);
    return true;
  }

  /** 忘掉一条流（之后该 id 的消息进 unhandled）。 */
  forget(id) {
    this.#streams.delete(id);
  }

  /**
   * 契约 §4：只有中继在 `welcome.caps` 里声明了 `volatile` 才允许发 volatile 帧；
   * 没声明（旧中继）→ 一律按普通帧发。
   * @returns {boolean}
   */
  #volatile() {
    const caps = this.#link.relayCaps;
    return Array.isArray(caps) && caps.includes("volatile");
  }

  /** 发一条隧道帧（按中继 caps 决定是否 volatile）；链路已断则按 §5.15.5 重置。 */
  _send(type, payload) {
    if (type in this.sent) this.sent[type] += 1;
    if (typeof this.testHooks?.onSend === "function") {
      try {
        this.testHooks.onSend(type, payload);
      } catch {
        /* 测试钩子异常不影响发送 */
      }
    }
    const ok = this.#link.send(msg(type, payload), false, this.#volatile());
    if (!ok) this.reset("link-down");
    return ok;
  }
}
