#!/usr/bin/env node
// Copyright (c) 2026 dukedsh.
// e2e/loopback-proxy.mjs — Phase 2 手机侧「回环代理」参考实现（契约 §5.15.6，v1.4.0）
//
// 职责：只监听 127.0.0.1 的随机端口，把 `/<prefix>/...` 的浏览器请求变成一条 `http` 隧道流，
// 把 `Upgrade: websocket` 变成一条 `ws` 隧道流；每个请求一条流，浏览器侧 keep-alive 与流无关。
//
// 关键约定（全部按 docs/PROTOCOL.md §5.15.6）：
//   - 入口校验：Host 必须精确等于 `127.0.0.1:<port>`；路径必须等于 `/<prefix>` 或 `/<prefix>/...`
//     （prefix 每次启动随机 ≥128 bit，字符集 [A-Za-z0-9_-]；`/<prefix>` 视为 `/`）。
//     门禁状态码统一（§5.15.6 补订）：CONNECT（大小写不敏感）/ Host 不符 / 无前缀 / `//`（含绝对
//     形式归一化后）→ 404；畸形请求头 / 非 chunked 的 Transfer-Encoding → 400；
//     全部计入 gateRejected 并记录路径前缀（截到 `?` 之前），不转发、不开流。
//   - 请求体按 Content-Length / Transfer-Encoding: chunked 原样流式转发，不重新分帧
//     （chunked 的 chunk-size 行、CRLF、trailer 都逐字节保留）。
//   - 响应头逐字回传，只允许三处改动：删 Set-Cookie / Set-Cookie2；把指向 session.origin 的绝对
//     Location 改写成代理前缀 URL；响应无 Content-Length 且无 Transfer-Encoding 且不是 HEAD 时补
//     `Connection: close` 并在 eof 后关闭浏览器连接。其余头（含 Content-Encoding）不重写、不重新分帧。
//   - 活流达到 maxStreams 时排队（上限 maxQueue，超出 503），不向宿主硬开流。
//   - 401 → 拆掉全部流、重新 web.session 一次并重放该请求；仍 401 → unavailable{unauthorized} 并停代理。
//     宿主把会话直接重置（例如 harness `/rotate-auth`）时新流会得到 `unknown-stream`，同样视为会话失效
//     走一次 re-session + 重放（见 2026-12-25 Phase 2 说明：插件 reset 不发流级通知）。
//   - 完整性兜底：非连续 seq → stream.abort("seq-gap")（http 回 502、ws 断开，其它流不受影响）；
//     已发未归还 ≥ 窗口且 stallMs 内无 credit/data/eof/abort → abort("client-stall")；
//     http 无进展兜底（§5.15.6 补订，双向）：httpIdleMs 内既无入站帧、也无本流出站进展
//     （head 已发 / 又发出一块 tunnel.data）→ abort("client-idle")；ws 不设。
//   - §5.15.2 补订：http 流客户端**不发** tunnel.eof（浏览器连接关闭 → tunnel.abort("client-abort")）；
//     ws 升级后的浏览器关闭保留半关闭语义 → tunnel.eof。
//   - 生命周期：链路断开 / 重连 / peer-left / 配对轮换 → 立即拆全部流、停代理并发 reset 事件；
//     stop() = 拆全部流 + 发 web.close（volatile）+ 关服务端与全部浏览器连接。
//   - 帧与 web.session 是否标 volatile 由 TunnelClient 依据 welcome.caps 判定；caps 不含 volatile →
//     不开隧道，unavailable{relay-no-volatile}。
//   - 日志只记录流 id / kind / 字节数 / 原因，绝不出现 bearer、请求头原文或响应体。
//
// 测试钩子（仅测试使用，生产不要设置）：
//   proxy._test.client.testHooks.dropInbound(m, stream) → true 丢弃该入站帧（复现 seq-gap）
//   proxy._test.client.testHooks.holdCredit = true     扣住入站 tunnel.credit（复现 client-stall）
import net from "node:net";
import { randomBytes } from "node:crypto";
import { RelayLink } from "./link.mjs";
import { EpochStore } from "./protocol.mjs";
import { TunnelClient } from "./tunnel-client.mjs";

const STATUS_TEXT = {
  200: "OK",
  201: "Created",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 契约 §5.15.6 补订：401 / unknown-stream 重放时原始请求体（含 chunked 分帧字节）的捕获上限。 */
export const REPLAY_BODY_LIMIT = 256 * 1024;

/**
 * 进程内同一个 link 上可能有多个先后启动的代理（例如 stop 后重启 / 401 后新建）。
 * 用一个 WeakMap 的 dispatcher 取代直接覆盖 `link.opts.onMessage`，stop 时可干净摘除并恢复原回调。
 */
const LINK_DISPATCH = new WeakMap();
function attachLinkEntry(link, entry) {
  const opts = link && link.opts && typeof link.opts === "object" ? link.opts : null;
  if (opts === null) return () => {};
  let h = LINK_DISPATCH.get(link);
  if (!h) {
    h = {
      entries: new Set(),
      origMessage: opts.onMessage,
      origStatus: opts.onStatus,
      origPeer: opts.onPeer,
      origClose: typeof link.close === "function" ? link.close : null,
      installed: false,
    };
    opts.onMessage = (m) => {
      for (const e of [...h.entries]) {
        try {
          if (e.onMessage && e.onMessage(m) === true) return;
        } catch {
          /* 单个代理异常不影响其它监听者 */
        }
      }
      try {
        h.origMessage?.(m);
      } catch {
        /* ignore */
      }
    };
    opts.onStatus = (s) => {
      for (const e of [...h.entries]) {
        try {
          e.onStatus?.(s);
        } catch {
          /* ignore */
        }
      }
      try {
        h.origStatus?.(s);
      } catch {
        /* ignore */
      }
    };
    opts.onPeer = (joined, role) => {
      for (const e of [...h.entries]) {
        try {
          e.onPeer?.(joined, role);
        } catch {
          /* ignore */
        }
      }
      try {
        h.origPeer?.(joined, role);
      } catch {
        /* ignore */
      }
    };
    if (h.origClose !== null) {
      // RelayLink.close() 会先置 closed=true，随后 WS close 回调按设计不再派发 disconnected；
      // 包一层让本 link 上挂着的代理也能收到「链路被主动关闭」并立即 reset。
      link.close = (...args) => {
        const res = h.origClose.apply(link, args);
        for (const e of [...h.entries]) {
          try {
            e.onLinkClosed?.();
          } catch {
            /* ignore */
          }
        }
        return res;
      };
    }
    h.installed = true;
    LINK_DISPATCH.set(link, h);
  }
  h.entries.add(entry);
  return () => {
    h.entries.delete(entry);
    if (h.entries.size === 0 && h.installed) {
      opts.onMessage = h.origMessage;
      opts.onStatus = h.origStatus;
      opts.onPeer = h.origPeer;
      if (h.origClose !== null) link.close = h.origClose;
      LINK_DISPATCH.delete(link);
    }
  };
}

/** 把绝对形式（http/https）归一化成 origin-form；拒绝 `//` 开头与其它怪异形式。 */
function normalizeTarget(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  if (raw.startsWith("//")) return null;
  if (raw.startsWith("/")) return raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      const out = u.pathname + u.search;
      if (!out.startsWith("/") || out.startsWith("//")) return null;
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

/** 解析请求头：保留原始行（供原样转发），同时建立小写头名 → 值列表。 */
function parseRequestHead(headBuf) {
  const text = headBuf.toString("latin1");
  if (!text.endsWith("\r\n\r\n")) return null;
  const body = text.slice(0, -4);
  const lines = body.split("\r\n");
  const reqLine = lines[0];
  const m = /^([^ ]+) ([^ ]+) ([^ ]+)$/.exec(reqLine ?? "");
  if (m === null) return null;
  const method = m[1];
  const rawTarget = m[2];
  const version = m[3];
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) return null;
  if (/[\x00-\x20\x7f]/.test(rawTarget)) return null;
  const headerLines = lines.slice(1);
  const headerMap = new Map();
  for (const line of headerLines) {
    // obs-fold（以 SP/HTAB 开头）在请求头中非法；头名与冒号之间不得有空白（RFC 9110）。
    if (line.startsWith(" ") || line.startsWith("\t")) return null;
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    const rawName = line.slice(0, colon);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(rawName)) return null;
    const name = rawName.toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (value.includes("\0")) return null;
    const arr = headerMap.get(name);
    if (arr === undefined) headerMap.set(name, [value]);
    else arr.push(value);
  }
  return { method, rawTarget, version, headerLines, headerMap };
}

/** 门禁被拒路径：请求行 target 的 path 部分（绝对形式取 pathname，截到 `?` 之前，≤256 字符）。 */
function gatePathOfTarget(rawTarget) {
  let raw = typeof rawTarget === "string" ? rawTarget : "";
  if (raw === "") return "";
  let path = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      path = new URL(raw).pathname;
    } catch {
      path = raw.split("?")[0];
    }
  } else {
    path = raw.split("?")[0];
  }
  if (typeof path !== "string" || path === "") return "";
  return path.length > 256 ? path.slice(0, 256) : path;
}

/** 畸形请求头（无法完整解析）时尽量从请求行提取 target，用于 gateRejectedPaths（绝不含 query/头值）。 */
function bestEffortGatePath(rawHeadBuf) {
  const text = Buffer.isBuffer(rawHeadBuf) ? rawHeadBuf.toString("latin1") : String(rawHeadBuf ?? "");
  const firstLine = text.split("\r\n")[0] ?? "";
  const parts = firstLine.split(" ");
  return parts.length >= 2 ? gatePathOfTarget(parts[1]) : "";
}

/**
 * 纯函数：门禁判定 + 构造上游 tunnel.head（契约 §5.15.6，状态码统一补订）。
 *
 * @param {Buffer|string} rawHead 完整请求头（含末尾 `\r\n\r\n`）
 * @param {{port:number, prefix:string}} opts
 * @returns {{ok:true, method:string, target:string, path:string, strippedTarget:string, tunnelHead:string,
 *            isWs:boolean, connClose:boolean, headerLines:string[], headerMap:Map<string,string[]>,
 *            bodyMode:"none"|"length"|"chunked", bodyRemaining:number, bodyComplete:boolean}
 *          | {ok:false, status:400|404, reason:string, path:string}}
 */
export function gateHttpRequest(rawHead, { port, prefix } = {}) {
  const headBuf = Buffer.isBuffer(rawHead) ? rawHead : Buffer.from(String(rawHead ?? ""), "latin1");
  const reject = (status, reason, parsed = null) => ({
    ok: false,
    status,
    reason,
    path: parsed !== null ? gatePathOfTarget(parsed.rawTarget) : bestEffortGatePath(headBuf),
  });
  const parsed = parseRequestHead(headBuf);
  if (parsed === null) return reject(400, "malformed-head");
  const { method, rawTarget } = parsed;
  if (method.toUpperCase() === "CONNECT") return reject(404, "connect", parsed);
  if (parsed.version !== "HTTP/1.1") return reject(400, "bad-version", parsed);
  const hostVals = parsed.headerMap.get("host") ?? [];
  if (hostVals.length !== 1 || hostVals[0] !== `127.0.0.1:${port}`) return reject(404, "host-mismatch", parsed);
  const target = normalizeTarget(rawTarget);
  if (target === null) return reject(404, "bad-target", parsed);
  const qIdx = target.indexOf("?");
  const pathOnly = qIdx >= 0 ? target.slice(0, qIdx) : target;
  // §5.15.6：路径必须等于 `/<prefix>` 或以 `/<prefix>/` 开头（`/<prefix>` 视为 `/`）。
  const prefixBase = `/${prefix}`;
  let strippedPath;
  if (pathOnly === prefixBase) {
    strippedPath = "/";
  } else if (pathOnly.startsWith(prefixBase + "/")) {
    strippedPath = pathOnly.slice(prefixBase.length); // 去掉 "/<prefix>"，保留开头的 "/"
  } else {
    return reject(404, "no-prefix", parsed);
  }
  if (!strippedPath.startsWith("/") || strippedPath.startsWith("//")) return reject(404, "double-slash", parsed);
  const isWs = headerHasToken(parsed.headerMap.get("upgrade"), "websocket");
  const connClose = headerHasToken(parsed.headerMap.get("connection"), "close");

  let bodyMode = "none";
  let bodyRemaining = 0;
  const te = parsed.headerMap.get("transfer-encoding");
  if (te !== undefined) {
    // §5.15.6 补订：非 chunked 的 Transfer-Encoding → 400（不能篡改/忽略编码后转发）。
    const tokens = te.flatMap((v) => String(v).split(",")).map((t) => t.trim().toLowerCase()).filter((t) => t !== "");
    if (tokens.length === 0 || tokens[tokens.length - 1] !== "chunked") {
      return reject(400, "bad-transfer-encoding", parsed);
    }
    bodyMode = "chunked";
  }
  // Content-Length 逐值校验（允许重复头/逗号列表，但所有数值必须一致且为非负十进制整数）。
  const cl = parsed.headerMap.get("content-length");
  if (cl !== undefined) {
    const values = [];
    for (const v of cl) {
      for (const part of String(v).split(",")) {
        const trimmed = part.trim();
        if (trimmed === "") continue;
        if (!/^\d+$/.test(trimmed)) return reject(400, "bad-content-length", parsed);
        values.push(trimmed);
      }
    }
    if (new Set(values).size > 1) return reject(400, "bad-content-length", parsed);
    if (bodyMode === "none") {
      bodyMode = "length";
      bodyRemaining = values.length > 0 ? Number(values[0]) : 0;
    }
  }
  const bodyComplete = isWs || bodyMode === "none" || (bodyMode === "length" && bodyRemaining === 0);
  const strippedTarget = strippedPath + (qIdx >= 0 ? target.slice(qIdx) : "");
  const headerLines = parsed.headerLines;
  const tunnelHead =
    `${method} ${strippedTarget} HTTP/1.1\r\n` +
    (headerLines.length > 0 ? headerLines.join("\r\n") + "\r\n" : "") +
    "\r\n";
  return {
    ok: true,
    method,
    target,
    path: strippedPath,
    strippedTarget,
    tunnelHead,
    isWs,
    connClose,
    headerLines,
    headerMap: parsed.headerMap,
    bodyMode,
    bodyRemaining,
    bodyComplete,
  };
}

function parseResponseHead(headBuf) {
  const text = headBuf.toString("latin1");
  if (!text.endsWith("\r\n\r\n")) return null;
  const lines = text.slice(0, -4).split("\r\n");
  const m = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(lines[0] ?? "");
  if (m === null) return null;
  const headers = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      headers.push({ raw: line, continuation: true });
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    headers.push({ raw: line, name, lower: name.toLowerCase(), value, continuation: false });
  }
  return { statusLine: lines[0], status: Number(m[1]), headers };
}

function headerHasToken(values, token) {
  for (const value of values ?? []) {
    for (const part of String(value).split(",")) {
      if (part.trim().toLowerCase() === token) return true;
    }
  }
  return false;
}

function errorResponse(status, message) {
  const phrase = STATUS_TEXT[status] ?? "Error";
  const body = `${message}\n`;
  return Buffer.from(
    `HTTP/1.1 ${status} ${phrase}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n` +
      `Connection: close\r\n\r\n${body}`,
    "latin1",
  );
}

/** 纯函数：把指向 session.origin 的绝对 Location 改写成代理前缀 URL（§5.15.6）。 */
export function rewriteProxyLocation(value, { sessionOrigin = "", proxyPort, prefix } = {}) {
  if (sessionOrigin === "") return value;
  let u;
  try {
    u = new URL(value);
  } catch {
    return value;
  }
  let origin = sessionOrigin;
  try {
    origin = new URL(sessionOrigin).origin;
  } catch {
    origin = String(sessionOrigin).replace(/\/+$/, "");
  }
  if (u.origin !== origin) return value;
  return `http://127.0.0.1:${proxyPort}/${prefix}${u.pathname}${u.search}${u.hash}`;
}

function rewriteParsedResponseHead(parsed, { sessionOrigin = "", proxyPort, prefix, method = "GET", wantsClose = false, interim = false } = {}) {
  const outLines = [];
  let dropContinuation = false;
  let hasCL = false;
  let hasTE = false;
  let connectionClose = false;
  for (const h of parsed.headers) {
    if (h.continuation === true) {
      if (!dropContinuation) outLines.push(h.raw);
      continue;
    }
    dropContinuation = false;
    if (h.lower === "set-cookie" || h.lower === "set-cookie2") {
      dropContinuation = true;
      continue;
    }
    if (h.lower === "content-length") hasCL = true;
    if (h.lower === "transfer-encoding") hasTE = true;
    if (h.lower === "connection" && headerHasToken([h.value], "close")) connectionClose = true;
    if (h.lower === "location") {
      const next = rewriteProxyLocation(h.value, { sessionOrigin, proxyPort, prefix });
      outLines.push(next !== h.value ? `${h.name}: ${next}` : h.raw);
      continue;
    }
    outLines.push(h.raw);
  }
  let mustClose = interim === true ? false : wantsClose === true;
  // 1xx interim（101 单独直穿）不补 Connection: close；只做 Set-Cookie 删除与 Location 改写。
  // §5.15.6 唯一例外（终态响应）：既无 Content-Length 又无 Transfer-Encoding、且不是 HEAD 响应
  // → 补 Connection: close，并在 tunnel.eof 后关闭浏览器侧连接。
  if (interim !== true && !hasCL && !hasTE && String(method).toUpperCase() !== "HEAD") {
    mustClose = true;
    if (!connectionClose) {
      // 去掉旧的 Connection（如 keep-alive），只保留一条 Connection: close。
      for (let i = outLines.length - 1; i >= 0; i--) {
        if (/^connection\s*:/i.test(outLines[i])) outLines.splice(i, 1);
      }
      outLines.push("Connection: close");
    }
  }
  const text = `${parsed.statusLine}\r\n${outLines.join("\r\n")}\r\n\r\n`;
  return { buffer: Buffer.from(text, "latin1"), text, mustClose };
}

/**
 * 纯函数：响应头三处改动（§5.15.6，供三端差分对拍）。
 * 仅允许：① 删 Set-Cookie/Set-Cookie2；② 改写指向 session.origin 的绝对 Location；
 * ③ 终态响应无 CL 且无 TE 且非 HEAD 时补 Connection: close。1xx interim 不做 ③。
 *
 * @param {Buffer|string} rawHead 完整响应头（含末尾 `\r\n\r\n`）
 * @param {{sessionOrigin?:string, proxyPort:number, prefix:string, method?:string, wantsClose?:boolean, interim?:boolean}} opts
 * @returns {{ok:true,status:number,statusLine:string,buffer:Buffer,text:string,mustClose:boolean}|{ok:false,error:"bad-response"}}
 */
export function rewriteProxyResponseHead(rawHead, options = {}) {
  const headBuf = Buffer.isBuffer(rawHead) ? rawHead : Buffer.from(String(rawHead ?? ""), "latin1");
  const parsed = parseResponseHead(headBuf);
  if (parsed === null) return { ok: false, error: "bad-response" };
  const out = rewriteParsedResponseHead(parsed, options);
  return { ok: true, status: parsed.status, statusLine: parsed.statusLine, ...out };
}

/** chunked 请求体边界状态机初值（纯数据，供 stepChunkedBody / 差分对拍使用）。 */
export function initialChunkedBodyState() {
  return { state: "size", remaining: 0 };
}

/**
 * 纯函数：chunked 请求体原始分帧状态机（不重编码，保留 chunk-size 行/扩展/CRLF/trailer）。
 * 每次喂入任意字节切片，返回消费字节数、原样转发片段、是否完成与错误。
 *
 * @param {{state:"size"|"data"|"data-crlf"|"trailers"|"done"|"invalid", remaining:number}} state
 * @param {Buffer|Uint8Array} buf
 * @returns {{state:{state:string,remaining:number}, consumed:number, piece:Buffer|null, complete:boolean, error:null|"bad-chunk"|"bad-trailers"}}
 */
export function stepChunkedBody(state, buf) {
  const cur = { state: state?.state ?? "size", remaining: Number.isInteger(state?.remaining) ? state.remaining : 0 };
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
  const out = (nextState, remaining, consumed, complete, error = null, piece = null) => ({
    state: { state: nextState, remaining },
    consumed,
    piece,
    complete,
    error,
  });
  if (cur.state === "done") return out("done", 0, 0, true);
  if (cur.state === "invalid") return out("invalid", 0, 0, true);
  if (cur.state === "size") {
    const eol = data.indexOf("\r\n");
    if (eol < 0) return out("size", cur.remaining, 0, false);
    const lineText = data.subarray(0, eol).toString("latin1");
    const sizeText = lineText.split(";")[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeText)) {
      return out("invalid", 0, eol + 2, true, "bad-chunk", data.subarray(0, eol + 2));
    }
    const size = Number.parseInt(sizeText, 16);
    return out(size === 0 ? "trailers" : "data", size, eol + 2, false, null, data.subarray(0, eol + 2));
  }
  if (cur.state === "data") {
    if (cur.remaining <= 0) return out("data-crlf", 0, 0, false);
    const n = Math.min(cur.remaining, data.length);
    if (n === 0) return out("data", cur.remaining, 0, false);
    const left = cur.remaining - n;
    return out(left === 0 ? "data-crlf" : "data", left, n, false, null, data.subarray(0, n));
  }
  if (cur.state === "data-crlf") {
    if (data.length < 2) return out("data-crlf", 0, 0, false);
    if (data[0] !== 13 || data[1] !== 10) {
      return out("invalid", 0, 2, true, "bad-chunk", data.subarray(0, 2));
    }
    return out("size", 0, 2, false, null, data.subarray(0, 2));
  }
  if (cur.state === "trailers") {
    if (data.length >= 2 && data[0] === 13 && data[1] === 10) {
      return out("done", 0, 2, true, null, data.subarray(0, 2));
    }
    const idx = data.indexOf("\r\n\r\n");
    if (idx < 0) {
      if (data.length > 65536) return out("invalid", 0, data.length, true, "bad-trailers", data);
      return out("trailers", 0, 0, false);
    }
    const n = idx + 4;
    return out("done", 0, n, true, null, data.subarray(0, n));
  }
  return out("done", 0, 0, true);
}

/**
 * 启动回环代理并打开一次 web.session。
 *
 * @param {{
 *   link?: any, relayUrl?: string, channel?: string, secret?: string, relayToken?: string,
 *   stallMs?: number, maxQueue?: number, maxStreams?: number,
 *   startTimeoutMs?: number, log?: (level:string, message:string, extra?:object) => void,
 * }} [options]
 * @returns {Promise<{url:string|null, port:number|null, prefix:string, stop:()=>Promise<void>,
 *   stats:()=>object, on:(event:string, cb:(arg:any)=>void)=>any, off:(event:string, cb:any)=>any,
 *   logs:any[], stopped:boolean, _test:{client:any}}>}
 */
export async function startLoopbackProxy(options = {}) {
  const stallMs =
    typeof options.stallMs === "number" && Number.isFinite(options.stallMs) && options.stallMs > 0
      ? options.stallMs
      : 15000;
  const maxQueue =
    Number.isInteger(options.maxQueue) && options.maxQueue >= 0 ? options.maxQueue : 32;
  const startTimeoutMs =
    typeof options.startTimeoutMs === "number" && options.startTimeoutMs > 0
      ? options.startTimeoutMs
      : 15000;
  // prefix 每次启动随机 ≥128 bit（这里 24 字节 = 192 bit），字符集 [A-Za-z0-9_-]（base64url）。
  const prefix = randomBytes(24).toString("base64url");
  const userLog = typeof options.log === "function" ? options.log : null;
  const logs = [];
  const listeners = new Map();
  const counters = {
    requests: 0,
    responses: 0,
    wsUpgrades: 0,
    queuedTotal: 0,
    rejected503: 0,
    reauth: 0,
    reauthOk: 0,
    reauthFail: 0,
    seqGap: 0,
    stall: 0,
    clientIdle: 0,
    bytesToHost: 0,
    bytesFromHost: 0,
    gateRejected: 0,
    unauthorized: 0,
    unavailable: 0,
    peakActiveStreams: 0,
  };

  function log(level, message, extra) {
    const entry = { level, message, ...(extra ?? {}) };
    logs.push(entry);
    if (logs.length > 500) logs.shift();
    if (userLog !== null) {
      try {
        userLog(level, message, extra ?? {});
      } catch {
        /* ignore */
      }
    }
  }
  function emit(event, payload) {
    for (const cb of [...(listeners.get(event) ?? [])]) {
      try {
        cb(payload);
      } catch {
        /* 监听器异常不影响代理 */
      }
    }
  }

  let url = null;
  let port = null;
  let stopped = false;
  let stopping = false;
  let started = false;
  let linkReady = false;
  let awaitsLinkReady = false;
  let startupUnavailableEmitted = false;
  let stopPromise = null;
  let unregisterLink = () => {};
  let tunnel = null;
  let sessionOrigin = "";
  let effectiveMaxStreams = 12;
  let server = null;
  let authTask = null;

  const sockets = new Set();
  const activeConns = new Set();
  /** gate 拒绝的路径前缀（只到 `?` 之前；去重，最多 16 条；不含头/body/query/bearer）。 */
  const gateRejectedPaths = [];
  /** @type {Map<string, any>} streamId -> request */
  const active = new Map();
  /** @type {any[]} 等待 maxStreams 空位的请求（FIFO） */
  const queue = [];

  const proxy = {
    get url() {
      return url;
    },
    get port() {
      return port;
    },
    prefix,
    get stopped() {
      return stopped;
    },
    get logs() {
      return logs;
    },
    on(event, cb) {
      if (typeof cb !== "function") return proxy;
      const arr = listeners.get(event);
      if (arr === undefined) listeners.set(event, [cb]);
      else arr.push(cb);
      return proxy;
    },
    off(event, cb) {
      const arr = listeners.get(event);
      if (arr === undefined) return proxy;
      const idx = arr.indexOf(cb);
      if (idx >= 0) arr.splice(idx, 1);
      return proxy;
    },
    stop() {
      return shutdownInternal({ sendClose: true, sendAborts: true, reason: "proxy-stop", emitReset: false });
    },
    stats() {
      let activeHttp = 0;
      let activeWs = 0;
      for (const r of active.values()) {
        if (r.isWs) activeWs++;
        else activeHttp++;
      }
      return {
        ...counters,
        activeStreams: active.size,
        activeHttp,
        activeWs,
        queueLength: queue.length,
        maxStreams: effectiveMaxStreams,
        maxQueue,
        stallMs,
        stopped,
        gateRejectedPaths: [...gateRejectedPaths],
        rejectedPaths: [...gateRejectedPaths],
      };
    },
    _test: {
      get client() {
        return tunnel;
      },
      /** 测试用：当前代理侧活跃流快照（用于注入合成 401/unknown-stream 等确定性故障）。 */
      activeStreams() {
        return [...active.entries()].map(([id, req]) => ({
          id,
          kind: req.isWs ? "ws" : "http",
          method: req.method,
          path: req.path,
          stream: req.stream,
        }));
      },
      currentRequests() {
        return [...activeConns]
          .filter((c) => c.current !== null)
          .map((c) => ({
            path: c.current.path,
            bodyComplete: c.current.bodyComplete,
            bodyTotalBytes: c.current.bodyTotalBytes,
            replayable: c.current.replayable,
            chunkState: c.current.chunkState,
            chunkRemaining: c.current.chunkRemaining,
            authPending: c.current.authPending,
            done: c.current.done,
            bufferBytes: c.buf.length,
            paused: typeof c.socket.isPaused === "function" ? c.socket.isPaused() : null,
            closing: c.closing,
            connBusy: c.busy,
            queued: c.current.queued,
            bodyPumpPending: c.current.bodyPumpPromise !== null,
          }));
      },
    },
  };

  // ---- 链路接入（link 可由调用方传入，也可由 relayUrl/channel/secret 自建）----------------
  const linkOwned = !options.link;
  if (!linkOwned) {
    const l = options.link;
    if (!l || typeof l.send !== "function" || !l.corr) throw new Error("startLoopbackProxy: invalid link");
    // RelayLink 没有 `ready` getter（ready 通过 onStatus("ready") 通知）；RelayClient 有布尔 ready。
    // LoopbackLink 没有 ws/ready，构造时就已 ready（且没有 relayCaps → 后面按 relay-no-volatile 处理）。
    awaitsLinkReady =
      typeof l.ready === "boolean" ||
      l.constructor?.name === "RelayLink" ||
      l.constructor?.name === "RelayClient" ||
      l.ws !== undefined;
    linkReady = awaitsLinkReady
      ? l.ready === true || (Array.isArray(l.relayCaps) && l.relayCaps.includes("volatile"))
      : true;
  } else {
    if (typeof options.relayUrl !== "string" || typeof options.channel !== "string" || typeof options.secret !== "string") {
      throw new Error("startLoopbackProxy: need link or {relayUrl, channel, secret}");
    }
  }

  let link = options.link ?? null;
  let tunnelRef = null;
  const onLinkMessage = (m) => {
    if (tunnelRef !== null) tunnelRef.handle(m);
  };
  const onLinkStatus = (s) => handleLinkStatus(s);
  const onLinkPeer = (joined, role) => handlePeer(joined, role);
  if (link === null) {
    link = new RelayLink({
      relayUrl: options.relayUrl,
      channel: options.channel,
      secret: options.secret,
      token: options.relayToken ?? "",
      role: "client",
      epochStore: new EpochStore(null),
      onMessage: onLinkMessage,
      onStatus: onLinkStatus,
      onPeer: onLinkPeer,
    });
  }
  tunnel = new TunnelClient(link, {});
  tunnelRef = tunnel;
  if (!linkOwned) {
    unregisterLink = attachLinkEntry(link, {
      onMessage: (m) => tunnelRef?.handle(m) === true,
      onStatus: onLinkStatus,
      onPeer: onLinkPeer,
      onLinkClosed: () => {
        if (started && !stopping && !stopped) handleLinkLoss("link-closed");
      },
    });
  }

  function handleLinkStatus(s) {
    if (s === "ready") {
      linkReady = true;
      return;
    }
    if (s === "disconnected") {
      linkReady = false;
      if (started && !stopping && !stopped) handleLinkLoss("link-disconnected");
      return;
    }
    if (typeof s === "string" && (s.startsWith("fatal:") || s.includes("peer proof invalid") || s.includes("peer epoch rejected"))) {
      linkReady = false;
      if (started && !stopping && !stopped) handleLinkLoss("link-fatal");
    }
  }
  function handlePeer(joined, role) {
    if (joined === false && role === "host" && started && !stopping && !stopped) handleLinkLoss("peer-left");
  }
  function handleLinkLoss(reason) {
    if (stopping || stopped) return;
    log("warn", "proxy reset", { reason });
    void shutdownInternal({ sendClose: false, sendAborts: false, reason, emitReset: true });
  }

  // ---- 启动：等 link ready → 校验 relay caps → web.session → 监听 127.0.0.1:0 -------------
  const deadline = Date.now() + startTimeoutMs;
  let wsOpenSince = 0;
  while (linkReady !== true && !link.closed && Date.now() < deadline) {
    // 兜底：调用方传入一个「已经 ready 的旧中继 RelayLink」时可能错过 ready 事件；
    // ws 已 OPEN 一小段时间且仍无任何 caps → 当作已 ready（随后 caps 为空 → relay-no-volatile）。
    if (awaitsLinkReady && link.ws?.readyState === 1) {
      if (wsOpenSince === 0) wsOpenSince = Date.now();
      else if (Date.now() - wsOpenSince >= 1000) {
        linkReady = true;
        break;
      }
    }
    if (awaitsLinkReady && link.ws?.readyState !== 1) wsOpenSince = 0;
    await sleep(10);
  }
  if (linkReady !== true) {
    return unavailableAtStartup(link.closed ? "link-down" : "link-timeout");
  }
  const caps = Array.isArray(link.relayCaps) ? link.relayCaps : [];
  if (!caps.includes("volatile")) {
    return unavailableAtStartup("relay-no-volatile");
  }

  let session;
  try {
    session = await tunnel.openSession(startTimeoutMs);
  } catch (e) {
    const msgText = String(e && e.message ? e.message : e);
    const m = /^web-unavailable:\s*([^\s]+)/.exec(msgText);
    return unavailableAtStartup(m ? m[1] : "session-failed");
  }
  try {
    sessionOrigin = new URL(String(session.origin ?? "")).origin;
  } catch {
    sessionOrigin = String(session.origin ?? "").replace(/\/+$/, "");
  }
  const hardMax = session.limits && Number.isInteger(session.limits.maxStreams) ? session.limits.maxStreams : 12;
  const wantMax = Number.isInteger(options.maxStreams) && options.maxStreams > 0 ? options.maxStreams : hardMax;
  effectiveMaxStreams = Math.max(1, Math.min(hardMax, wantMax));

  server = net.createServer({ allowHalfOpen: true }, handleBrowserSocket);
  server.on("error", (e) => {
    log("error", "proxy server error", { code: e && e.code ? String(e.code) : "error" });
  });
  await new Promise((resolveListen, rejectListen) => {
    const onErr = (e) => rejectListen(e);
    server.once("error", onErr);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onErr);
      resolveListen(undefined);
    });
  });
  port = server.address().port;
  url = `http://127.0.0.1:${port}/${prefix}/`;
  started = true;
  log("info", "proxy started", { port });
  return proxy;

  function unavailableAtStartup(reason) {
    stopped = true;
    stopping = true;
    counters.unavailable += 1;
    log("warn", "proxy unavailable", { reason });
    try {
      unregisterLink();
    } catch {
      /* ignore */
    }
    if (linkOwned) {
      try {
        link.close();
      } catch {
        /* ignore */
      }
    }
    stopPromise = Promise.resolve();
    // 让 await startLoopbackProxy() 的调用方先拿到对象、挂上 on('unavailable')，再派发事件。
    setImmediate(() => {
      if (startupUnavailableEmitted !== true) {
        startupUnavailableEmitted = true;
        emit("unavailable", { reason });
      }
    });
    return proxy;
  }

  // ---- 停止 / 重置 ----------------------------------------------------------------------
  function shutdownInternal({ sendClose, sendAborts, reason, emitReset }) {
    if (stopPromise !== null) return stopPromise;
    stopping = true;
    stopped = true;
    log("info", "proxy stopping", { reason });
    // 先拆全部活流；同步阶段完成，随后再 await server.close。
    for (const r of new Set(active.values())) {
      clearStall(r);
      clearIdle(r);
      r.suppressAbort = true;
      const st = r.stream;
      r.stream = null;
      r.slotHeld = false;
      if (st && st.state === "open") {
        try {
          st.abort(sendAborts ? "client-abort" : "client-reset");
        } catch {
          /* ignore */
        }
      }
    }
    active.clear();
    for (const q of queue.splice(0)) {
      q.queued = false;
      clearStall(q);
      clearIdle(q);
      if (!q.done) {
        q.suppressAbort = true;
        const st = q.stream;
        q.stream = null;
        if (st && st.state === "open") {
          try {
            st.abort(sendAborts ? "client-abort" : "client-reset");
          } catch {
            /* ignore */
          }
        }
        finishRequest(q, { destroySocket: true });
      }
    }
    if (sendClose && tunnel.session !== null) {
      try {
        tunnel.closeSession(); // 发 web.close（TunnelClient 按 caps 决定 volatile）
      } catch {
        /* ignore */
      }
    } else {
      try {
        tunnel.reset("proxy-stop");
      } catch {
        /* ignore */
      }
    }
    if (emitReset) emit("reset", { reason });
    try {
      unregisterLink();
    } catch {
      /* ignore */
    }
    stopPromise = (async () => {
      if (server !== null) {
        const srvClosed = new Promise((resolveClose) => {
          try {
            server.close(() => resolveClose(undefined));
          } catch {
            resolveClose(undefined);
          }
        });
        for (const c of [...activeConns]) {
          const s = c.socket;
          if (c.gracefulEnd === true) {
            try {
              s.end();
            } catch {
              /* ignore */
            }
          } else {
            try {
              s.destroy();
            } catch {
              /* ignore */
            }
          }
        }
        await Promise.race([
          srvClosed,
          sleep(800).then(() => {
            for (const s of [...sockets]) {
              try {
                s.destroy();
              } catch {
                /* ignore */
              }
            }
          }),
        ]);
      }
      if (linkOwned) {
        // 给 web.close / abort 一点落到 WS 的机会，再关自建链路。
        await sleep(30);
        try {
          link.close();
        } catch {
          /* ignore */
        }
      }
      stopping = false;
    })();
    return stopPromise;
  }

  // ---- 浏览器连接与 HTTP/1.1 解析 --------------------------------------------------------
  function handleBrowserSocket(socket) {
    const conn = {
      socket,
      buf: Buffer.alloc(0),
      busy: false,
      closed: false,
      closing: false,
      gracefulEnd: false,
      readEnded: false,
      current: null,
      upgradedReq: null,
    };
    sockets.add(socket);
    activeConns.add(conn);
    try {
      socket.setNoDelay(true);
    } catch {
      /* ignore */
    }
    socket.on("data", (chunk) => onSocketData(conn, chunk));
    socket.on("end", () => {
      conn.readEnded = true;
      // 浏览器 FIN：升级后的 ws 连接关闭（由 onConnClosed 对隧道发 ws tunnel.eof 半关闭）；
      // allowHalfOpen=true 下要主动收掉浏览器侧半开 socket。
      if (conn.upgradedReq !== null) {
        // ws 升级前/后浏览器 FIN 都视为浏览器连接已关：主动 destroy 触发 close；
        // 升级后由 onConnClosed 对隧道发 ws tunnel.eof，升级前则按普通关闭 abort(client-abort)。
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      // §5.15.6 补订：等待重认证时若浏览器已半关闭但请求体没读完 → 无法捕获完整原始体，回 502。
      const authReq = conn.current;
      if (authReq && !authReq.done && authReq.authPending && !authReq.bodyComplete) {
        respondError(authReq, 502, "replay-body-incomplete");
        return;
      }
      const cur = conn.current;
      if (cur && !cur.done) {
        // §5.15.2 补订：浏览器连接已关闭（FIN）且仍有在途 http 请求 → tunnel.abort(client-abort)，
        // 绝不对 http 发 tunnel.eof；释放流与槽位，不再向已关闭的浏览器回包。
        clearStall(cur);
        clearIdle(cur);
        cur.suppressAbort = true;
        const st = cur.stream;
        cur.stream = null;
        if (st && st.state === "open") {
          try {
            st.abort("client-abort");
          } catch {
            /* ignore */
          }
        }
        finishRequest(cur, { destroySocket: true });
        return;
      }
      if (!conn.busy && !conn.upgradedReq && !conn.closing) {
        conn.closing = true;
        try {
          socket.end();
        } catch {
          /* ignore */
        }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      conn.closed = true;
      conn.closing = true;
      sockets.delete(socket);
      activeConns.delete(conn);
      onConnClosed(conn);
    });
  }

  function onSocketData(conn, chunk) {
    if (conn.closed || conn.closing || stopping) return;
    if (conn.upgradedReq !== null) {
      const req = conn.upgradedReq;
      if (req.wsUpgraded) {
        queueWsSend(req, chunk);
      } else {
        // 101 之前浏览器不该发数据；若抢跑则留到升级成功后原样送出。
        req.wsEarlyBuf.push(Buffer.from(chunk));
      }
      return;
    }
    conn.buf = conn.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([conn.buf, chunk]);
    if (!conn.busy) {
      pumpConn(conn);
      return;
    }
    const req = conn.current;
    if (req && !req.queued && !req.done && !req.bodyComplete) void pumpBody(req);
  }

  /** 只取被拒请求的路径前缀（截到 `?` 之前；绝不含头/body/query）。 */
  function recordGateRejected(path) {
    if (typeof path !== "string" || path === "") return;
    const idx = gateRejectedPaths.indexOf(path);
    if (idx >= 0) gateRejectedPaths.splice(idx, 1);
    gateRejectedPaths.push(path);
    while (gateRejectedPaths.length > 16) gateRejectedPaths.shift();
  }

  /** §5.15.6 补订：门禁拒绝统一出口（400/404 都计数、记路径、不转发不开流）。 */
  function gateReject(conn, status, path) {
    counters.gateRejected += 1;
    recordGateRejected(path);
    conn.closing = true;
    const phrase = status === 400 ? "Bad Request" : "Not Found";
    try {
      conn.socket.end(`HTTP/1.1 ${status} ${phrase}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    } catch {
      try {
        conn.socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  function pumpConn(conn) {
    if (conn.closed || conn.closing || conn.busy || conn.upgradedReq !== null || stopping) return;
    const sep = conn.buf.indexOf("\r\n\r\n");
    if (sep < 0) {
      if (conn.buf.length > 128 * 1024) gateReject(conn, 400, bestEffortGatePath(conn.buf));
      return;
    }
    const headBuf = Buffer.from(conn.buf.subarray(0, sep + 4));
    conn.buf = conn.buf.subarray(sep + 4);
    const gated = gateHttpRequest(headBuf, { port, prefix });
    if (gated.ok !== true) {
      gateReject(conn, gated.status, gated.path);
      return;
    }
    const req = buildRequestFromGate(conn, gated);
    conn.current = req;
    conn.busy = true;
    counters.requests += 1;
    if (req.isWs) conn.upgradedReq = req;
    scheduleRequest(req, { replay: false });
  }

  function buildRequestFromGate(conn, gated) {
    const connClose = gated.connClose;
    return {
      conn,
      method: gated.method,
      originalTarget: gated.target,
      target: gated.strippedTarget,
      path: gated.path,
      isWs: gated.isWs,
      tunnelHead: gated.tunnelHead,
      connClose,
      wantsClose: connClose,
      bodyMode: gated.bodyMode,
      bodyRemaining: gated.bodyRemaining,
      bodyComplete: gated.bodyComplete,
      bodyError: null,
      chunkState: "size",
      chunkRemaining: 0,
      bodyBufs: [],
      bodyTotalBytes: 0,
      replayable: true,
      bodyWaiters: [],
      bodyPumpPromise: null,
      stream: null,
      attempt: 0,
      slotHeld: false,
      slotStreamId: null,
      queued: false,
      pendingReplay: false,
      done: false,
      suppressAbort: false,
      forwarding: true,
      forwardedPieces: 0,
      authPending: false,
      reauthAttempted: false,
      respHeadBuf: Buffer.alloc(0),
      respHeadParsed: false,
      headForwarded: false,
      responded: false,
      wsUpgraded: false,
      wsEarlyBuf: [],
      wsSendChain: Promise.resolve(),
      mustClose: connClose,
      status: null,
      stallTimer: null,
      idleTimer: null,
      lastInboundAt: Date.now(),
    };
  }

  // ---- maxStreams 排队 -------------------------------------------------------------------
  function scheduleRequest(req, { replay = false } = {}) {
    if (stopping || stopped) {
      respondError(req, 503, "proxy-stopped");
      return;
    }
    req.pendingReplay = replay;
    // 认证恢复期间不开新流；新到的请求先排队，恢复成功后由 drainQueue 继续。
    if (authTask === null && active.size < effectiveMaxStreams) {
      startRequestAttempt(req);
      return;
    }
    if (queue.length < maxQueue) {
      req.queued = true;
      queue.push(req);
      counters.queuedTotal += 1;
      try {
        req.conn.socket.pause();
      } catch {
        /* ignore */
      }
      log("info", "proxy request queued", { queued: queue.length });
      return;
    }
    counters.rejected503 += 1;
    respondError(req, 503, "queue-full");
  }

  function drainQueue() {
    // 重认证进行中时不得开新流（排队请求保留，待新会话就绪后统一放行）。
    if (stopping || stopped || authTask !== null) return;
    while (active.size < effectiveMaxStreams && queue.length > 0) {
      const next = queue.shift();
      if (next.done || next.conn.closed || next.conn.socket.destroyed) continue;
      next.queued = false;
      try {
        next.conn.socket.resume();
      } catch {
        /* ignore */
      }
      startRequestAttempt(next);
    }
  }

  function releaseSlot(req) {
    if (!req.slotHeld) return;
    req.slotHeld = false;
    if (req.slotStreamId !== null) {
      if (active.get(req.slotStreamId) === req) active.delete(req.slotStreamId);
      req.slotStreamId = null;
    }
    drainQueue();
  }

  // ---- 请求启动 / 请求体流式转发 ---------------------------------------------------------
  function startRequestAttempt(req) {
    if (stopping || stopped || req.done) return;
    const replay = req.pendingReplay === true;
    req.pendingReplay = false;
    let stream;
    try {
      stream = tunnel.openStream(req.isWs ? "ws" : "http");
    } catch {
      respondError(req, 502, "stream-open-failed");
      return;
    }
    req.attempt += 1;
    req.stream = stream;
    req.forwarding = true;
    req.forwardedPieces = 0;
    req.slotHeld = true;
    req.slotStreamId = stream.id;
    active.set(stream.id, req);
    counters.peakActiveStreams = Math.max(counters.peakActiveStreams, active.size);
    // 测试钩子可据此识别流（TunnelStream 本身不知道 HTTP 路径）。
    stream.proxyMeta = { method: req.method, path: req.path, target: req.target };

    stream.on("data", (buf) => {
      if (req.stream !== stream || req.done) return;
      counters.bytesFromHost += buf.length;
      onStreamData(req, stream, buf);
    });
    stream.on("activity", (type) => {
      if (req.stream !== stream || req.done) return;
      onStreamActivity(req, stream, type);
    });
    stream.on("send", () => {
      if (req.stream !== stream || req.done) return;
      onStreamSend(req, stream);
    });
    stream.on("blocked", () => {
      if (req.stream !== stream || req.done) return;
      onStreamBlocked(req, stream);
    });
    stream.on("eof", () => {
      if (req.stream !== stream) return;
      onStreamEof(req, stream);
    });
    stream.on("abort", (reason) => {
      if (req.stream !== stream) return;
      onStreamAbort(req, stream, typeof reason === "string" ? reason : "aborted");
    });
    try {
      stream.sendHead(req.tunnelHead);
    } catch {
      onStreamAbort(req, stream, "client-abort");
      return;
    }
    // §5.15.6 补订：httpIdleMs（取会话 limits）内双向都要有进展；head 已发本身算一次出站进展。
    // 之后每次调度器又发出一块 tunnel.data（TunnelStream "send" 事件）与任意入站帧都会续期；
    // ws 不设这个兜底。
    armIdle(req, stream);
    if (replay) {
      // 401 重放：请求体在恢复期间已排空并保存，按原字节顺序重发。
      void (async () => {
        try {
          for (const piece of req.bodyBufs) {
            if (req.stream !== stream || req.done || !req.forwarding) break;
            await stream.send(piece);
            req.forwardedPieces += 1;
            counters.bytesToHost += piece.length;
          }
        } catch {
          /* 流的 abort 事件负责收尾 */
        }
      })();
      return;
    }
    if (!req.isWs && !req.bodyComplete) void pumpBody(req);
  }

  function takeBodyPiece(req, buf) {
    if (req.bodyComplete) return { consumed: 0, complete: true, piece: null };
    if (req.bodyMode === "length") {
      if (req.bodyRemaining <= 0) {
        req.bodyComplete = true;
        return { consumed: 0, complete: true, piece: null };
      }
      const n = Math.min(req.bodyRemaining, buf.length);
      if (n === 0) return { consumed: 0, complete: false, piece: null };
      req.bodyRemaining -= n;
      if (req.bodyRemaining === 0) req.bodyComplete = true;
      return { consumed: n, complete: req.bodyComplete, piece: buf.subarray(0, n) };
    }
    if (req.bodyMode === "chunked") {
      const res = stepChunkedBody({ state: req.chunkState, remaining: req.chunkRemaining }, buf);
      req.chunkState = res.state.state;
      req.chunkRemaining = res.state.remaining;
      if (res.error !== null) req.bodyError = res.error;
      if (res.complete) req.bodyComplete = true;
      return { consumed: res.consumed, complete: res.complete, piece: res.piece };
    }
    req.bodyComplete = true;
    return { consumed: 0, complete: true, piece: null };
  }

  function notifyBodyComplete(req) {
    if (!req.bodyComplete) return;
    flushBodyWaiters(req);
  }

  /** 请求体排空等待者：完成或被销毁（401 恢复期间浏览器断开）时都要放行，避免 authTask 悬挂。 */
  function flushBodyWaiters(req) {
    const waiters = req.bodyWaiters.splice(0);
    for (const fn of waiters) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  function waitBodyComplete(req) {
    if (req.bodyComplete) return Promise.resolve();
    return new Promise((resolveWait) => req.bodyWaiters.push(resolveWait));
  }

  function pumpBody(req) {
    if (req.isWs || req.bodyComplete) {
      notifyBodyComplete(req);
      return Promise.resolve();
    }
    if (req.bodyPumpPromise !== null) return req.bodyPumpPromise;
    const run = (async () => {
      try {
        while (!req.done && !req.bodyComplete) {
          const conn = req.conn;
          if (conn.buf.length === 0) break;
          const taken = takeBodyPiece(req, conn.buf);
          if (taken.consumed === 0) break;
          const piece = Buffer.from(conn.buf.subarray(0, taken.consumed));
          conn.buf = conn.buf.subarray(taken.consumed);
          // §5.15.6 补订：401/unknown-stream 重放缓冲上限 256KiB（含 chunked 原始分帧字节）。
          // 超过上限只放弃重放捕获（正常转发不受影响）；若此刻正在等重认证，则 502 让页面重试。
          req.bodyTotalBytes += piece.length;
          if (req.replayable) {
            if (req.bodyTotalBytes <= REPLAY_BODY_LIMIT) {
              req.bodyBufs.push(piece);
            } else {
              req.replayable = false;
              req.bodyBufs = [];
            }
          }
          if (req.bodyError !== null) {
            const st = req.stream;
            if (st && st.state === "open") {
              req.suppressAbort = true;
              req.stream = null;
              try {
                st.abort("client-abort");
              } catch {
                /* ignore */
              }
            }
            respondError(req, 400, "bad-request-body");
            return;
          }
          if (req.authPending && !req.replayable) {
            respondError(req, 502, "replay-body-too-large");
            return;
          }
          const stream = req.stream;
          if (stream !== null && req.forwarding && !req.authPending && stream.state === "open") {
            try {
              if (!conn.socket.destroyed) conn.socket.pause();
              await stream.send(piece);
              if (req.stream === stream && req.forwarding) {
                req.forwardedPieces += 1;
                counters.bytesToHost += piece.length;
              }
            } catch {
              /* 流的 abort 事件负责收尾；认证恢复时继续排空 */
            } finally {
              if (!conn.closed && !conn.socket.destroyed && !conn.closing && !req.queued && !req.done && !stopping) {
                try {
                  conn.socket.resume();
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }
      } finally {
        if (req.bodyComplete) notifyBodyComplete(req);
      }
    })();
    // 注意：async IIFE 可能同步跑完（例如 conn.buf 为空时立刻 break）；必须在 IIFE 返回后再清空，
    // 否则同步 finally 里置 null 会被后面的赋值覆盖成一个已决 Promise，后续 pumpBody 将永久空转。
    req.bodyPumpPromise = run;
    const clear = () => {
      if (req.bodyPumpPromise === run) req.bodyPumpPromise = null;
    };
    void run.then(clear, clear);
    return run;
  }

  // ---- 响应解析 / 头改写 / WS 直穿 -------------------------------------------------------
  function writeSocket(socket, buf) {
    if (!socket || socket.destroyed || !socket.writable) return;
    try {
      socket.write(buf);
    } catch {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  function rewriteLocation(value) {
    return rewriteProxyLocation(value, { sessionOrigin, proxyPort: port, prefix });
  }

  function rewriteResponseHead(req, parsed, headBuf, { interim = false } = {}) {
    void headBuf;
    return rewriteParsedResponseHead(parsed, {
      sessionOrigin,
      proxyPort: port,
      prefix,
      method: req.method,
      wantsClose: req.wantsClose === true,
      interim,
    });
  }

  function onStreamData(req, stream, buf) {
    if (req.stream !== stream || req.done || req.authPending) return;
    if (req.isWs && req.wsUpgraded) {
      writeSocket(req.conn.socket, buf);
      return;
    }
    if (req.respHeadParsed) {
      writeSocket(req.conn.socket, buf);
      return;
    }
    req.respHeadBuf = req.respHeadBuf.length === 0 ? Buffer.from(buf) : Buffer.concat([req.respHeadBuf, buf]);
    for (;;) {
      const sep = req.respHeadBuf.indexOf("\r\n\r\n");
      if (sep < 0) {
        if (req.respHeadBuf.length > 256 * 1024) {
          requestFail(req, stream, "bad-response");
        }
        return;
      }
      const headBuf = Buffer.from(req.respHeadBuf.subarray(0, sep + 4));
      const rest = req.respHeadBuf.subarray(sep + 4);
      req.respHeadBuf = Buffer.alloc(0);
      const parsed = parseResponseHead(headBuf);
      if (parsed === null) {
        requestFail(req, stream, "bad-response");
        return;
      }
      if (parsed.status === 401) {
        beginAuthRecovery(req, "http-401");
        return;
      }
      if (parsed.status >= 100 && parsed.status < 200 && parsed.status !== 101) {
        // §5.15.6 补订：1xx interim 也剥 Set-Cookie/Set-Cookie2、改写同 origin 绝对 Location；
        // 其余头原样透传，且不补 Connection: close（interim 无 body 定界语义）。
        const interim = rewriteResponseHead(req, parsed, headBuf, { interim: true });
        writeSocket(req.conn.socket, interim.buffer);
        if (rest.length === 0) return;
        req.respHeadBuf = Buffer.from(rest);
        continue;
      }
      if (req.isWs) {
        if (parsed.status === 101) {
          req.wsUpgraded = true;
          req.respHeadParsed = true;
          req.headForwarded = true;
          req.responded = true;
          req.status = 101;
          counters.wsUpgrades += 1;
          writeSocket(req.conn.socket, headBuf);
          if (rest.length > 0) writeSocket(req.conn.socket, rest);
          for (const early of req.wsEarlyBuf.splice(0)) queueWsSend(req, early);
          log("info", "proxy websocket upgraded", { id: stream.id });
          return;
        }
        const rewritten = rewriteResponseHead(req, parsed, headBuf);
        req.respHeadParsed = true;
        req.headForwarded = true;
        req.responded = true;
        req.status = parsed.status;
        req.mustClose = true;
        writeSocket(req.conn.socket, rewritten.buffer);
        if (rest.length > 0) writeSocket(req.conn.socket, rest);
        return;
      }
      const rewritten = rewriteResponseHead(req, parsed, headBuf);
      req.respHeadParsed = true;
      req.headForwarded = true;
      req.responded = true;
      req.status = parsed.status;
      req.mustClose = req.wantsClose === true || rewritten.mustClose === true;
      counters.responses += 1;
      writeSocket(req.conn.socket, rewritten.buffer);
      if (rest.length > 0) writeSocket(req.conn.socket, rest);
      return;
    }
  }

  function queueWsSend(req, chunk) {
    const stream = req.stream;
    if (stream === null || req.done || req.authPending) return;
    const copy = Buffer.from(chunk);
    req.wsSendChain = req.wsSendChain
      .then(async () => {
        if (req.done || req.authPending || req.stream !== stream || stream.state !== "open") return;
        await stream.send(copy);
        counters.bytesToHost += copy.length;
      })
      .catch(() => {
        if (req.done || req.authPending || req.stream !== stream) return;
        req.suppressAbort = true;
        req.stream = null;
        if (stream.state === "open") {
          try {
            stream.abort("client-abort");
          } catch {
            /* ignore */
          }
        }
        emit("stream-abort", { id: stream.id, reason: "client-abort" });
        finishRequest(req, { destroySocket: true });
      });
  }

  // ---- 完整性 / 停滞 ---------------------------------------------------------------------
  function clearStall(req) {
    if (req.stallTimer !== null) {
      clearTimeout(req.stallTimer);
      req.stallTimer = null;
    }
  }

  function clearIdle(req) {
    if (req.idleTimer !== null) {
      clearTimeout(req.idleTimer);
      req.idleTimer = null;
    }
  }

  /**
   * 契约 §5.15.6「http 无进展兜底」（补订：双向）：每条 http 流在 httpIdleMs（取会话 limits）内
   * 既没有收到任何入站帧，也没有本流出站进展（head 已发 / 又发出一块 tunnel.data）→
   * tunnel.abort{reason:"client-idle"} 并销毁该流；ws 流不设这个兜底。
   */
  function armIdle(req, stream) {
    clearIdle(req);
    if (req.isWs) return;
    const rawIdle = Number(stream?.limits?.httpIdleMs);
    if (!Number.isFinite(rawIdle) || rawIdle <= 0) return;
    req.idleTimer = setTimeout(() => {
      req.idleTimer = null;
      if (req.stream !== stream || req.done || req.authPending || stream.state !== "open") return;
      log("warn", "proxy http stream idle", { id: stream.id, idleMs: rawIdle });
      stream.abort("client-idle");
    }, rawIdle);
    req.idleTimer.unref?.();
  }

  function armStall(req, stream, delay = stallMs) {
    clearStall(req);
    req.stallTimer = setTimeout(() => {
      req.stallTimer = null;
      if (req.stream !== stream || req.done || req.authPending || stream.state !== "open") return;
      if (stream.waitingForCredit !== true && stream.outstanding < stream.limits.windowBytes) return;
      log("warn", "proxy stream stalled", { id: stream.id, outstanding: stream.outstanding });
      // 客户端主动中止：TunnelStream.abort 发 tunnel.abort{reason:"client-stall"} 并触发 abort 事件
      stream.abort("client-stall");
    }, Math.max(1, delay));
    req.stallTimer.unref?.();
  }

  function onStreamActivity(req, stream, _type) {
    if (req.stream !== stream || req.done || req.authPending) return;
    req.lastInboundAt = Date.now();
    // 任何入站隧道帧（credit/data/eof/abort）都重置该 http 流的空闲计时。
    armIdle(req, stream);
    if (stream.waitingForCredit === true || stream.outstanding >= stream.limits.windowBytes) {
      // 满窗期间收到 credit/data/eof/abort 都重置停滞计时（§5.15.6）。
      armStall(req, stream, stallMs);
    } else {
      clearStall(req);
    }
  }

  function onStreamSend(req, stream) {
    if (req.stream !== stream || req.done || req.authPending) return;
    // 出站进展（发了一块 tunnel.data）也重置 http 的 idle 计时（§5.15.6 补订，与宿主双向空闲对称）。
    armIdle(req, stream);
    if ((stream.waitingForCredit === true || stream.outstanding >= stream.limits.windowBytes) && req.stallTimer === null) {
      armStall(req, stream, stallMs);
    }
  }

  function onStreamBlocked(req, stream) {
    if (req.stream !== stream || req.done || req.authPending) return;
    // 剩余窗口放不下下一块即视为窗口耗尽；从这里开始计 stallMs。
    if (req.stallTimer === null) {
      armStall(req, stream, stallMs);
    }
  }

  // ---- 流结束 / 中止 / 错误收尾 -----------------------------------------------------------
  function requestFail(req, stream, reason) {
    if (req.stream !== stream || req.done) return;
    clearIdle(req);
    req.suppressAbort = true;
    req.stream = null;
    if (stream.state === "open") {
      try {
        stream.abort("client-abort");
      } catch {
        /* ignore */
      }
    }
    emit("stream-abort", { id: stream.id, reason });
    respondError(req, 502, reason);
  }

  function onStreamEof(req, stream) {
    if (req.stream !== stream || req.done) return;
    clearStall(req);
    clearIdle(req);
    req.stream = null;
    if (req.isWs) {
      if (req.wsUpgraded) {
        log("info", "proxy websocket closed", { id: stream.id });
        req.mustClose = true;
        try {
          req.conn.socket.end();
        } catch {
          /* ignore */
        }
        finishRequest(req, { graceful: true });
        return;
      }
      // 非 101 的拒绝响应（普通 HTTP 响应体）已按 HTTP 规则转发完
      req.mustClose = true;
    }
    if (!req.respHeadParsed) {
      if (!req.authPending) respondError(req, 502, "truncated-response");
      return;
    }
    releaseSlot(req);
    const conn = req.conn;
    const shouldClose = req.mustClose === true || connCloseRequested(req) || !req.bodyComplete || conn.readEnded;
    if (shouldClose) {
      conn.closing = true;
      conn.gracefulEnd = true;
      try {
        conn.socket.end();
      } catch {
        /* ignore */
      }
      finishRequest(req, { graceful: true });
      return;
    }
    finishRequest(req);
  }

  function connCloseRequested(req) {
    return req.wantsClose === true;
  }

  function onStreamAbort(req, stream, reason) {
    if (req.stream !== stream) return;
    if (req.suppressAbort) return;
    if (req.authPending) return;
    clearStall(req);
    clearIdle(req);
    if (reason === "unknown-stream" && !req.reauthAttempted) {
      // 宿主没有 web.session（被 reset / 热替换）→ 与 401 同口径：重开一次会话并重放。
      req.stream = null;
      beginAuthRecovery(req, "host-session-reset");
      return;
    }
    const streamId = stream.id;
    req.stream = null;
    if (reason === "seq-gap") counters.seqGap += 1;
    if (reason === "client-stall") counters.stall += 1;
    if (reason === "client-idle") counters.clientIdle += 1;
    log("warn", "proxy stream aborted", { id: streamId, reason });
    emit("stream-abort", { id: streamId, reason });
    if (req.wsUpgraded || req.headForwarded) {
      // 头已经发给浏览器，不能改写成 502：直接断开（ws 或半截响应）。
      req.suppressAbort = true;
      finishRequest(req, { destroySocket: true });
      return;
    }
    respondError(req, 502, reason);
  }

  // ---- 401 / 会话失效 → 重开会话一次并重放 -------------------------------------------------
  function extractReason(e) {
    const text = String(e && e.message ? e.message : e);
    const m = /^web-unavailable:\s*([^\s]+)/.exec(text);
    return m ? m[1] : "reauth-failed";
  }

  function failQueuedWith502(message) {
    const queued = queue.splice(0);
    for (const q of queued) {
      q.queued = false;
      clearStall(q);
      clearIdle(q);
      if (q.done) continue;
      respondError(q, 502, message);
    }
  }

  function failUnauthorized(req) {
    if (stopping || stopped) return;
    // 先关闸，避免 respondError 释放槽位时 drainQueue 又开新流。
    stopping = true;
    counters.unauthorized += 1;
    if (req) {
      clearStall(req);
      clearIdle(req);
      req.suppressAbort = true;
      const st = req.stream;
      req.stream = null;
      if (st && st.state === "open") {
        try {
          st.abort("client-reset");
        } catch {
          /* ignore */
        }
      }
    }
    if (req && !req.done && !req.headForwarded) respondError(req, 502, "unauthorized");
    // 重放后仍 401：排队等待的请求也统一 502，然后停代理。
    failQueuedWith502("proxy-unavailable");
    log("warn", "proxy unavailable", { reason: "unauthorized" });
    counters.unavailable += 1;
    emit("unavailable", { reason: "unauthorized" });
    // respondError 已把相关浏览器连接标记为 graceful；停代理时保留它们把 502 冲刷完。
    void shutdownInternalForUnavailable("unauthorized");
  }

  function shutdownInternalForUnavailable(reason) {
    if (stopPromise !== null) return stopPromise;
    // 复用 shutdownInternal，但不销毁已由 respondError 标 conn.gracefulEnd 的连接。
    return shutdownInternal({ sendClose: false, sendAborts: false, reason, emitReset: false });
  }

  function beginAuthRecovery(req, cause) {
    if (stopping || stopped || req.done) return;
    if (req.reauthAttempted) {
      failUnauthorized(req);
      return;
    }
    req.reauthAttempted = true;
    req.authPending = true;
    req.forwarding = false;
    counters.reauth += 1;
    log("info", "proxy auth recovery", { cause });
    // §5.15.6 补订：http 重放要求已收完原始请求体且 ≤256KiB（含 chunked 原始分帧）；
    // ws 升级请求没有请求体，按原逻辑重放。
    const replayable = req.isWs || req.replayable;

    // 拆掉全部活流（client-reset）；其它在途请求的浏览器连接直接断开由页面重试。
    // 已排队等待 maxStreams 的请求**保留**（§5.15.6 补订：重认证期间排队等待新会话，不销毁）。
    const victims = [...new Set(active.values())];
    for (const r of victims) {
      clearStall(r);
      clearIdle(r);
      r.suppressAbort = true;
      r.forwarding = false;
      const st = r.stream;
      r.stream = null;
      r.slotHeld = false;
      if (st && st.state === "open") {
        try {
          st.abort("client-reset");
        } catch {
          /* ignore */
        }
      }
      if (r !== req) {
        r.authPending = true;
        r.done = true;
        const c = r.conn;
        if (c.current === r) {
          c.current = null;
          c.busy = false;
        }
        if (c.upgradedReq === r) c.upgradedReq = null;
        c.closing = true;
        try {
          c.socket.destroy();
        } catch {
          /* ignore */
        }
      }
    }
    active.clear();

    if (!replayable) {
      // 请求体已超过重放上限：回 502 让页面重试；仍刷新会话以便队列里的其它请求继续。
      respondError(req, 502, "replay-body-too-large");
    } else {
      // 当前请求若还有请求体未读完：先停止转发，继续从浏览器读完并捕获原始字节（≤256KiB）。
      try {
        req.conn.socket.resume();
      } catch {
        /* ignore */
      }
      if (!req.bodyComplete) {
        req.queued = false;
        void pumpBody(req);
      }
    }
    const bodyReady = replayable ? waitBodyComplete(req) : Promise.resolve();
    authTask = (async () => {
      try {
        await tunnel.openSession(startTimeoutMs);
        if (stopping || stopped) return;
        await bodyReady;
        if (stopping || stopped) return;
        const canReplay = replayable && !req.done && !req.conn.closed && !req.conn.socket.destroyed && req.replayable;
        if (!canReplay) {
          // 连接已关/请求体超限/期间已回 502：只恢复会话并放行队列中的等待者，不重放当前请求。
          if (replayable && !req.done && !req.conn.closed && !req.conn.socket.destroyed) {
            respondError(req, 502, "replay-body-incomplete");
          }
          counters.reauthOk += 1;
          log("info", "proxy session reopened without replay", {});
          authTask = null;
          drainQueue();
          return;
        }
        req.authPending = false;
        req.respHeadBuf = Buffer.alloc(0);
        req.respHeadParsed = false;
        req.headForwarded = false;
        req.responded = false;
        req.wsUpgraded = false;
        req.wsEarlyBuf = [];
        req.forwarding = true;
        req.forwardedPieces = 0;
        req.mustClose = req.wantsClose === true;
        req.status = null;
        req.wsSendChain = Promise.resolve();
        counters.reauthOk += 1;
        log("info", "proxy session reopened", {});
        // 恢复完成：先重放触发者，再放行 maxStreams 队列（以及恢复期间新排队的请求）。
        authTask = null;
        scheduleRequest(req, { replay: true });
        drainQueue();
      } catch (e) {
        counters.reauthFail += 1;
        if (stopping || stopped) return;
        const reason = extractReason(e);
        stopping = true;
        counters.unavailable += 1;
        log("warn", "proxy unavailable", { reason });
        emit("unavailable", { reason });
        if (!req.done && !req.headForwarded) respondError(req, 502, "proxy-unavailable");
        // §5.15.6：重开失败 → 等待中的排队请求也回 502，然后停代理。
        failQueuedWith502("proxy-unavailable");
        void shutdownInternal({ sendClose: false, sendAborts: false, reason, emitReset: false });
      } finally {
        authTask = null;
      }
    })();
  }

  // ---- 回复错误 / 请求收尾 ----------------------------------------------------------------
  function respondError(req, status, message) {
    if (req.done) return;
    if (req.headForwarded || req.wsUpgraded) {
      finishRequest(req, { destroySocket: true });
      return;
    }
    req.responded = true;
    req.headForwarded = true;
    req.mustClose = true;
    clearStall(req);
    clearIdle(req);
    const conn = req.conn;
    conn.closing = true;
    conn.gracefulEnd = true;
    try {
      conn.socket.end(errorResponse(status, message));
    } catch {
      try {
        conn.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    finishRequest(req, { graceful: true });
  }

  function finishRequest(req, opts = {}) {
    if (req.done) return;
    req.done = true;
    flushBodyWaiters(req);
    clearStall(req);
    clearIdle(req);
    if (req.slotHeld) {
      // releaseSlot 会触发 drainQueue；代理停止/整批恢复期间不得再开新流。
      const hold = stopping || stopped || req.authPending;
      if (hold) {
        req.slotHeld = false;
        if (req.slotStreamId !== null) {
          if (active.get(req.slotStreamId) === req) active.delete(req.slotStreamId);
          req.slotStreamId = null;
        }
      } else {
        releaseSlot(req);
      }
    }
    const conn = req.conn;
    if (conn.current === req) {
      conn.current = null;
      conn.busy = false;
    }
    if (conn.upgradedReq === req) conn.upgradedReq = null;
    if (opts.socketGone === true) {
      conn.closing = true;
      return;
    }
    if (opts.destroySocket === true) {
      conn.closing = true;
      try {
        conn.socket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    if (opts.graceful === true) {
      conn.closing = true;
      conn.gracefulEnd = true;
      return;
    }
    if (conn.readEnded) {
      conn.closing = true;
      conn.gracefulEnd = true;
      try {
        conn.socket.end();
      } catch {
        /* ignore */
      }
      return;
    }
    if (!conn.closed && !conn.closing) {
      conn.busy = false;
      pumpConn(conn);
    }
  }

  function onConnClosed(conn) {
    // 队列里挂在这条连接上的请求直接作废
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].conn === conn) {
        const q = queue.splice(i, 1)[0];
        q.queued = false;
        q.done = true;
        q.slotHeld = false;
        clearStall(q);
        clearIdle(q);
      }
    }
    const req = conn.current;
    if (req && !req.done) {
      clearStall(req);
      clearIdle(req);
      req.suppressAbort = true;
      const st = req.stream;
      req.stream = null;
      if (st && st.state === "open") {
        if (req.isWs && req.wsUpgraded) {
          // §5.15.2 补订：ws 保留半关闭语义——浏览器关闭 → 客户端 tunnel.eof（非 abort）。
          try {
            st.eof();
          } catch {
            /* ignore */
          }
          try {
            tunnel.forget(st.id);
          } catch {
            /* ignore */
          }
        } else {
          // §5.15.2 补订：http 流客户端**不得**发 tunnel.eof；浏览器连接关闭一律 abort(client-abort)。
          try {
            st.abort("client-abort");
          } catch {
            /* ignore */
          }
        }
      }
      finishRequest(req, { socketGone: true });
    }
  }
}

export default startLoopbackProxy;
