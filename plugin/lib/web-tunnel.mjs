// lib/web-tunnel.mjs — Web 隧道宿主侧（契约 §5.15，v1.4.0）。
//
// 手机 WebView 用 HTTP 请求 DSH 自己的页面与 `/api`，插件把这些请求原样送到
// 本机 DSH Web 监听器（`ctx.webServer.host:port`）：
//
//   手机 WebView ─http─▶ 手机回环代理 ─tunnel.*（E2E，volatile）─▶ 中继 ─▶ 插件 ─TCP─▶ DSH Web 监听器
//
// 安全边界（§5.15.3 / §5.15.7）：
//   - 鉴权只认进程内随机 bearer（`X-DSH-Pocket-Auth`）与宿主
//     鉴权注册表 provider（DSH 0.4 起 `connection:authentication`，≤0.3 `connection.authentication`）：
//     通过后懒创建一个 owner Peer；
//     **不碰**宿主启动 token / cookie，bearer 不落盘、不写日志。
//   - 连接目标永远只是 `ctx.webServer.host:port`，绝不取请求里的地址。
//   - 请求头逐字段解析并重建：方法白名单、origin-form 目标、逐项删掉 Cookie/
//     Authorization/Forwarded 等、Host/Origin 改写成监听器、http 强制
//     `Connection: close`、ws 保留升级头、最后注入自己的鉴权头。
//   - 流控：每流每方向窗口 + 跨流全局在途上限，大流按轮转调度不饿死小流；
//     发现越窗 / seq 缺口 / 非法 payload 立刻 abort 对应流。
//   - 生命周期：链路断开、web.session / web.close、主机服务卸载、插件卸载等
//     一律立即销毁全部流并**轮换 bearer**（旧 bearer 即刻失效、旧 Peer dispose）。
//
// 本模块只做纯 Node 内置模块实现（e2e 可直接 import `WebTunnel` /
// `parseAndRewriteHead` / `WEB_TUNNEL_LIMITS`）。日志只允许出现流 id、kind、
// 字节数与 reason，绝不打印 bearer、请求头原文或响应体。
import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { isIP } from "node:net";
import { createRequire } from "node:module";
import { msg, sanitizeEnvelope } from "./protocol.mjs";

/** 契约 §5.15 的默认限额（与 docs/PROTOCOL.md 逐字段一致）。 */
export const WEB_TUNNEL_LIMITS = {
  chunkBytes: 262144,
  windowBytes: 1048576,
  maxInFlightBytes: 4194304,
  maxStreams: 12,
  maxHeadBytes: 65536,
  connectTimeoutMs: 10000,
  headTimeoutMs: 10000,
  httpIdleMs: 120000,
};

/** 会话空闲关闭：无活流且 10 分钟无隧道消息（§5.15.5）。 */
const SESSION_IDLE_MS = 10 * 60 * 1000;

/** 流 id：客户端生成，`[A-Za-z0-9_-]{1,64}`，单次链路代次内唯一（§5.15.2）。 */
const STREAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** HTTP 头名（RFC 9110 token）。 */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** §5.15.3 方法白名单。 */
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** §5.15.3 一律删除的请求头（小写）。`x-forwarded-*` 前缀另行判断。 */
const REMOVED_HEADERS = new Set([
  "cookie",
  "cookie2",
  "authorization",
  "proxy-authorization",
  "proxy-connection",
  "keep-alive",
  "te",
  "trailer",
  "forwarded",
  "x-dsh-pocket-auth",
]);

const MAX_HEADER_VALUE_BYTES = 8192;
const MAX_HEADERS = 128;

/**
 * `#seenIds` / `#unknownReplied` 的内部防滥用上限（**不是**契约限额：绝不能进
 * `#limits`，否则 `web.session` 回包的 `limits` 会多出第 9 个字段）。超限时按
 * 插入顺序淘汰最老的条目。
 */
const DEFAULT_MAX_SEEN_IDS = 65536;

/** 尽力而为读 DSH 版本（与 host-bridge 同口径；读不到就省略该字段）。 */
function readDshVersion() {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("@deepseek-ai/dsh/package.json");
    if (pkg && typeof pkg.version === "string" && pkg.version !== "") return pkg.version;
  } catch {
    /* 包可能不暴露 package.json */
  }
  const env = process.env.DSH_VERSION;
  return typeof env === "string" && env !== "" ? env : "";
}

/** Node timer 若不 unref 会吊住宿主进程退出。 */
function silenceTimer(timer) {
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

/**
 * 逐字段解析并重建一条 HTTP 请求头（契约 §5.15.3，纯函数）。
 *
 * 输出行序：保留原请求头顺序；`Host`/`Origin` 原位改写（缺失 Host 则补在最前）；
 * http 流删掉原 `Connection`/`Upgrade` 后追加 `Connection: close`；
 * 最后追加插件注入的 `X-DSH-Pocket-Auth`。所有行以 CRLF 分隔，末尾空行
 * （`\r\n\r\n`）保留。
 *
 * @param {string} headText 完整请求头（请求行 + 全部头 + 末尾空行）
 * @param {{ authority: string, origin: string, auth: string, kind: "http"|"ws" }} opts
 * @returns {{ ok: true, text: string } | { ok: false, reason: "bad-head"|"head-too-large" }}
 */
export function parseAndRewriteHead(headText, opts) {
  const bad = (reason = "bad-head") => ({ ok: false, reason });
  const { authority, origin, auth, kind } = opts ?? {};
  if (typeof headText !== "string") return bad();
  if (kind !== "http" && kind !== "ws") return bad();
  if (typeof authority !== "string" || authority === "" || /[\r\n\0]/.test(authority)) return bad();
  if (typeof origin !== "string" || origin === "" || /[\r\n\0]/.test(origin)) return bad();
  if (typeof auth !== "string" || auth === "" || /[\r\n\0]/.test(auth)) return bad();

  // 整段字节上限（UTF-8）。
  if (Buffer.byteLength(headText, "utf8") > WEB_TUNNEL_LIMITS.maxHeadBytes) return bad("head-too-large");

  // 必须以 CRLFCRLF 结束，且全程不允许 NUL（值里的 CR/LF 在行检查里拒绝）。
  if (!headText.endsWith("\r\n\r\n")) return bad();
  if (headText.includes("\0")) return bad();
  const body = headText.slice(0, -4);
  const lines = body.split("\r\n");
  for (const line of lines) {
    if (line.includes("\r") || line.includes("\n")) return bad();
  }

  // 请求行：恰好三个以单空格分隔的段。
  const reqLine = lines[0];
  if (typeof reqLine !== "string") return bad();
  const parts = reqLine.split(" ");
  if (parts.length !== 3) return bad();
  const [method, target, version] = parts;
  if (!ALLOWED_METHODS.has(method)) return bad();
  if (version !== "HTTP/1.1") return bad();
  if (target === "*") {
    if (method !== "OPTIONS") return bad();
  } else {
    // origin-form：单个 `/` 开头，禁止 `//`（绝对 URI/CONNECT 已被前面拒绝）。
    if (target.startsWith("/") === false || target.startsWith("//")) return bad();
    if (/[\x00-\x20\x7f]/.test(target)) return bad();
  }

  // 逐字段解析请求头。
  const parsed = [];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) return bad(); // 缺冒号 / 空头名
    const name = line.slice(0, colon);
    if (!HEADER_NAME_RE.test(name)) return bad();
    let value = line.slice(colon + 1);
    // 去掉可选的前后 OWS（SP/HTAB），其余原样保留。
    value = value.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
    if (/[\r\n\0]/.test(value)) return bad();
    if (Buffer.byteLength(value, "utf8") > MAX_HEADER_VALUE_BYTES) return bad();
    parsed.push({ name, value });
  }
  if (parsed.length > MAX_HEADERS) return bad();

  // §5.15.3：`kind:"ws"` 的 head 必须**真的**是升级请求——某个 `Connection` 头的
  // 令牌列表（按 `,` 拆分、去空白、小写）含 `upgrade`，且存在 `Upgrade` 头其令牌
  // 列表含 `websocket`；任一不满足 → bad-head。否则一条不会结束的普通 HTTP 响应
  // 能把流和会话永久钉住（ws 流没有空闲超时）。`kind:"http"` 不受影响。
  if (kind === "ws") {
    const hasToken = (headerName, token) =>
      parsed.some(
        ({ name, value }) =>
          name.toLowerCase() === headerName &&
          value.split(",").some((part) => part.trim().toLowerCase() === token),
      );
    if (hasToken("connection", "upgrade") !== true || hasToken("upgrade", "websocket") !== true) {
      return bad();
    }
  }

  const out = [];
  let hostSlot = -1;
  let originSlot = -1;
  for (const { name, value } of parsed) {
    const lower = name.toLowerCase();
    if (lower === "host") {
      if (hostSlot === -1) {
        hostSlot = out.length;
        out.push(null);
      }
      continue; // 多个 Host 合并成监听器 authority
    }
    if (lower === "origin") {
      if (originSlot === -1) {
        originSlot = out.length;
        out.push(null);
      }
      continue; // Origin 若存在则改写成监听器 origin
    }
    if (REMOVED_HEADERS.has(lower) || lower.startsWith("x-forwarded-")) continue;
    if (kind === "http") {
      // http 流：强制 Connection: close 并删 Upgrade（两个都统一重建）。
      if (lower === "connection" || lower === "upgrade") continue;
    }
    out.push(`${name}: ${value}`);
  }
  if (hostSlot === -1) {
    out.unshift(`Host: ${authority}`);
  } else {
    out[hostSlot] = `Host: ${authority}`;
  }
  if (originSlot !== -1) out[originSlot] = `Origin: ${origin}`;
  if (kind === "http") out.push("Connection: close");
  out.push(`X-DSH-Pocket-Auth: ${auth}`);

  const text = `${method} ${target} ${version}\r\n${out.join("\r\n")}\r\n\r\n`;
  return { ok: true, text };
}

/**
 * 严格解码 canonical 标准 base64（`Buffer.from` 很宽容，这里必须回环比对）。
 * @param {unknown} data
 * @param {number} maxBytes
 * @returns {{ ok: true, buf: Buffer } | { ok: false, reason: "bad-payload"|"too-large" }}
 */
function decodeCanonicalBase64(data, maxBytes) {
  if (typeof data !== "string") return { ok: false, reason: "bad-payload" };
  if (data.length % 4 !== 0) return { ok: false, reason: "bad-payload" };
  if (/^[A-Za-z0-9+/]*={0,2}$/.test(data) === false) return { ok: false, reason: "bad-payload" };
  const buf = Buffer.from(data, "base64");
  if (buf.toString("base64") !== data) return { ok: false, reason: "bad-payload" };
  if (buf.length > maxBytes) return { ok: false, reason: "too-large" };
  return { ok: true, buf };
}

/**
 * Web 隧道（契约 §5.15）。每个插件实例一份；通过宿主鉴权注册表
 * （`connection:authentication`（DSH 0.4）/ `connection.authentication`（≤0.3）/
 * `connection.authentication` 属性）注册 provider，通过 `handle(plain)` 消费
 * `web.*` / `tunnel.*` 明文消息。
 */
export class WebTunnel {
  #ctx;
  #getRelay;
  #log;
  #enabled;
  #limits;
  #onSessionChange;

  #attached = false;
  #webServer = null;
  #connection = null;
  #authRegistry = null;
  #providerDisposer = null;
  /** `authRegistry.register(...)` 真的没抛异常才为 true（§5.15.1 no-auth-provider）。 */
  #providerRegistered = false;
  /** `#seenIds` / `#unknownReplied` 的内部上限（不进 `#limits`）。 */
  #maxSeenIds = DEFAULT_MAX_SEEN_IDS;

  #bearer = crypto.randomBytes(32).toString("base64url");
  #peer = null;
  #sessionActive = false;
  #origin = "";
  #dshVersion = "";
  #lastTunnelMsgAt = 0;
  #sessionIdleTimer = null;
  #lastReportedActive = false;

  /** @type {Map<string, any>} id -> stream */
  #streams = new Map();
  /** 本代次成功打开过的 id（重复 open 视为非法）。 */
  #seenIds = new Set();
  /** 本代次已对哪些未知/已结束 id 回过 unknown-stream（每 id 只回一次）。 */
  #unknownReplied = new Set();

  /** 跨流已发未归还（在途）总量（全局流控）。 */
  #globalInFlight = 0;
  #pumping = false;
  #pumpAgain = false;
  #resetting = false;

  /**
   * @param {{
   *   ctx: any,
   *   getRelay: () => any,
   *   log: (level: "info"|"warn"|"error", message: string, extra?: object) => void,
   *   enabled?: boolean,
   *   limits?: typeof WEB_TUNNEL_LIMITS,
   *   maxSeenIds?: number,
   *   onSessionChange?: (active: boolean) => void,
   * }} deps
   */
  constructor(deps) {
    this.#ctx = deps.ctx;
    this.#getRelay = typeof deps.getRelay === "function" ? deps.getRelay : () => null;
    this.#log = typeof deps.log === "function" ? deps.log : () => {};
    this.#enabled = deps.enabled !== false;
    this.#limits = { ...WEB_TUNNEL_LIMITS, ...(deps.limits ?? {}) };
    // 内部防滥用上限（**绝不能**折进 #limits：web.session 回包的 limits 只能有契约那 8 个字段）。
    this.#maxSeenIds =
      Number.isSafeInteger(deps.maxSeenIds) && deps.maxSeenIds > 0
        ? deps.maxSeenIds
        : DEFAULT_MAX_SEEN_IDS;
    this.#onSessionChange = typeof deps.onSessionChange === "function" ? deps.onSessionChange : null;
  }

  // ---- 生命周期 ------------------------------------------------------------

  /** 挂载宿主侧 provider（幂等）。宿主服务就绪/卸载由 ctx.inject 的 scope 处理。 */
  attach() {
    if (this.#attached) return;
    this.#attached = true;
    const mount = (hostCtx) => this.#mountHost(hostCtx);
    try {
      if (this.#ctx && typeof this.#ctx.inject === "function") {
        this.#ctx.inject(["webServer", "connection"], (hostCtx) => mount(hostCtx));
      } else {
        mount(this.#ctx);
      }
    } catch (e) {
      this.#log("warn", "web tunnel attach failed", { reason: String(e && e.message) });
    }
  }

  #safeGet(ctx, name) {
    if (!ctx) return null;
    try {
      if (typeof ctx.get === "function") {
        const v = ctx.get(name);
        if (v) return v;
      }
    } catch {
      /* 服务未注册 / 不可读 */
    }
    try {
      const v = ctx[name];
      return v ?? null;
    } catch {
      return null;
    }
  }

  #liveWebServer() {
    return this.#webServer ?? this.#safeGet(this.#ctx, "webServer");
  }

  #liveConnection() {
    return this.#connection ?? this.#safeGet(this.#ctx, "connection");
  }

  /** 在宿主侧子 scope 里登记 provider + 卸载清理（服务消失时 reset 全部流）。 */
  #mountHost(hostCtx) {
    const webServer = this.#safeGet(hostCtx, "webServer") ?? this.#safeGet(this.#ctx, "webServer");
    const connection = this.#safeGet(hostCtx, "connection") ?? this.#safeGet(this.#ctx, "connection");
    // 鉴权注册表的服务名跨代不同：DSH 0.4 起是 `connection:authentication`（冒号，
    // 与 `remote:<ns>` 同一套命名），0.3 及更早是 `connection.authentication`（点号）。
    // 两代都试，再退到 connection 服务上的 authentication 属性（0.4 仍暴露该属性）。
    const authRegistry =
      this.#safeGet(hostCtx, "connection:authentication") ??
      this.#safeGet(hostCtx, "connection.authentication") ??
      (connection && connection.authentication) ??
      this.#safeGet(this.#ctx, "connection:authentication") ??
      this.#safeGet(this.#ctx, "connection.authentication");
    if (!webServer || !connection || !authRegistry || typeof authRegistry.register !== "function") {
      // 宿主服务缺失 / 鉴权注册表不可用：若当前还持有注册，必须先摘掉并重置——
      // 不能留着指向旧 scope 的 provider 让手机继续用旧 bearer（那只会永远 401）。
      if (this.#authRegistry !== null || this.#providerDisposer !== null) {
        this.#cleanupHost();
        this.reset("host-unload");
      }
      return;
    }
    if (this.#webServer === webServer && this.#connection === connection && this.#authRegistry === authRegistry) {
      return;
    }

    // 换宿主服务（热重载）：先摘掉旧 provider，再销毁旧会话/流并轮换 bearer
    // ——旧 Peer 随旧 connection scope 一起失效，不能让手机继续拿旧 bearer 用它。
    this.#cleanupHost();
    this.reset("host-reload");

    this.#webServer = webServer;
    this.#connection = connection;
    this.#authRegistry = authRegistry;
    let disposed = false;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      // 迟到的旧 scope cleanup：只有本 scope 仍持有注册时才撤回 provider / 清注册表 /
      // reset 会话。新 mount 已经接管（#authRegistry 已是新注册表）时**什么都不许动**——
      // 尤其不能碰 #providerDisposer / #providerRegistered（那已经是新注册的），更不能
      // reset（会把新 mount 之后刚开的会话误杀）。
      const stillOwns = this.#authRegistry === authRegistry;
      if (!stillOwns) return;
      const off = this.#providerDisposer;
      this.#providerDisposer = null;
      try {
        if (typeof off === "function") void Promise.resolve(off()).catch(() => {});
      } catch {
        /* ignore */
      }
      this.#authRegistry = null;
      this.#providerRegistered = false;
      if (this.#webServer === webServer) this.#webServer = null;
      if (this.#connection === connection) this.#connection = null;
      this.reset("host-unload");
    };

    try {
      const off = authRegistry.register({
        authenticate: (request) => this.#authenticate(request),
      });
      this.#providerDisposer = typeof off === "function" ? off : null;
      // 只有 register 没抛异常才算真的注册成功（§5.15.1：否则发 bearer 也只会 401）。
      this.#providerRegistered = true;
    } catch (e) {
      this.#webServer = null;
      this.#connection = null;
      this.#authRegistry = null;
      this.#providerDisposer = null;
      this.#providerRegistered = false;
      this.#log("warn", "web tunnel provider registration failed", { reason: String(e && e.message) });
      return;
    }

    if (hostCtx && typeof hostCtx.effect === "function") {
      try {
        hostCtx.effect(() => () => cleanup(), "web-tunnel: host lifetime");
      } catch {
        /* effect 不可用时由插件卸载 detach + disposer 兜底 */
      }
    }
  }

  #cleanupHost() {
    const off = this.#providerDisposer;
    this.#providerDisposer = null;
    if (typeof off === "function") {
      try {
        void Promise.resolve(off()).catch(() => {});
      } catch {
        /* ignore */
      }
    }
    this.#webServer = null;
    this.#connection = null;
    this.#authRegistry = null;
    this.#providerRegistered = false;
  }

  /**
   * 插件卸载：显式撤回宿主 `connection.authentication` provider，然后重置全部流。
   * 只 `reset()` 不撤回的话，注册表里会留下一个指向已卸载插件的 provider。
   * @param {string} [reason] 仅用于日志
   */
  detach(reason = "stop") {
    this.#cleanupHost();
    this.reset(reason);
  }

  /**
   * 销毁全部流、关闭会话、轮换 bearer、dispose Peer。
   * 不发任何隧道消息（契约 §5.15.5）。
   * @param {string} reason 仅用于日志（如 web.session / web.close / stop / peer-left / link-*）
   */
  reset(reason) {
    const hadSession = this.#sessionActive;
    const hadStreams = this.#streams.size > 0;
    if (this.#resetting) return;
    this.#resetting = true;
    try {
      for (const stream of [...this.#streams.values()]) {
        this.#destroyStream(stream);
      }
      this.#streams.clear();
      this.#seenIds.clear();
      this.#unknownReplied.clear();
      this.#globalInFlight = 0;
      if (this.#sessionIdleTimer !== null) {
        clearTimeout(this.#sessionIdleTimer);
        this.#sessionIdleTimer = null;
      }
      const peer = this.#peer;
      this.#peer = null;
      if (peer && typeof peer.dispose === "function") {
        try {
          void Promise.resolve(peer.dispose()).catch(() => {});
        } catch {
          /* ignore */
        }
      }
      // 每次重置都轮换 bearer（旧 bearer 立即失效）。
      this.#bearer = crypto.randomBytes(32).toString("base64url");
      this.#origin = "";
      this.#lastTunnelMsgAt = 0;
      this.#setSessionActive(false);
      if (hadSession || hadStreams) {
        this.#log("info", "web tunnel reset", { reason: typeof reason === "string" ? reason : "reset" });
      }
    } finally {
      this.#resetting = false;
    }
  }

  /** 当前可用性与会话状态快照。 */
  status() {
    const avail = this.#availability();
    return {
      available: avail.available === true,
      reason: avail.available === true ? "ready" : avail.reason,
      active: this.#sessionActive === true,
      streams: this.#streams.size,
    };
  }

  // ---- 可用性 / 鉴权 -------------------------------------------------------

  /** @returns {{ available: boolean, reason: string, origin?: string }} */
  #availability() {
    // 宿主侧是否已注入就绪（no-webserver / no-connection）。
    const webServer = this.#liveWebServer();
    if (!webServer) return { available: false, reason: "no-webserver" };
    const connection = this.#liveConnection();
    if (!connection) return { available: false, reason: "no-connection" };
    if (!this.#enabled) return { available: false, reason: "disabled" };
    // 鉴权 provider 没真的注册成功 → 发 bearer 也只会 401，直接判不可用（§5.15.1）。
    if (this.#providerRegistered !== true) return { available: false, reason: "no-auth-provider" };
    let origin;
    try {
      origin = typeof webServer.getOrigin === "function" ? webServer.getOrigin() : "";
    } catch {
      return { available: false, reason: "no-webserver" };
    }
    if (typeof origin !== "string" || origin === "") return { available: false, reason: "no-webserver" };
    let relay = null;
    try {
      relay = this.#getRelay();
    } catch {
      relay = null;
    }
    if (!relay || relay.ready !== true) return { available: false, reason: "not-ready" };
    const caps = Array.isArray(relay.relayCaps) ? relay.relayCaps : [];
    if (caps.includes("volatile") === false) return { available: false, reason: "relay-no-volatile" };
    return { available: true, reason: "ready", origin };
  }

  /** 从 `Headers` 或 Node 风格对象里取唯一鉴权头；缺失/多值返回 null。 */
  #authHeaderOf(request) {
    const headers = request && request.headers;
    if (!headers) return null;
    if (typeof headers.get === "function") {
      try {
        const value = headers.get("x-dsh-pocket-auth");
        if (typeof value !== "string" || value === "") return null;
        // Headers 把重复头用逗号合并；畸形多值直接拒绝。
        if (value.includes(",")) return null;
        return value;
      } catch {
        return null;
      }
    }
    if (typeof headers === "object") {
      let found = null;
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() !== "x-dsh-pocket-auth") continue;
        const raw = headers[key];
        if (raw === undefined) continue;
        if (Array.isArray(raw)) {
          if (raw.length !== 1 || typeof raw[0] !== "string" || raw[0] === "") return null;
          if (found !== null) return null;
          found = raw[0];
        } else if (typeof raw === "string") {
          if (raw === "") return null;
          if (found !== null) return null;
          found = raw;
        } else {
          return null;
        }
      }
      return found;
    }
    return null;
  }

  /**
   * 恒定时间比较候选 bearer 与当前 bearer。长度不等立刻拒绝（不调用
   * timingSafeEqual，避免抛 RangeError）；等长才交给恒定时间比较。
   */
  #bearerMatches(candidate) {
    if (typeof candidate !== "string" || candidate === "") return false;
    const got = Buffer.from(candidate, "utf8");
    const expect = Buffer.from(this.#bearer, "utf8");
    if (got.length !== expect.length) return false;
    return crypto.timingSafeEqual(got, expect);
  }

  /** 宿主 connection.authentication provider 的 authenticate(request)。 */
  #authenticate(request) {
    if (this.#sessionActive !== true) return undefined;
    const candidate = this.#authHeaderOf(request);
    if (candidate === null) return undefined;
    if (!this.#bearerMatches(candidate)) return undefined;
    const connection = this.#liveConnection();
    if (!connection || typeof connection.createPeer !== "function") return undefined;
    // 旧 Peer 若已被宿主 scope 处置（signal 已 abort），视作不存在重建一个，
    // 否则会永远返回被拒的 Peer。
    if (this.#peer !== null && this.#peer.signal && this.#peer.signal.aborted === true) {
      this.#peer = null;
    }
    if (this.#peer === null) {
      // 懒创建 owner Peer：通过后首次请求才建；reset 时 dispose。
      this.#peer = connection.createPeer({ principal: { kind: "owner" }, interactions: "answer" });
    }
    return this.#peer;
  }

  // ---- 入站明文分发 --------------------------------------------------------

  /**
   * 消费一条入站明文消息。返回 true = 本模块已消费（调用方不再交给 HostBridge）。
   * @param {unknown} plain
   * @returns {boolean}
   */
  handle(plain) {
    if (plain === null || typeof plain !== "object") return false;
    const rawType = /** @type {{ type?: unknown }} */ (plain).type;
    if (typeof rawType !== "string") return false;
    if (rawType.startsWith("web.") === false && rawType.startsWith("tunnel.") === false) return false;

    const m = sanitizeEnvelope(plain);
    if (m === null) {
      // 畸形信封不交给 HostBridge；若是 tunnel 消息且能拿到 id，尽量回 bad-payload。
      if (rawType.startsWith("tunnel.")) {
        const rawId = /** @type {any} */ (plain).payload && /** @type {any} */ (plain).payload.id;
        if (typeof rawId === "string") this.#sendAbortRaw(rawId, "bad-payload");
      }
      return true;
    }
    if (m.type === "web.session") return this.#handleWebSession(m);
    if (m.type === "web.close") {
      this.reset("web.close");
      return true;
    }
    if (m.type.startsWith("tunnel.")) {
      this.#handleTunnel(m);
      return true;
    }
    return true; // 其它 web.*：消费并忽略（前向兼容，不交给 HostBridge）
  }

  #handleWebSession(m) {
    // 先重置全部流并轮换 bearer（每次 web.session 都如此）。
    this.reset("web.session");
    const avail = this.#availability();
    if (avail.available !== true) {
      this.#sendResult(m.id, { ok: false, error: { code: "web-unavailable", message: avail.reason } });
      return true;
    }
    this.#origin = avail.origin;
    this.#dshVersion = readDshVersion();
    this.#lastTunnelMsgAt = Date.now();
    this.#setSessionActive(true);
    this.#armSessionIdle();
    const value = {
      origin: this.#origin,
      auth: this.#bearer,
      limits: { ...this.#limits },
    };
    if (this.#dshVersion !== "") value.dshVersion = this.#dshVersion;
    this.#sendResult(m.id, { ok: true, value });
    return true;
  }

  /** 发 `result` 回包（web.session 专用；契约要求 volatile）。 */
  #sendResult(requestId, body) {
    const envelope = msg("result", { id: requestId, ...body });
    const relay = this.#relayOrNull();
    let ok = false;
    try {
      ok = relay ? relay.send(envelope, false, this.#volatileFlag()) === true : false;
    } catch {
      ok = false;
    }
    if (ok === false) this.reset("link-lost");
  }

  #relayOrNull() {
    try {
      return this.#getRelay();
    } catch {
      return null;
    }
  }

  /**
   * 契约 §4：只有中继在 `welcome.caps` 里声明了 `volatile` 才允许发 volatile 帧；
   * 拿不到 relay / caps 不是数组 → 一律按**普通帧**发（老中继两种都缓存，没有别的选择）。
   * @returns {boolean}
   */
  #volatileFlag() {
    const relay = this.#relayOrNull();
    if (!relay) return false;
    const caps = relay.relayCaps;
    return Array.isArray(caps) && caps.includes("volatile");
  }

  /**
   * 发送一条隧道帧（按中继 caps 决定是否 volatile）。发送失败不回队，按链路丢失处理：重置全部流。
   * @returns {boolean}
   */
  #sendTunnel(type, payload) {
    const envelope = msg(type, payload);
    const relay = this.#relayOrNull();
    let ok = false;
    if (relay) {
      try {
        ok = relay.send(envelope, false, this.#volatileFlag()) === true;
      } catch {
        ok = false;
      }
    }
    if (ok === false) {
      this.reset("link-lost");
      return false;
    }
    return true;
  }

  /** 非法 id 无法归到具体流，仍按约定回 bad-payload（id 仅在字符串时原样带回）。 */
  #sendAbortRaw(id, reason) {
    const safeId = typeof id === "string" ? id : "";
    if (safeId.length > 256) return; // 不回显超长垃圾 id
    this.#sendTunnel("tunnel.abort", { id: safeId, reason });
  }

  // ---- 隧道消息 ------------------------------------------------------------

  #handleTunnel(m) {
    this.#lastTunnelMsgAt = Date.now();
    if (this.#sessionActive === true && this.#streams.size === 0) this.#armSessionIdle();
    const payload = m.payload && typeof m.payload === "object" ? m.payload : {};
    const id = payload.id;
    if (typeof id !== "string" || STREAM_ID_RE.test(id) === false) {
      this.#sendAbortRaw(id, "bad-payload");
      return;
    }

    if (m.type === "tunnel.open") {
      if (this.#sessionActive !== true) {
        this.#replyUnknown(id);
        return;
      }
      if (this.#seenIds.has(id) || this.#unknownReplied.has(id)) {
        // id 单次链路代次内唯一：重复 open 视为非法 payload。
        const existing = this.#streams.get(id);
        if (existing) this.#failStream(existing, "bad-payload");
        else this.#sendTunnel("tunnel.abort", { id, reason: "bad-payload" });
        return;
      }
      const kind = payload.kind;
      if (kind !== "http" && kind !== "ws") {
        this.#sendTunnel("tunnel.abort", { id, reason: "bad-payload" });
        return;
      }
      if (this.#streams.size >= this.#limits.maxStreams) {
        this.#sendTunnel("tunnel.abort", { id, reason: "too-many-streams" });
        return;
      }
      this.#openStream(id, kind);
      return;
    }

    const stream = this.#streams.get(id);
    if (!stream) {
      this.#replyUnknown(id);
      return;
    }
    switch (m.type) {
      case "tunnel.head":
        this.#onHead(stream, payload);
        break;
      case "tunnel.data":
        this.#onTunnelData(stream, payload);
        break;
      case "tunnel.credit":
        this.#onCredit(stream, payload);
        break;
      case "tunnel.eof":
        this.#onClientEof(stream);
        break;
      case "tunnel.abort":
        // 客户端主动 abort：立即销毁、不回包、不回应后续该 id。
        this.#log("info", "web tunnel stream aborted by client", { id: stream.id, kind: stream.kind, reason: "client-abort" });
        this.#destroyStream(stream);
        this.#armSessionIdle();
        break;
      default:
        // 未知 tunnel.* 子类型：消费但忽略（前向兼容）。
        break;
    }
  }

  #replyUnknown(id) {
    if (this.#unknownReplied.has(id)) return;
    this.#rememberId(this.#unknownReplied, id, false);
    this.#sendTunnel("tunnel.abort", { id, reason: "unknown-stream" });
  }

  /**
   * 记一个 id 并按插入顺序淘汰最老的条目（内部防滥用上限，**不进 `#limits`**）。
   * @param {Set<string>} set
   * @param {string} id
   * @param {boolean} protectLive true = 绝不淘汰仍在 `#streams` 里的 id（否则重复
   *   open 活流会漏判成新流并泄漏旧流）
   */
  #rememberId(set, id, protectLive) {
    set.add(id);
    while (set.size > this.#maxSeenIds) {
      let victim;
      for (const candidate of set) {
        if (protectLive === true && this.#streams.has(candidate)) continue;
        victim = candidate;
        break;
      }
      // 剩下的全是活流 id（活流数 ≤ maxStreams，正常不会发生）：宁可超限也不淘汰活流。
      if (victim === undefined) break;
      set.delete(victim);
    }
  }

  // ---- 流生命周期 ----------------------------------------------------------

  #openStream(id, kind) {
    const webServer = this.#liveWebServer();
    const host = webServer && typeof webServer.host === "string" ? webServer.host : "";
    const port = webServer && Number.isInteger(webServer.port) ? webServer.port : 0;
    const protocol = webServer && typeof webServer.protocol === "string" ? webServer.protocol : "http:";
    const now = Date.now();
    const stream = {
      id,
      kind,
      host,
      port,
      protocol,
      socket: null,
      connected: false,
      dead: false,
      headReceived: false,
      headTimer: null,
      connectTimer: null,
      idleTimer: null,
      inQueue: [],
      recvEof: false,
      sentEnd: false,
      upstreamEnded: false,
      outEofSent: false,
      outChunks: [],
      outBuffered: 0,
      seqIn: 1,
      seqOut: 0,
      sendUncredited: 0,
      recvPending: 0,
      deliveredPending: 0,
      paused: false,
      lastActivityAt: now,
      bytesIn: 0,
      bytesOut: 0,
    };
    this.#streams.set(id, stream);
    this.#rememberId(this.#seenIds, id, true);
    this.#clearSessionIdle();
    this.#log("info", "web tunnel stream opened", { id, kind });

    stream.headTimer = silenceTimer(
      setTimeout(() => {
        if (stream.dead || stream.headReceived) return;
        this.#failStream(stream, "head-timeout");
      }, this.#limits.headTimeoutMs),
    );
    if (kind === "http") this.#resetIdleTimer(stream, true);
    this.#connectUpstream(stream);
  }

  #connectUpstream(stream) {
    if (stream.host === "" || !Number.isInteger(stream.port) || stream.port <= 0) {
      this.#failStream(stream, "connect-failed");
      return;
    }
    let socket;
    const onConnect = () => this.#onConnected(stream);
    try {
      if (stream.protocol === "https:") {
        const opts = { host: stream.host, port: stream.port };
        if (isIP(stream.host) === 0) opts.servername = stream.host;
        socket = tls.connect(opts, onConnect);
      } else {
        socket = net.connect({ host: stream.host, port: stream.port }, onConnect);
      }
    } catch {
      this.#failStream(stream, "connect-failed");
      return;
    }
    stream.socket = socket;
    try {
      socket.setNoDelay(true);
    } catch {
      /* ignore */
    }
    stream.connectTimer = silenceTimer(
      setTimeout(() => {
        if (stream.dead || stream.connected) return;
        this.#failStream(stream, "connect-failed");
      }, this.#limits.connectTimeoutMs),
    );

    socket.on("data", (chunk) => this.#onUpstreamData(stream, chunk));
    socket.on("end", () => this.#onUpstreamEnd(stream));
    socket.on("error", () => {
      if (stream.dead) return;
      this.#failStream(stream, stream.connected ? "upstream-reset" : "connect-failed");
    });
    socket.on("close", () => {
      if (stream.dead) return;
      // 没有正常 'end' 的关闭视为上游异常断开。
      if (stream.upstreamEnded === false) {
        this.#failStream(stream, stream.connected ? "upstream-reset" : "connect-failed");
      }
    });
  }

  #onConnected(stream) {
    if (stream.dead) return;
    if (stream.connected) return;
    stream.connected = true;
    if (stream.connectTimer !== null) {
      clearTimeout(stream.connectTimer);
      stream.connectTimer = null;
    }
    this.#flushInbound(stream);
  }

  #onHead(stream, payload) {
    const head = payload.head;
    if (typeof head !== "string") {
      this.#failStream(stream, "bad-payload");
      return;
    }
    if (stream.headReceived) {
      this.#failStream(stream, "bad-payload");
      return;
    }
    if (Buffer.byteLength(head, "utf8") > this.#limits.maxHeadBytes) {
      this.#failStream(stream, "head-too-large");
      return;
    }
    // 连接目标 authority 来自监听器 getOrigin()（绝不取请求里的 Host）。
    let authority = "";
    let origin = this.#origin;
    try {
      const ws = this.#liveWebServer();
      const liveOrigin = ws && typeof ws.getOrigin === "function" ? ws.getOrigin() : origin;
      if (typeof liveOrigin === "string" && liveOrigin !== "") origin = liveOrigin;
      authority = new URL(origin).host;
    } catch {
      this.#failStream(stream, "no-webserver");
      return;
    }
    const rewritten = parseAndRewriteHead(head, {
      authority,
      origin,
      auth: this.#bearer,
      kind: stream.kind,
    });
    if (rewritten.ok !== true) {
      this.#failStream(stream, rewritten.reason || "bad-head");
      return;
    }
    stream.headReceived = true;
    if (stream.headTimer !== null) {
      clearTimeout(stream.headTimer);
      stream.headTimer = null;
    }
    stream.lastActivityAt = Date.now();
    if (stream.kind === "http") this.#resetIdleTimer(stream);
    stream.inQueue.push({ buf: Buffer.from(rewritten.text, "utf8"), isData: false, len: 0 });
    this.#flushInbound(stream);
  }

  #onTunnelData(stream, payload) {
    if (stream.headReceived !== true) {
      this.#failStream(stream, "bad-payload");
      return;
    }
    const seq = payload.seq;
    if (
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      seq !== stream.seqIn
    ) {
      this.#failStream(stream, "seq-gap");
      return;
    }
    const decoded = decodeCanonicalBase64(payload.data, this.#limits.chunkBytes);
    if (decoded.ok !== true) {
      this.#failStream(stream, decoded.reason === "too-large" ? "bad-payload" : decoded.reason);
      return;
    }
    const buf = decoded.buf;
    if (stream.recvPending + buf.length > this.#limits.windowBytes) {
      this.#failStream(stream, "window-exceeded");
      return;
    }
    stream.recvPending += buf.length;
    stream.seqIn += 1;
    stream.bytesIn += buf.length;
    stream.lastActivityAt = Date.now();
    if (stream.kind === "http") this.#resetIdleTimer(stream);
    stream.inQueue.push({ buf, isData: true, len: buf.length });
    this.#flushInbound(stream);
  }

  #onCredit(stream, payload) {
    const bytes = payload.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) {
      this.#failStream(stream, "bad-payload");
      return;
    }
    const actual = Math.min(bytes, stream.sendUncredited);
    stream.sendUncredited -= actual;
    this.#globalInFlight = Math.max(0, this.#globalInFlight - actual);
    // 窗口/全局额度恢复 → 继续发送并恢复源 socket。
    this.#pump();
    this.#updateSourcePause(stream);
  }

  #onClientEof(stream) {
    stream.recvEof = true;
    this.#flushInbound(stream);
  }

  // ---- 入站方向：client -> 上游 socket ------------------------------------

  #flushInbound(stream) {
    if (stream.dead || stream.connected !== true) return;
    const socket = stream.socket;
    if (!socket || socket.destroyed) return;
    while (stream.inQueue.length > 0) {
      const item = stream.inQueue.shift();
      let ok = true;
      try {
        if (item.isData) {
          // 只有真正交给事件循环/内核（write 回调）后才归还接收窗口。
          ok = socket.write(item.buf, (err) => {
            if (err || stream.dead) return;
            this.#onInboundDelivered(stream, item.len);
          });
        } else {
          ok = socket.write(item.buf);
        }
      } catch {
        this.#failStream(stream, "upstream-reset");
        return;
      }
      if (ok === false) {
        // 等 drain 再继续写队列，避免在用户态无界堆积。
        socket.once("drain", () => this.#flushInbound(stream));
        return;
      }
    }
    // 契约 §5.15.2 补订（2026-12-25）：http 流客户端 eof 不半关闭上游。
    // 原因：Node HTTP 上游（allowHalfOpen=false）在响应尚未发出时收到客户端 FIN
    // 会直接结束连接 → 0 字节响应 → 客户端代理回 502（HarmonyOS 端实测：请求体
    // 一收完就半关闭 → 主文档 502）。请求体是否收完由 Content-Length /
    // Transfer-Encoding 定界，宿主不需要 FIN；只有 ws 流保留半关闭语义。
    if (stream.kind === "ws" && stream.recvEof === true && stream.sentEnd === false) {
      stream.sentEnd = true;
      try {
        socket.end();
      } catch {
        /* ignore */
      }
    }
  }

  #onInboundDelivered(stream, len) {
    if (stream.dead) return;
    stream.deliveredPending += len;
    const threshold = Math.max(1, Math.ceil(this.#limits.windowBytes / 2));
    if (stream.deliveredPending >= threshold) {
      const bytes = stream.deliveredPending;
      stream.deliveredPending = 0;
      stream.recvPending = Math.max(0, stream.recvPending - bytes);
      stream.lastActivityAt = Date.now();
      this.#sendTunnel("tunnel.credit", { id: stream.id, bytes });
    }
  }

  // ---- 出站方向：上游 socket -> client（窗口 + 全局轮转调度）----------------

  #onUpstreamData(stream, chunk) {
    if (stream.dead) return;
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    if (chunk.length === 0) return;
    stream.lastActivityAt = Date.now();
    if (stream.kind === "http") this.#resetIdleTimer(stream);
    stream.outChunks.push(chunk);
    stream.outBuffered += chunk.length;
    this.#pump();
    this.#updateSourcePause(stream);
  }

  /**
   * 轮转调度：每一轮给每条有待发数据的流各发一块（≤ chunkBytes），
   * 受每流窗口与全局在途上限约束；只有一条流时连续发满可用额度。
   */
  #pump() {
    if (this.#pumping) {
      this.#pumpAgain = true;
      return;
    }
    if (this.#resetting) return;
    this.#pumping = true;
    try {
      do {
        this.#pumpAgain = false;
        let progressed = true;
        while (progressed === true) {
          progressed = false;
          const list = [...this.#streams.values()];
          for (const stream of list) {
            if (stream.dead || stream.outChunks.length === 0) continue;
            const windowRoom = this.#limits.windowBytes - stream.sendUncredited;
            const globalRoom = this.#limits.maxInFlightBytes - this.#globalInFlight;
            const room = Math.min(windowRoom, globalRoom, this.#limits.chunkBytes);
            if (room <= 0) continue;
            const head = stream.outChunks[0];
            if (!head || head.length === 0) {
              stream.outChunks.shift();
              continue;
            }
            const take = Math.min(room, head.length);
            let slice;
            if (take === head.length) {
              slice = head;
              stream.outChunks.shift();
            } else {
              slice = head.subarray(0, take);
              stream.outChunks[0] = head.subarray(take);
            }
            stream.outBuffered -= take;
            stream.seqOut += 1;
            stream.sendUncredited += take;
            this.#globalInFlight += take;
            stream.bytesOut += take;
            const ok = this.#sendTunnel("tunnel.data", {
              id: stream.id,
              seq: stream.seqOut,
              data: slice.toString("base64"),
            });
            if (ok !== true) return; // reset 已清空全部流
            progressed = true;
          }
        }
        for (const stream of [...this.#streams.values()]) {
          this.#maybeSendOutEof(stream);
        }
        for (const stream of [...this.#streams.values()]) {
          this.#updateSourcePause(stream);
        }
      } while (this.#pumpAgain === true && this.#resetting === false);
    } finally {
      this.#pumping = false;
    }
  }

  #maybeSendOutEof(stream) {
    if (stream.dead) return;
    if (stream.outEofSent) return;
    if (stream.upstreamEnded !== true || stream.outBuffered > 0 || stream.outChunks.length > 0) return;
    stream.outEofSent = true;
    const ok = this.#sendTunnel("tunnel.eof", { id: stream.id });
    if (ok !== true) return;
    this.#log("info", "web tunnel stream completed", {
      id: stream.id,
      kind: stream.kind,
      bytesIn: stream.bytesIn,
      bytesOut: stream.bytesOut,
    });
    this.#destroyStream(stream);
    this.#armSessionIdle();
  }

  #onUpstreamEnd(stream) {
    if (stream.dead) return;
    stream.upstreamEnded = true;
    this.#pump();
  }

  #updateSourcePause(stream) {
    if (stream.dead || stream.connected !== true) return;
    const socket = stream.socket;
    if (!socket || socket.destroyed) return;
    const windowRoom = this.#limits.windowBytes - stream.sendUncredited - stream.outBuffered;
    const globalRoom = this.#limits.maxInFlightBytes - this.#globalInFlight;
    // 全局额度不足时暂停已有待发缓冲的源；尚无缓冲的流最多再读一块（填满自己的
    // 窗口缓冲），这样轮转调度才有机会照顾小流，不会因为大流先占满全局额度而饿死。
    const shouldPause = windowRoom <= 0 || (globalRoom <= 0 && stream.outBuffered > 0);
    if (shouldPause === true && stream.paused === false) {
      stream.paused = true;
      try {
        socket.pause();
      } catch {
        /* ignore */
      }
    } else if (shouldPause === false && stream.paused === true) {
      stream.paused = false;
      try {
        socket.resume();
      } catch {
        /* ignore */
      }
    }
  }

  // ---- 流销毁 / 超时 -------------------------------------------------------

  /** 立即销毁流（发送 abort 给客户端）。 */
  #failStream(stream, reason) {
    if (!stream || stream.dead) return;
    const { id, kind } = stream;
    this.#destroyStream(stream);
    this.#armSessionIdle();
    this.#log("warn", "web tunnel stream aborted", { id, kind, reason });
    const ok = this.#sendTunnel("tunnel.abort", { id, reason });
    // #sendTunnel 失败时已 reset；若成功也要恢复其它流的发送（窗口释放）。
    if (ok === true) {
      this.#pump();
      for (const other of [...this.#streams.values()]) this.#updateSourcePause(other);
    }
  }

  /** 无条件销毁流（不发消息）；供 reset / 客户端 abort / eof 完成使用。 */
  #destroyStream(stream) {
    if (!stream || stream.dead) return;
    stream.dead = true;
    if (this.#streams.get(stream.id) === stream) this.#streams.delete(stream.id);
    if (stream.headTimer !== null) {
      clearTimeout(stream.headTimer);
      stream.headTimer = null;
    }
    if (stream.connectTimer !== null) {
      clearTimeout(stream.connectTimer);
      stream.connectTimer = null;
    }
    if (stream.idleTimer !== null) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
    }
    // 未归还的额度随流一起作废，不能把其它流卡死。
    if (stream.sendUncredited > 0) {
      this.#globalInFlight = Math.max(0, this.#globalInFlight - stream.sendUncredited);
      stream.sendUncredited = 0;
    }
    stream.outChunks = [];
    stream.outBuffered = 0;
    stream.inQueue = [];
    const socket = stream.socket;
    stream.socket = null;
    if (socket) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  #resetIdleTimer(stream, create = false) {
    if (stream.kind !== "http") return;
    if (stream.idleTimer !== null) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
    }
    if (stream.dead) return;
    stream.idleTimer = silenceTimer(
      setTimeout(() => {
        if (stream.dead) return;
        this.#failStream(stream, "idle-timeout");
      }, this.#limits.httpIdleMs),
    );
    void create;
  }

  // ---- 会话空闲自动关闭 ----------------------------------------------------

  #setSessionActive(active) {
    const next = active === true;
    this.#sessionActive = next;
    if (this.#lastReportedActive !== next) {
      this.#lastReportedActive = next;
      if (this.#onSessionChange) {
        try {
          this.#onSessionChange(next);
        } catch {
          /* 回调异常不影响隧道 */
        }
      }
    }
  }

  #clearSessionIdle() {
    if (this.#sessionIdleTimer !== null) {
      clearTimeout(this.#sessionIdleTimer);
      this.#sessionIdleTimer = null;
    }
  }

  /** 无活流且 10 分钟无隧道消息 → 自动关闭会话（reset，轮换 bearer）。 */
  #armSessionIdle() {
    this.#clearSessionIdle();
    if (this.#sessionActive !== true) return;
    if (this.#streams.size > 0) return;
    const since = this.#lastTunnelMsgAt > 0 ? this.#lastTunnelMsgAt : Date.now();
    const remain = Math.max(0, SESSION_IDLE_MS - (Date.now() - since));
    this.#sessionIdleTimer = silenceTimer(
      setTimeout(() => {
        this.#sessionIdleTimer = null;
        if (this.#sessionActive !== true) return;
        if (this.#streams.size > 0) return;
        const idleFor = Date.now() - (this.#lastTunnelMsgAt > 0 ? this.#lastTunnelMsgAt : 0);
        if (idleFor < SESSION_IDLE_MS) {
          this.#armSessionIdle();
          return;
        }
        this.reset("session-idle");
      }, remain),
    );
  }
}
