#!/usr/bin/env node
// Copyright (c) 2026 dukedsh.
// e2e/tunnel-host-harness.mjs — Web 隧道可复用宿主 harness（契约 §4 / §5.15，v1.4.0）
//
// 把 web-tunnel-test.mjs 里的「临时中继 + 插件 RelayClient/WebTunnel + 假 DSH Web 监听器 +
// 假宿主 ctx」抽出来，供 e2e 的 web-tunnel-test / proxy-test / 手工联调共用：
//
//   - `startTunnelHost()`：一键起整套宿主（默认只绑 127.0.0.1 随机端口，随机 channel/secret）；
//   - `makeHost()` / `startFakeDsh()` / `makeClient()` / `startLegacyRelay()`：给需要精细控制
//     宿主热替换、旧中继、无鉴权 provider 的测试复用（web-tunnel-test 继续用这些）；
//   - 假 DSH Web 监听器**真的调用插件注册到 `ctx.connection.authentication` 的 provider**：
//     provider 返回 undefined → 401；未放行前不会命中任何业务路由；
//   - 宿主侧控制面（仅 127.0.0.1 随机端口）：
//       GET  /requests   已收请求列表（头值脱敏，bearer 只以 authPresent 表示）
//       GET  /stats      安全统计（无 bearer / 头原文 / 请求体）
//       POST /fail-next  {status,count,pathPrefix?} 接下来 N 个匹配请求直接回该状态
//       POST /rotate-auth 触发 WebTunnel.reset('harness-rotate')（轮换 bearer / dispose Peer）
//       POST /route      {method,path,status,headers,body,...} 追加自定义路由
//   - CLI：`node e2e/tunnel-host-harness.mjs --json`
//       stdout **只打印一行 JSON**，随后保持运行直到 stdin EOF 或 SIGTERM；日志全部走 stderr。
//
// 安全：临时 channel 每次随机生成并满足 ^[A-Z2-7]{16,64}$；不读真实配置、不碰运行中的 DSH；
// 控制面不输出 bearer 明文。`stop()` 幂等释放本实例创建的全部句柄。
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRelay } from "../relay/server.js";
import { RelayClient } from "../plugin/lib/relay-client.mjs";
import { WebTunnel, WEB_TUNNEL_LIMITS } from "../plugin/lib/web-tunnel.mjs";
import { RelayLink } from "./link.mjs";
import { TunnelClient } from "./tunnel-client.mjs";
import { EpochStore } from "./protocol.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");

/** `/big` 的确定性载荷（测试断言 SHA-256）。 */
export const PATTERN = randomBytes(65536);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(fn, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timeout waiting for " + label);
    await sleep(20);
  }
}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** 随机 RFC4648 base32 channel（契约 §4：^[A-Z2-7]{16,64}$；数字只取 2–7）。 */
export function randomChannel() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const buf = randomBytes(16);
  let out = "";
  for (const b of buf) out += alphabet[b % alphabet.length];
  return out;
}

/** 仿宿主：按注册顺序问 provider，第一个返回活 Peer 的即放行，否则返回 null（→ 401）。 */
export function admit(registries, headers) {
  for (const registry of registries) {
    for (const provider of [...(registry?.providers ?? [])]) {
      let peer;
      try {
        peer = provider.authenticate({ headers });
      } catch {
        peer = undefined;
      }
      if (peer !== undefined && peer !== null && peer.signal?.aborted !== true) return peer;
    }
  }
  return null;
}

/** 假宿主的 connection 服务 + authentication 注册表（§5.15.1 provider 注册点）。 */
export function newConnection(noAuth = false) {
  const peers = [];
  const registry = {
    providers: new Set(),
    register(provider) {
      this.providers.add(provider);
      return () => {
        this.providers.delete(provider);
        return Promise.resolve();
      };
    },
  };
  const connection = {
    // noAuth：模拟宿主没有 connection.authentication（§5.15.1 no-auth-provider）
    authentication: noAuth ? undefined : registry,
    createPeer(options) {
      const ac = new AbortController();
      const peer = {
        id: `peer-${peers.length + 1}`,
        principal: options.principal,
        interactions: options.interactions ?? "answer",
        signal: ac.signal,
        dispose() {
          ac.abort();
          return Promise.resolve();
        },
      };
      peers.push(peer);
      return peer;
    },
  };
  return { connection, registry, peers };
}

/** 把记录下来的请求条目脱敏：绝不返回 bearer、Cookie、Authorization 或请求体。 */
function redactEntry(e, i) {
  const headers = {};
  let authPresent = false;
  for (const [name, value] of Object.entries(e.headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower === "x-dsh-pocket-auth") {
      authPresent = typeof value === "string" ? value !== "" : Array.isArray(value) && value.length > 0;
      headers[lower] = authPresent ? "[redacted]" : "[absent]";
      continue;
    }
    if (lower === "authorization" || lower === "proxy-authorization" || lower === "cookie" || lower === "cookie2") {
      headers[lower] = "[redacted]";
      continue;
    }
    headers[lower] = value;
  }
  const out = {
    index: i,
    method: e.method,
    target: e.url,
    headers,
    authPresent,
    upgraded: e.upgraded === true,
  };
  if (e.failedNext !== undefined) out.failedNext = e.failedNext;
  if (e.expectedSha256 !== undefined) out.expectedSha256 = e.expectedSha256;
  if (e.upgraded === true) {
    out.echoed = e.echoed ?? 0;
    out.closed = e.closed === true;
  }
  if (e.principal !== undefined) out.principalKind = e.principal?.kind;
  return out;
}

/**
 * 假 DSH Web 监听器（node:http，默认只绑 127.0.0.1:0）。
 *
 * 内置路由：
 *   GET /                 带 <base href="./"> + 相对 ./assets/app.js、./plugins/??combo 的 index
 *   GET /assets/*         JS 静态载荷
 *   GET /plugins/*        combo JS 载荷（无 Content-Length → chunked）
 *   POST /api/<ns>/<method>  DSH connection RPC 信封（server-response / rpcId 对齐）
 *   GET /echo /big /hold、Upgrade /ws（web-tunnel-test 的旧装置，形状保持不变）
 *
 * @param {() => Array<{providers:Set<any>}>} getRegistries
 * @param {{requireAuth?: boolean}} [options]
 */
export async function startFakeDsh(getRegistries, options = {}) {
  const requireAuth = options.requireAuth !== false;
  const received = [];
  const sockets = new Set();
  const heldResponses = new Set();
  /** @type {Array<any>} 自定义路由（后加优先，同一 method+path 覆盖） */
  const customRoutes = [];
  let failNext = { status: 0, count: 0, pathPrefix: "" };
  const comboPayload = Buffer.from(
    "/* harness combo payload */\n" +
      ("window.__HARNESS_COMBO_CHUNK__ = '" + "x".repeat(120) + "';\n").repeat(1600),
    "utf8",
  );

  const setFailNext = ({ status, count = 1, pathPrefix = "" } = {}) => {
    const code = Number(status);
    const n = Number(count);
    if (!Number.isInteger(code) || code < 100 || code > 599) throw new Error("fail-next: bad status");
    if (!Number.isInteger(n) || n < 0) throw new Error("fail-next: bad count");
    if (typeof pathPrefix !== "string") throw new Error("fail-next: bad pathPrefix");
    failNext = { status: code, count: n, pathPrefix };
    return { ...failNext };
  };
  const consumeFailNext = (target) => {
    if (failNext.count <= 0) return null;
    const prefix = failNext.pathPrefix;
    const pathname = String(target).split("?")[0];
    const matches = prefix === "" || String(target).startsWith(prefix) || pathname.startsWith(prefix);
    if (!matches) return null;
    failNext.count -= 1;
    return failNext.status;
  };
  const addRoute = (def) => {
    if (def === null || typeof def !== "object") throw new Error("route: definition must be an object");
    const method = typeof def.method === "string" && def.method !== "" ? def.method.toUpperCase() : "GET";
    if (typeof def.path !== "string" || !def.path.startsWith("/")) throw new Error("route: path must start with /");
    const clean = { ...def, method };
    const idx = customRoutes.findIndex((r) => r.method === method && r.path === clean.path);
    if (idx >= 0) customRoutes.splice(idx, 1);
    customRoutes.push(clean);
    return clean;
  };
  const clearRoutes = () => {
    customRoutes.length = 0;
  };
  const matchCustom = (method, reqUrl, pathname) => {
    for (let i = customRoutes.length - 1; i >= 0; i--) {
      const r = customRoutes[i];
      if (r.method !== "*" && r.method !== method) continue;
      if (r.path.includes("?") ? reqUrl === r.path : pathname === r.path) return r;
    }
    return null;
  };

  const sendRoute = async (req, res, def) => {
    if (Number.isInteger(def.delayMs) && def.delayMs > 0) await sleep(def.delayMs);
    if (typeof def.rawResponse === "string") {
      // 测试用：绕过 Node 的响应分帧，直接往监听器 socket 写原始 HTTP 字节
      // （用于验证「无 Content-Length / 无 Transfer-Encoding 且非 HEAD」的兜底例外）。
      try {
        req.socket.write(Buffer.from(def.rawResponse, "latin1"));
        req.socket.end();
      } catch {
        /* socket 可能已断开 */
      }
      return;
    }
    const status = Number.isInteger(def.status) ? def.status : 200;
    const headers = { ...(def.headers ?? {}) };
    let body;
    if (typeof def.bodyBase64 === "string") body = Buffer.from(def.bodyBase64, "base64");
    else if (Buffer.isBuffer(def.body)) body = def.body;
    else body = Buffer.from(def.body === undefined || def.body === null ? "" : String(def.body), "utf8");
    const isHead = req.method === "HEAD";
    res.writeHead(status, headers);
    if (def.chunked === true) {
      const size = Number.isInteger(def.chunkSize) && def.chunkSize > 0 ? def.chunkSize : 16384;
      for (let off = 0; off < body.length; off += size) {
        res.write(body.subarray(off, Math.min(off + size, body.length)));
        await new Promise((r) => setImmediate(r));
      }
      res.end();
      return;
    }
    res.end(isHead ? undefined : body);
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const entry = { upgraded: false, method: req.method, url: req.url, headers: req.headers, body };
      received.push(entry);
      const failedStatus = consumeFailNext(req.url);
      if (failedStatus !== null) {
        entry.failedNext = failedStatus;
        res.writeHead(failedStatus, { "Content-Type": "text/plain", Connection: "close" });
        res.end("fail-next");
        return;
      }
      if (requireAuth) {
        const peer = admit(getRegistries(), req.headers);
        if (peer === null) {
          entry.unauthorized = true;
          res.writeHead(401, { "Content-Type": "text/plain", Connection: "close" });
          res.end("unauthorized");
          return;
        }
        entry.principal = peer.principal;
        entry.interactions = peer.interactions;
      }
      const url = new URL(req.url, "http://listener.invalid");
      const pathname = url.pathname;
      const method = req.method;

      const custom = matchCustom(method, req.url, pathname);
      if (custom !== null) {
        void sendRoute(req, res, custom).catch(() => {
          try {
            res.destroy();
          } catch {
            /* ignore */
          }
        });
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/") {
        const html =
          '<!doctype html><html><head><meta charset="utf-8"><base href="./">' +
          '<script src="./assets/app.js"></script><script src="./plugins/??combo"></script>' +
          '</head><body><div id="root"></div></body></html>';
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(method === "HEAD" ? undefined : html);
        return;
      }
      if ((method === "GET" || method === "HEAD") && pathname.startsWith("/assets/")) {
        const text = `/* harness asset ${pathname} */\nwindow.__HARNESS_ASSET__ = ${JSON.stringify(pathname)};\n`;
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Length": String(Buffer.byteLength(text, "utf8")),
        });
        res.end(method === "HEAD" ? undefined : text);
        return;
      }
      if ((method === "GET" || method === "HEAD") && pathname.startsWith("/plugins/")) {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        if (method === "HEAD") {
          res.end();
          return;
        }
        for (let off = 0; off < comboPayload.length; off += 16384) {
          res.write(comboPayload.subarray(off, Math.min(off + 16384, comboPayload.length)));
        }
        res.end();
        return;
      }
      const api = /^\/api\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === "POST" && api !== null) {
        let json = null;
        try {
          json = JSON.parse(body.toString("utf8"));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ type: "server-response", rpcId: null, result: { ok: false, error: { code: "bad-request", message: "invalid json" } } }));
          return;
        }
        const ns = api[1];
        const rpcMethod = api[2];
        const envelope = {
          type: "server-response",
          rpcId: json?.rpcId ?? null,
          result: {
            ok: true,
            value: {
              ns,
              method: rpcMethod,
              args: json?.payload?.args ?? {},
              requestType: json?.type ?? null,
            },
          },
        };
        const out = Buffer.from(JSON.stringify(envelope), "utf8");
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(out.length),
          "Cache-Control": "no-store",
        });
        res.end(out);
        return;
      }
      if (pathname === "/echo") {
        const out = JSON.stringify({
          method: req.method,
          url: req.url,
          headers: req.headers,
          bodyBytes: body.length,
          bodySha256: sha256(body),
          principal: entry.principal,
          interactions: entry.interactions,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(out);
        return;
      }
      if (pathname === "/big") {
        const n = Number(url.searchParams.get("bytes") ?? 1048576);
        const buf = Buffer.alloc(n);
        for (let off = 0; off < n; off += PATTERN.length) {
          PATTERN.copy(buf, off, 0, Math.min(PATTERN.length, n - off));
        }
        entry.expectedSha256 = sha256(buf);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(n) });
        if (method === "HEAD") {
          res.end();
          return;
        }
        for (let off = 0; off < n; off += 65536) res.write(buf.subarray(off, Math.min(off + 65536, n)));
        res.end();
        return;
      }
      if (pathname === "/hold") {
        // 故意不响应：给 seq 缺口 / 未知流 / 并发上限等用例一条「活着但没结果」的流
        entry.closed = false;
        heldResponses.add(res);
        const markClosed = () => {
          entry.closed = true;
          heldResponses.delete(res);
        };
        res.on("close", markClosed);
        req.socket?.on("close", markClosed);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });

  server.on("upgrade", (req, socket) => {
    const entry = { upgraded: true, method: req.method, url: req.url, headers: req.headers, body: Buffer.alloc(0), echoed: 0, closed: false };
    received.push(entry);
    sockets.add(socket);
    const markClosed = () => {
      entry.closed = true;
      sockets.delete(socket);
    };
    // http.Server 默认 allowHalfOpen=true：升级后的 socket 收到对端 FIN 只发 'end'、
    // **不会**自动 'close'（半开挂着）。所以「对端拆连接」要看 'end'，并顺手收掉这条半开 socket。
    socket.on("end", () => {
      markClosed();
      socket.destroy();
    });
    socket.on("close", markClosed);
    socket.on("error", markClosed);
    const url = new URL(req.url, "http://listener.invalid");
    if (req.method !== "GET" || url.pathname !== "/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const failedStatus = consumeFailNext(req.url);
    if (failedStatus !== null) {
      entry.failedNext = failedStatus;
      socket.end(`HTTP/1.1 ${failedStatus} Failed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    if (requireAuth) {
      const peer = admit(getRegistries(), req.headers);
      if (peer === null) {
        entry.unauthorized = true;
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      entry.principal = peer.principal;
      entry.interactions = peer.interactions;
    }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => {
      entry.echoed += d.length;
      socket.write(d);
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    received,
    requireAuth,
    addRoute,
    clearRoutes,
    setFailNext,
    failNextState: () => ({ ...failNext }),
    redactedRequests: () => received.map((e, i) => redactEntry(e, i)),
    close: () =>
      new Promise((r) => {
        for (const res of heldResponses) {
          try {
            res.destroy();
          } catch {
            /* ignore */
          }
        }
        heldResponses.clear();
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {
            /* ignore */
          }
        }
        sockets.clear();
        server.close(() => r());
      }),
  };
}

/**
 * 宿主侧接线（假 ctx + 插件 RelayClient + WebTunnel）。web-tunnel-test 的热替换/旧中继用例继续用它。
 */
export function makeHost({ relayUrl, channel, secret, relayToken, webServer, noAuth = false, limits, log = () => {} }) {
  const state = { webServer, injectors: [], ...newConnection(noAuth) };
  const lookup = (name) => name.split(".").reduce((o, k) => (o == null ? undefined : o[k]), state) ?? null;
  /** 宿主 scope 登记的 effect 清理回调（WebTunnel #mountHost 用 hostCtx.effect 登记）。 */
  const hostEffects = [];
  const hostCtx = {
    get: lookup,
    effect(fn) {
      const off = fn();
      if (typeof off === "function") hostEffects.push(off);
      return off;
    },
  };
  const ctx = {
    get: lookup,
    inject(_deps, cb) {
      state.injectors.push(cb);
      cb(hostCtx);
      return () => {};
    },
  };
  const other = []; // 不属于隧道的消息（测试不应出现）
  const hostSends = [];
  const sessionChanges = [];
  let tunnel = null;
  const relay = new RelayClient({
    relayUrl,
    channel,
    secret,
    relayToken: relayToken ?? "",
    role: "host",
    log: () => {},
    onMessage: (m) => {
      if (tunnel?.handle(m) === true) return;
      other.push(m);
    },
    onStatus: (s) => {
      if (s !== "ready") tunnel?.reset("link-" + s);
    },
    onPeer: (joined) => {
      if (!joined) tunnel?.reset("peer-left");
    },
  });
  const origSend = relay.send.bind(relay);
  relay.send = (m, urgent, volatile) => {
    hostSends.push({ type: m.type, urgent: urgent === true, volatile: volatile === true });
    return origSend(m, urgent, volatile);
  };
  tunnel = new WebTunnel({
    ctx,
    getRelay: () => relay,
    log,
    limits,
    onSessionChange: (active) => sessionChanges.push(active),
  });
  tunnel.attach();
  relay.start();
  return {
    relay,
    tunnel,
    hostSends,
    sessionChanges,
    other,
    get registry() {
      return state.registry;
    },
    get peers() {
      return state.peers;
    },
    get hostEffects() {
      return hostEffects;
    },
    /**
     * 模拟宿主 connection 服务热替换：新的 connection/authRegistry，重新跑 inject 回调。
     * @param {{cleanupFirst?: boolean, between?: () => any}} [opts]
     *   `cleanupFirst=true`（默认）= 先跑旧 scope 的 cleanup 再跑新 inject；
     *   `cleanupFirst=false` = 先跑新 inject 再跑旧 cleanup（迟到的旧 cleanup）；
     *   `between` = 新 inject 之后、旧 cleanup 之前跑的钩子（用来立刻开一个会话）。
     */
    async swapConnection({ cleanupFirst = true, between = null } = {}) {
      const old = { connection: state.connection, registry: state.registry, peers: state.peers };
      const next = newConnection(noAuth);
      state.connection = next.connection;
      state.registry = next.registry;
      state.peers = next.peers;
      const staleEffects = hostEffects.splice(0);
      const runOldCleanup = () => {
        for (const off of staleEffects) {
          try {
            off();
          } catch {
            /* ignore */
          }
        }
      };
      const runNewInject = () => {
        for (const cb of state.injectors) cb(hostCtx);
      };
      if (cleanupFirst) {
        runOldCleanup();
        runNewInject();
      } else {
        runNewInject();
        if (typeof between === "function") await between();
        runOldCleanup();
      }
      return old;
    },
  };
}

/** 参考手机端（TunnelClient + RelayLink），web-tunnel-test 继续用来对比/兼容测试。 */
export function makeClient({ relayUrl, channel, secret, relayToken }) {
  let tunnel = null;
  let ready = false;
  const link = new RelayLink({
    relayUrl,
    channel,
    secret,
    token: relayToken ?? "",
    role: "client",
    epochStore: new EpochStore(null),
    onMessage: (m) => tunnel?.handle(m),
    onStatus: (s) => {
      if (s === "ready") ready = true;
    },
    onPeer: () => {},
  });
  const clientSends = [];
  const origSend = link.send.bind(link);
  link.send = (m, urgent, volatile) => {
    clientSends.push({ type: m.type, volatile: volatile === true });
    return origSend(m, urgent, volatile);
  };
  tunnel = new TunnelClient(link);
  return { link, tunnel, clientSends, isReady: () => ready };
}

/** 旧中继替身（welcome 不带 caps、不透传证明 → 两端兼容模式；只存在于 harness 内）。 */
export async function startLegacyRelay() {
  const require = createRequire(join(REPO, "relay", "package.json"));
  const { WebSocketServer } = require("ws");
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const conns = new Map();
  const other = (role) => (role === "host" ? "client" : "host");
  wss.on("connection", (ws) => {
    let role = null;
    ws.on("message", (raw) => {
      let f;
      try {
        f = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (f === null || typeof f !== "object") return;
      if (f.t === "hello") {
        role = f.role === "client" ? "client" : "host";
        conns.set(role, ws);
        const peer = conns.get(other(role));
        // 旧中继：没有 caps，也不透传对端证明
        ws.send(JSON.stringify({ t: "welcome", role, peers: { host: conns.has("host"), client: conns.has("client") } }));
        if (peer && peer.readyState === 1) peer.send(JSON.stringify({ t: "peer-joined", role }));
        return;
      }
      if (f.t === "ping") {
        ws.send(JSON.stringify({ t: "pong" }));
        return;
      }
      if (f.t === "pong") return;
      if (f.t === "frame") {
        const peer = conns.get(other(role));
        if (peer && peer.readyState === 1) peer.send(JSON.stringify({ ...f, from: role }));
      }
    });
    ws.on("close", () => {
      if (role === null || conns.get(role) !== ws) return;
      conns.delete(role);
      const peer = conns.get(other(role));
      if (peer && peer.readyState === 1) peer.send(JSON.stringify({ t: "peer-left", role }));
    });
  });
  await new Promise((r) => wss.once("listening", r));
  return {
    url: `ws://127.0.0.1:${wss.address().port}`,
    close: () => new Promise((r) => wss.close(() => r())),
  };
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim() === "") return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        reject(new Error("invalid json"));
      }
    });
    req.on("error", reject);
  });
}

async function startControlServer(host, web) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const send = (status, obj) => {
      const body = Buffer.from(JSON.stringify(obj), "utf8");
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(body.length), "Cache-Control": "no-store" });
      res.end(body);
    };
    void (async () => {
      try {
        const url = new URL(req.url, "http://control.invalid");
        if (req.method === "GET" && url.pathname === "/requests") {
          send(200, web.redactedRequests());
          return;
        }
        if (req.method === "GET" && url.pathname === "/stats") {
          send(200, {
            requests: web.received.length,
            requireAuth: web.requireAuth,
            origin: web.origin,
            relayReady: host.relay.ready === true,
            relayCaps: Array.isArray(host.relay.relayCaps) ? host.relay.relayCaps : [],
            tunnel: host.tunnel.status(),
            peers: host.peers.length,
            livePeers: host.peers.filter((p) => p.signal?.aborted !== true).length,
            failNext: web.failNextState(),
          });
          return;
        }
        if (req.method === "POST" && url.pathname === "/fail-next") {
          const body = await readJsonBody(req);
          const state = web.setFailNext({ status: body.status, count: body.count ?? 1, pathPrefix: body.pathPrefix ?? "" });
          send(200, { ok: true, ...state });
          return;
        }
        if (req.method === "POST" && url.pathname === "/rotate-auth") {
          host.tunnel.reset("harness-rotate");
          send(200, { ok: true, tunnel: host.tunnel.status() });
          return;
        }
        if (req.method === "POST" && url.pathname === "/route") {
          const body = await readJsonBody(req);
          const added = web.addRoute(body);
          send(200, { ok: true, route: added });
          return;
        }
        send(404, { ok: false, error: "not-found" });
      } catch (e) {
        try {
          send(400, { ok: false, error: String(e && e.message ? e.message : e) });
        } catch {
          /* ignore */
        }
      }
    })();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((r) => {
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {
            /* ignore */
          }
        }
        sockets.clear();
        server.close(() => r());
      }),
  };
}

/**
 * 只起一个临时中继（127.0.0.1:0，随机端口；幂等 stop）；供 web-tunnel-test 的多宿主装置复用。
 * @param {{token?: string|null, logLevel?: string, log?: Function}} [options]
 */
export async function startTempRelay(options = {}) {
  const log = typeof options.log === "function" ? options.log : () => {};
  const relay = createRelay({
    port: 0,
    token: options.token ?? null,
    logLevel: options.logLevel ?? "silent",
    listenHosts: ["127.0.0.1"],
  });
  // createRelay.start() 无条件 console.log 启动行；CLI 的 stdout 必须只有一行 JSON，故暂存这条输出。
  const origConsoleLog = console.log;
  console.log = (...args) => {
    log("info", args.map(String).join(" "));
  };
  let port;
  try {
    port = await relay.start();
  } finally {
    console.log = origConsoleLog;
  }
  return {
    relay,
    port,
    url: `ws://127.0.0.1:${port}`,
    stop: () => relay.stop(),
  };
}

/**
 * 一键起「临时中继 + 插件宿主 + 假 DSH Web + 控制面」。
 *
 * @param {{
 *   channel?: string, secret?: string, relayToken?: string,
 *   requireAuth?: boolean, noAuth?: boolean, limits?: Partial<typeof WEB_TUNNEL_LIMITS>,
 *   log?: (level:string, message:string, extra?:object) => void,
 * }} [options]
 */
export async function startTunnelHost(options = {}) {
  const channel = options.channel ?? randomChannel();
  if (!/^[A-Z2-7]{16,64}$/.test(channel)) throw new Error("startTunnelHost: invalid channel");
  const secret = options.secret ?? randomBytes(24).toString("base64url");
  const relayToken = options.relayToken ?? "";
  const requireAuth = options.requireAuth !== false;
  const log = typeof options.log === "function" ? options.log : () => {};

  const tempRelay = await startTempRelay({ token: relayToken === "" ? null : relayToken, log });
  const relay = tempRelay.relay;
  const relayUrl = tempRelay.url;

  const webServerRef = { host: "127.0.0.1", port: 1, protocol: "http:", getOrigin: () => "" };
  const host = makeHost({
    relayUrl,
    channel,
    secret,
    relayToken,
    webServer: webServerRef,
    noAuth: options.noAuth === true,
    limits: options.limits,
    log,
  });
  let web = null;
  let control = null;
  let stopped = false;
  let stopPromise = null;
  const stop = () => {
    if (stopPromise !== null) return stopPromise;
    stopped = true;
    stopPromise = (async () => {
      try {
        await control?.close();
      } catch {
        /* ignore */
      }
      try {
        host.tunnel.detach("harness-stop");
      } catch {
        /* ignore */
      }
      try {
        await web?.close();
      } catch {
        /* ignore */
      }
      try {
        host.relay.close();
      } catch {
        /* ignore */
      }
      try {
        await relay.stop();
      } catch {
        /* ignore */
      }
    })();
    return stopPromise;
  };

  try {
    web = await startFakeDsh(() => [host.registry], { requireAuth });
    webServerRef.port = web.port;
    webServerRef.getOrigin = () => web.origin;
    await waitFor(() => host.relay.ready === true, 10_000, "harness host relay ready");
    control = await startControlServer(host, web);
  } catch (e) {
    await stop();
    throw e;
  }

  return {
    relayUrl,
    channel,
    secret,
    relayToken,
    origin: web.origin,
    controlUrl: control.url,
    requireAuth,
    web,
    tunnel: host.tunnel,
    host,
    relay,
    control,
    stop,
    get stopped() {
      return stopped;
    },
  };
}

async function runCli() {
  if (!process.argv.includes("--json")) {
    console.error("usage: node e2e/tunnel-host-harness.mjs --json");
    process.exit(2);
    return;
  }
  let host;
  try {
    host = await startTunnelHost({
      log: (level, message, extra) => {
        try {
          console.error(JSON.stringify({ level, message, ...(extra ?? {}) }));
        } catch {
          console.error(level + " " + message);
        }
      },
    });
  } catch (e) {
    console.error("tunnel-host-harness failed: " + (e && e.stack ? e.stack : String(e)));
    process.exit(1);
    return;
  }
  const line = JSON.stringify({
    relayUrl: host.relayUrl,
    channel: host.channel,
    secret: host.secret,
    relayToken: host.relayToken,
    origin: host.origin,
    controlUrl: host.controlUrl,
    requireAuth: host.requireAuth,
  });
  process.stdout.write(line + "\n");

  let shuttingDown = false;
  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await host.stop();
    } catch (e) {
      console.error("tunnel-host-harness stop failed: " + String(e && e.message ? e.message : e));
    }
    process.exit(code);
  };
  process.stdin.resume();
  process.stdin.on("end", () => void shutdown(0));
  process.stdin.on("close", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli().catch((e) => {
    console.error("tunnel-host-harness fatal: " + (e && e.stack ? e.stack : String(e)));
    process.exit(1);
  });
}
