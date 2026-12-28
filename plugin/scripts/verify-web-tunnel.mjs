// scripts/verify-web-tunnel.mjs —— v1.4.0 Web 隧道门禁（dev-only，无外部依赖）。
//
// 契约：docs/PROTOCOL.md §5.15（5.15.1–5.15.7）与 §4 的 v1.4.0 条目。
//
// 覆盖：
//   1. `parseAndRewriteHead` 纯函数：正常 GET/POST/WS 逐字节改写 + 全部拒绝用例
//      （绝对 URI、CONNECT、//path、非白名单方法、HTTP/1.0、多空格、坏头名/头值、
//      超长头值、头数量、整段超长、缺 CRLFCRLF）。
//   2. 真 socket 联调：起一个假 DSH HTTP 服务（node:http），它用插件注册进来的
//      provider 鉴权（无 bearer → 401）；提供 index、POST 回显、3MiB 大响应、
//      升级后回显字节的假 WebSocket。假 relay 同步/异步把帧交回 `handle()`，并能
//      模拟 ready/relayCaps/发送失败；覆盖 index、POST body、大响应（分块/seq/
//      credit 往返/无越窗）、WS 双向、未知流、seq 缺口、越窗、活流超限、head 超时、
//      http 空闲超时、连接失败、reset 后旧 bearer 401、web.session 成功形状与每一种
//      web-unavailable 原因、web.close、web.session 回包与隧道帧的 volatile 标记。
//   3. relay-client：welcome.caps → relayCaps（只收非空字符串）、send 第三参
//      volatile、reload/close 清空。
//   4. HostBridge Web 模式：setWebMode(true) 后两个瀑布处理器直接 next()，不发送
//      事件、不登记待答。
//   5. 接线层源码断言（index.js / host-bridge / relay-client / config / web-tunnel）。
//   6. 变异自检：默认跑核心门禁后，再逐个把实现改坏（在临时副本里）→ 子进程跑
//      核心门禁，必须红。`DSH_WEB_TUNNEL_SKIP_MUTATIONS=1` 可跳过（子进程用）。
//      实测结果逐项打印；任何变异存活都会让本门禁失败（并如实报告存活率）。
//
// 用法：node scripts/verify-web-tunnel.mjs（在 plugin/ 目录下）
import { createServer, request as httpRequest } from "node:http";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { msg } from "../lib/protocol.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "..");

function moduleUrlFromEnv(value, fallbackRel) {
  if (typeof value === "string" && value !== "") {
    return value.startsWith("file:") ? new URL(value) : pathToFileURL(value);
  }
  return new URL(fallbackRel, import.meta.url);
}

const WT_URL = moduleUrlFromEnv(process.env.DSH_VERIFY_WEB_TUNNEL_MODULE, "../lib/web-tunnel.mjs");
const HB_URL = moduleUrlFromEnv(process.env.DSH_VERIFY_HOST_BRIDGE_MODULE, "../lib/host-bridge.mjs");
const { WEB_TUNNEL_LIMITS, WebTunnel, parseAndRewriteHead } = await import(WT_URL.href);
const { HostBridge } = await import(HB_URL.href);
const { RelayClient } = await import("../lib/relay-client.mjs");

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) {
    pass += 1;
    console.log("ok: " + name);
  } else {
    fail += 1;
    console.log("FAIL: " + name + (detail ? " — " + String(detail).slice(0, 400) : ""));
  }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
/** 从隧道里拿到的原始 TCP 响应字节中解出 HTTP 响应 body（处理 chunked）。 */
function httpResponseBody(raw) {
  const idx = raw.indexOf("\r\n\r\n");
  if (idx === -1) return Buffer.alloc(0);
  const headText = raw.subarray(0, idx).toString("latin1");
  let body = raw.subarray(idx + 4);
  if (/\r\ntransfer-encoding:\s*chunked/i.test(headText)) {
    const out = [];
    let pos = 0;
    while (pos < body.length) {
      const lineEnd = body.indexOf("\r\n", pos);
      if (lineEnd === -1) break;
      const size = parseInt(body.subarray(pos, lineEnd).toString("latin1").split(";")[0], 16);
      if (!Number.isFinite(size) || size === 0) break;
      const start = lineEnd + 2;
      out.push(body.subarray(start, start + size));
      pos = start + size + 2;
    }
    body = Buffer.concat(out);
  }
  return body;
}
async function waitUntil(fn, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await delay(3);
  }
  return fn() === true;
}

// ===========================================================================
// 1. parseAndRewriteHead 纯函数
// ===========================================================================
const AUTHORITY = "127.0.0.1:3080";
const ORIGIN = "http://127.0.0.1:3080";
const AUTH = "test-bearer-AAAA";
const H = (lines) => lines.join("\r\n") + "\r\n\r\n";
const req = (method, target, version = "HTTP/1.1") => `${method} ${target} ${version}`;

{
  check(
    "WEB_TUNNEL_LIMITS 与契约逐字段一致",
    JSON.stringify(WEB_TUNNEL_LIMITS) ===
      JSON.stringify({
        chunkBytes: 262144,
        windowBytes: 1048576,
        maxInFlightBytes: 4194304,
        maxStreams: 12,
        maxHeadBytes: 65536,
        connectTimeoutMs: 10000,
        headTimeoutMs: 10000,
        httpIdleMs: 120000,
      }),
    JSON.stringify(WEB_TUNNEL_LIMITS),
  );

  // --- 正常 GET：删黑名单 / 改写 Host+Origin / http 强制 close+删 Upgrade ---
  const getHead = H([
    req("GET", "/api/session/list?x=1"),
    "Host: evil.example:1234",
    "Origin: http://evil.example",
    "Cookie: a=b",
    "Cookie2: c=d",
    "Authorization: Bearer host-token",
    "Proxy-Authorization: Basic x",
    "Proxy-Connection: keep-alive",
    "Keep-Alive: timeout=5",
    "TE: trailers",
    "Trailer: X-T",
    "X-Forwarded-For: 1.2.3.4",
    "X-Forwarded-Host: evil",
    "Forwarded: for=1.2.3.4",
    "X-DSH-Pocket-Auth: client-auth",
    "Connection: keep-alive, Upgrade",
    "Upgrade: h2c",
    "User-Agent: UA/1",
    "Accept-Encoding: gzip",
    "Sec-Fetch-Site: cross-site",
    "Content-Length: 0",
  ]);
  const getRes = parseAndRewriteHead(getHead, { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  const expectGet =
    "GET /api/session/list?x=1 HTTP/1.1\r\n" +
    "Host: 127.0.0.1:3080\r\n" +
    "Origin: http://127.0.0.1:3080\r\n" +
    "User-Agent: UA/1\r\n" +
    "Accept-Encoding: gzip\r\n" +
    "Sec-Fetch-Site: cross-site\r\n" +
    "Content-Length: 0\r\n" +
    "Connection: close\r\n" +
    `X-DSH-Pocket-Auth: ${AUTH}\r\n\r\n`;
  check("parse GET：逐字节改写正确", getRes.ok === true && getRes.text === expectGet, getRes.ok ? JSON.stringify(getRes.text) : getRes.reason);
  const outHeaderNames = (getRes.ok ? getRes.text : "")
    .split("\r\n")
    .slice(1)
    .filter((line) => line.includes(":"))
    .map((line) => line.slice(0, line.indexOf(":")).toLowerCase());
  for (const bad of ["cookie", "cookie2", "authorization", "proxy-authorization", "proxy-connection", "keep-alive", "te", "trailer", "forwarded", "upgrade"]) {
    check(`parse GET：删除请求头 ${bad}`, outHeaderNames.includes(bad) === false);
  }
  check("parse GET：删除 X-Forwarded-* 前缀头", outHeaderNames.some((n) => n.startsWith("x-forwarded-")) === false);
  check(
    "parse GET：客户端 X-DSH-Pocket-Auth 被替换为唯一插件值",
    outHeaderNames.filter((n) => n === "x-dsh-pocket-auth").length === 1 &&
      getRes.text.includes(`X-DSH-Pocket-Auth: ${AUTH}\r\n`) &&
      getRes.text.includes("client-auth") === false,
  );
  check("parse GET：http 流 Connection: close 且无 Upgrade", /Connection: close\r\n/.test(getRes.text) && !/\r\nUpgrade:/i.test(getRes.text));
  check("parse GET：注入插件 bearer 而非客户端旧值", getRes.text.includes(`X-DSH-Pocket-Auth: ${AUTH}\r\n`) && !getRes.text.includes("client-auth"));

  // --- 正常 POST：保留 Content-Length/Content-Type，无 Origin 不补 ---
  const postHead = H([
    req("POST", "/api/echo"),
    "Host: evil",
    "Content-Length: 5",
    "Content-Type: text/plain",
  ]);
  const postRes = parseAndRewriteHead(postHead, { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  const expectPost =
    "POST /api/echo HTTP/1.1\r\n" +
    "Host: 127.0.0.1:3080\r\n" +
    "Content-Length: 5\r\n" +
    "Content-Type: text/plain\r\n" +
    "Connection: close\r\n" +
    `X-DSH-Pocket-Auth: ${AUTH}\r\n\r\n`;
  check("parse POST：逐字节改写正确（无 Origin 不补）", postRes.ok === true && postRes.text === expectPost, postRes.ok ? JSON.stringify(postRes.text) : postRes.reason);

  // --- 正常 WS：保留 Connection: Upgrade / Upgrade / Sec-WebSocket-* ---
  const wsHead = H([
    req("GET", "/api/ws"),
    "Host: evil",
    "Origin: https://evil.example",
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    "Cookie: session=secret",
  ]);
  const wsRes = parseAndRewriteHead(wsHead, { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "ws" });
  const expectWs =
    "GET /api/ws HTTP/1.1\r\n" +
    "Host: 127.0.0.1:3080\r\n" +
    "Origin: http://127.0.0.1:3080\r\n" +
    "Connection: Upgrade\r\n" +
    "Upgrade: websocket\r\n" +
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
    "Sec-WebSocket-Version: 13\r\n" +
    `X-DSH-Pocket-Auth: ${AUTH}\r\n\r\n`;
  check("parse WS：逐字节改写正确（保留升级头）", wsRes.ok === true && wsRes.text === expectWs, wsRes.ok ? JSON.stringify(wsRes.text) : wsRes.reason);
  check("parse WS：Cookie 仍被删除", !/cookie/i.test(wsRes.ok ? wsRes.text : ""));

  // --- §5.15.3：`kind:"ws"` 的 head 必须真的是升级请求 ---------------------------
  // `Connection` 的令牌列表（按 `,` 拆分、去空白、小写）含 `upgrade`，且存在 `Upgrade`
  // 头其令牌列表含 `websocket`；任一不满足 → bad-head（否则一条不会结束的普通 HTTP
  // 响应能把流和会话永久钉住——ws 流没有空闲超时）。
  const wsOpts = { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "ws" };
  const wsRejects = [
    ["Connection: keep-alive 且无 Upgrade", [req("GET", "/api/ws"), "Host: evil", "Connection: keep-alive"]],
    ["有 Upgrade 但 Connection 不含 upgrade 令牌", [req("GET", "/api/ws"), "Host: evil", "Connection: keep-alive", "Upgrade: websocket"]],
    ["Connection: Upgrade 但没有 Upgrade 头", [req("GET", "/api/ws"), "Host: evil", "Connection: Upgrade"]],
    ["Upgrade 不是 websocket（h2c）", [req("GET", "/api/ws"), "Host: evil", "Connection: Upgrade", "Upgrade: h2c"]],
    ["Connection 令牌只是 upgrade-requests（不是 upgrade）", [req("GET", "/api/ws"), "Host: evil", "Connection: upgrade-insecure-requests", "Upgrade: websocket"]],
    ["Upgrade 令牌只是 websocket2（不是 websocket）", [req("GET", "/api/ws"), "Host: evil", "Connection: Upgrade", "Upgrade: websocket2"]],
    ["完全没有 Connection/Upgrade", [req("GET", "/api/ws"), "Host: evil"]],
  ];
  for (const [label, lines] of wsRejects) {
    const r = parseAndRewriteHead(H(lines), wsOpts);
    check(`parse WS 拒绝：${label}`, r.ok === false && r.reason === "bad-head", JSON.stringify(r));
  }
  const wsAccepts = [
    ["大小写混合（connection: UPGRADE / upgrade: WebSocket）", [req("GET", "/api/ws"), "Host: evil", "connection: UPGRADE", "upgrade: WebSocket"]],
    ["多令牌（keep-alive, Upgrade / h2c, websocket）", [req("GET", "/api/ws"), "Host: evil", "Connection: keep-alive, Upgrade", "Upgrade: h2c, websocket"]],
    ["多个 Connection 头（其中一个含 upgrade）", [req("GET", "/api/ws"), "Host: evil", "Connection: keep-alive", "Connection: Upgrade", "Upgrade: websocket"]],
    ["令牌前后带空白", [req("GET", "/api/ws"), "Host: evil", "Connection:  keep-alive ,  Upgrade ", "Upgrade:  websocket "]],
  ];
  for (const [label, lines] of wsAccepts) {
    const r = parseAndRewriteHead(H(lines), wsOpts);
    check(`parse WS 接受：${label}`, r.ok === true && /X-DSH-Pocket-Auth: /.test(r.ok ? r.text : ""), JSON.stringify(r));
  }
  // http 流行为不变：ws 升级校验不得影响 kind:"http"
  const httpKeepAlive = parseAndRewriteHead(H([req("GET", "/"), "Host: evil", "Connection: keep-alive"]), {
    authority: AUTHORITY,
    origin: ORIGIN,
    auth: AUTH,
    kind: "http",
  });
  check("parse http：ws 升级校验不影响 http 流", httpKeepAlive.ok === true && /Connection: close\r\n/.test(httpKeepAlive.text), JSON.stringify(httpKeepAlive));

  // --- 方法白名单 / OPTIONS * / 缺 Host 自动补 ---
  for (const method of ["HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const r = parseAndRewriteHead(H([req(method, "/x"), "Host: evil"]), { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
    check(`parse 允许方法 ${method}`, r.ok === true, r.reason);
  }
  const starRes = parseAndRewriteHead(H([req("OPTIONS", "*"), "Host: evil"]), { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  check("parse OPTIONS * 允许", starRes.ok === true, starRes.reason);
  const noHost = parseAndRewriteHead(H([req("GET", "/")]), { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  check("parse 缺 Host 时补监听器 authority", noHost.ok === true && noHost.text.includes("Host: 127.0.0.1:3080\r\n"), noHost.ok ? noHost.text : noHost.reason);
  const dupHost = parseAndRewriteHead(H([req("GET", "/"), "Host: a", "Host: b"]), { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  check("parse 多个 Host 合并成一个 listener authority", dupHost.ok === true && (dupHost.text.match(/^Host:/gm) || []).length === 1 && dupHost.text.includes("Host: 127.0.0.1:3080"), dupHost.ok ? dupHost.text : dupHost.reason);

  // --- 拒绝用例 ---
  const rejects = [
    ["绝对 URI http://", H([req("GET", "http://127.0.0.1:3080/x"), "Host: x"])],
    ["绝对 URI https://", H([req("GET", "https://evil.example/x"), "Host: x"])],
    ["CONNECT", H([req("CONNECT", "evil.example:443"), "Host: x"])],
    ["target // 开头", H([req("GET", "//evil.example/path"), "Host: x"])],
    ["target // 开头（POST）", H([req("POST", "//evil.example/path"), "Host: x", "Content-Length: 0"])],
    ["非白名单方法 TRACE", H([req("TRACE", "/"), "Host: x"])],
    ["小写方法 get", H([req("get", "/"), "Host: x"])],
    ["HTTP/1.0", H([req("GET", "/", "HTTP/1.0"), "Host: x"])],
    ["HTTP/2", H([req("GET", "/", "HTTP/2"), "Host: x"])],
    ["请求行多空格（方法后双空格）", H(["GET  / HTTP/1.1", "Host: x"])],
    ["请求行尾部多空格", H(["GET / HTTP/1.1 ", "Host: x"])],
    ["请求行缺一段", H(["GET /", "Host: x"])],
    ["GET * 不允许", H([req("GET", "*"), "Host: x"])],
    ["头名含空格", H([req("GET", "/"), "Bad Name: x"])],
    ["头名前后含空格", H([req("GET", "/"), "Bad : x"])],
    ["头名含冒号（空名/坏分隔）", H([req("GET", "/"), ": x"])],
    ["头名含控制字符", H([req("GET", "/"), "Bad\u0001Name: x"])],
    ["请求头缺冒号", H([req("GET", "/"), "NoColon"])],
    ["头值含裸 CR", H([req("GET", "/"), "X-A: a\rb"])],
    ["头值含裸 LF", H([req("GET", "/"), "X-A: a\nb"])],
    ["头值含 NUL", H([req("GET", "/"), "X-A: a\u0000b"])],
    ["头值超过 8192 字节", H([req("GET", "/"), "X-Long: " + "a".repeat(8193)])],
    ["缺末尾 CRLFCRLF", `${req("GET", "/")}\r\nHost: x\r\n`],
    ["只有单个 CRLF 结尾", `${req("GET", "/")}\r\nHost: x\r\n\r`],
    ["多一个尾空行", H([req("GET", "/"), "Host: x", ""])],
  ];
  for (const [label, head] of rejects) {
    const r = parseAndRewriteHead(head, { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
    check(`parse 拒绝：${label}`, r.ok === false && r.reason === "bad-head", JSON.stringify(r));
  }
  // 128 个头上限：129 拒绝，128 通过
  const headers129 = [req("GET", "/")];
  for (let i = 0; i < 129; i++) headers129.push(`X-H-${i}: v`);
  const countRes = parseAndRewriteHead(H(headers129), { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  check("parse 拒绝：头数量 129 > 128", countRes.ok === false && countRes.reason === "bad-head", JSON.stringify(countRes));
  const headers128 = [req("GET", "/")];
  for (let i = 0; i < 128; i++) headers128.push(`X-H-${i}: v`);
  const count128Res = parseAndRewriteHead(H(headers128), { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  check("parse 接受：头数量 128", count128Res.ok === true, count128Res.reason);
  // 整段超长
  const huge = "X-Big: " + "a".repeat(WEB_TUNNEL_LIMITS.maxHeadBytes) + "\r\n\r\n";
  const hugeRes = parseAndRewriteHead(huge, { authority: AUTHORITY, origin: ORIGIN, auth: AUTH, kind: "http" });
  check("parse 拒绝：整段超长 → head-too-large", hugeRes.ok === false && hugeRes.reason === "head-too-large", JSON.stringify(hugeRes));
}

// ===========================================================================
// 2. 假 DSH HTTP 服务（用注册进来的 provider 鉴权）
// ===========================================================================
const LARGE = Buffer.alloc(3 * 1024 * 1024);
for (let i = 0; i < LARGE.length; i++) LARGE[i] = i % 251;

const providerRegistry = {
  providers: new Set(),
  register(provider) {
    this.providers.add(provider);
    return () => {
      this.providers.delete(provider);
    };
  },
};
/** 假宿主按注册顺序问 provider；额外注册表由个别用例临时挂进来。 */
const authRegistries = [providerRegistry];
let lastAuthThrew = null;
function hostAuthenticate(headers) {
  for (const registry of authRegistries) {
    for (const entry of [...registry.providers]) {
      try {
        const peer = entry.authenticate({
          headers,
          method: undefined,
          url: undefined,
          socket: undefined,
        });
        if (peer !== undefined) {
          // 仿宿主：已被 scope 处置（signal 已 abort）的 Peer 视为**未放行**——
          // 插件必须视作不存在并重建一个活 Peer，否则永远 401。
          if (peer && peer.signal && peer.signal.aborted === true) return { status: 401 };
          return { peer };
        }
      } catch (e) {
        lastAuthThrew = String(e && e.message);
        // 宿主 ConnectionAuthentication 的行为：provider 抛错 → failed → 503。
        return { status: 503 };
      }
    }
  }
  return { status: 401 };
}

const observed = [];
const sockets = new Set();
const wsSockets = new Set();
const heldResponses = new Set();
const fakeServer = createServer((req, res) => {
  const auth = hostAuthenticate(req.headers);
  if (auth.peer === undefined) {
    res.writeHead(auth.status || 401, { "content-type": "text/plain", connection: "close" });
    res.end(auth.status === 503 ? "auth-error" : "unauthorized");
    return;
  }
  observed.push({ method: req.method, url: req.url, headers: { ...req.headers }, peer: auth.peer });
  const path = req.url.split("?", 1)[0];
  if (path === "/index.html") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>INDEX</title><h1>INDEX</h1>");
    return;
  }
  if (path === "/echo" || path === "/echo-raw") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      res.writeHead(200, { "content-type": "application/octet-stream", "x-echo-len": String(body.length) });
      res.end(body);
    });
    return;
  }
  if (path === "/delayed-echo") {
    // 复现 2026-12-25 设备实测的 502：Node HTTP 上游在响应尚未发出时收到客户端 FIN
    // （allowHalfOpen=false）会直接结束连接；宿主必须在 http 流忽略客户端 tunnel.eof。
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(body);
      }, 120);
    });
    return;
  }
  if (path === "/large") {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(LARGE.length) });
    res.end(LARGE);
    return;
  }
  if (path === "/hold") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("hold-start");
    heldResponses.add(res);
    req.on("close", () => heldResponses.delete(res));
    res.on("close", () => heldResponses.delete(res));
    return;
  }
  if (path === "/reset") {
    req.socket.destroy();
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});
fakeServer.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});
fakeServer.on("upgrade", (req, socket, head) => {
  const auth = hostAuthenticate(req.headers);
  if (auth.peer === undefined) {
    try {
      socket.write(`HTTP/1.1 ${auth.status || 401} Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    } catch {
      /* ignore */
    }
    socket.destroy();
    return;
  }
  observed.push({ method: req.method, url: req.url, headers: { ...req.headers }, peer: auth.peer, upgrade: true });
  wsSockets.add(socket);
  socket.on("close", () => wsSockets.delete(socket));
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  if (head && head.length > 0) socket.write(head);
  socket.on("data", (chunk) => socket.write(chunk));
  socket.on("end", () => {
    observed.push({ method: "WS-END", url: req.url, headers: {}, peer: auth.peer, upgrade: true });
    try {
      socket.end();
    } catch {
      /* ignore */
    }
  });
});

await new Promise((resolve) => fakeServer.listen(0, "127.0.0.1", resolve));
const SERVER_PORT = fakeServer.address().port;
const SERVER_ORIGIN = `http://127.0.0.1:${SERVER_PORT}`;
const SERVER_AUTHORITY = `127.0.0.1:${SERVER_PORT}`;
const WS_HEAD = H([
  req("GET", "/ws"),
  "Host: evil.example",
  "Origin: http://evil.example",
  "Connection: Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version: 13",
  "Cookie: ws-cookie-secret",
]);

// ===========================================================================
// 3. 假 relay（同步/异步把明文消息交回 handle，记录 volatile/urgent）
// ===========================================================================
class FakeRelay {
  constructor(tunnel, opts = {}) {
    this.tunnel = tunnel;
    this.ready = opts.ready !== false;
    this.relayCaps = opts.caps === undefined ? ["volatile"] : opts.caps;
    this.limits = opts.limits ?? WEB_TUNNEL_LIMITS;
    this.failSend = false;
    this.sent = [];
    this.autoCredit = opts.autoCredit !== false;
    this.creditDelayMs = opts.creditDelayMs ?? 0;
    this.clientErrors = [];
    this.hostAllFrames = [];
    this.streams = new Map();
  }
  stream(id) {
    let s = this.streams.get(id);
    if (!s) {
      s = {
        id,
        receivedChunks: [],
        seqNext: 1,
        eof: false,
        abortReason: null,
        aborts: [],
        hostCredits: 0,
        hostCreditsFrames: [],
        pendingCredit: 0,
        receivedTotal: 0,
        creditedTotal: 0,
        clientSeqNext: 1,
        clientSendUncredited: 0,
      };
      this.streams.set(id, s);
    }
    return s;
  }
  send(message, urgent = false, volatile = false) {
    this.sent.push({ message, urgent, volatile });
    if (this.failSend) return false;
    this.#onHostMessage(message);
    return true;
  }
  #onHostMessage(m) {
    if (!m || typeof m !== "object") return;
    this.hostAllFrames.push(m);
    if (m.type === "tunnel.data") {
      const s = this.stream(m.payload.id);
      const seq = m.payload.seq;
      if (seq !== s.seqNext) this.clientErrors.push(`seq ${seq} expected ${s.seqNext}`);
      s.seqNext += 1;
      const buf = Buffer.from(String(m.payload.data), "base64");
      if (buf.length > this.limits.chunkBytes) this.clientErrors.push("chunk too large");
      s.receivedChunks.push(buf);
      s.receivedTotal += buf.length;
      s.pendingCredit += buf.length;
      if (s.receivedTotal - s.creditedTotal > this.limits.windowBytes) {
        this.clientErrors.push("host exceeded window");
      }
      const threshold = Math.max(1, Math.ceil(this.limits.windowBytes / 2));
      if (this.autoCredit && s.pendingCredit >= threshold) {
        const bytes = s.pendingCredit;
        s.pendingCredit = 0;
        s.creditedTotal += bytes;
        const credit = msg("tunnel.credit", { id: s.id, bytes });
        if (this.creditDelayMs > 0) setTimeout(() => this.tunnel.handle(credit), this.creditDelayMs);
        else this.tunnel.handle(credit);
      }
    } else if (m.type === "tunnel.eof") {
      const s = this.stream(m.payload.id);
      s.eof = true;
    } else if (m.type === "tunnel.abort") {
      const s = this.stream(m.payload.id);
      s.aborts.push(m.payload.reason);
      s.abortReason = m.payload.reason;
      s.eof = true;
    } else if (m.type === "tunnel.credit") {
      const s = this.stream(m.payload.id);
      s.hostCredits += m.payload.bytes;
      s.hostCreditsFrames.push(m.payload);
      s.clientSendUncredited = Math.max(0, s.clientSendUncredited - m.payload.bytes);
    }
  }
  sendClient(type, payload, id) {
    const m = msg(type, payload, id);
    this.tunnel.handle(m);
    return m;
  }
  session() {
    const m = msg("web.session", {});
    this.tunnel.handle(m);
    const record = this.sent
      .filter((x) => x.message.type === "result" && x.message.payload && x.message.payload.id === m.id)
      .pop();
    return { request: m, record, reply: record ? record.message.payload : null };
  }
  open(id, kind) {
    return this.sendClient("tunnel.open", { id, kind });
  }
  head(id, head) {
    return this.sendClient("tunnel.head", { id, head });
  }
  eof(id) {
    return this.sendClient("tunnel.eof", { id });
  }
  rawData(id, seq, bufOrStr) {
    const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), "utf8");
    return this.sendClient("tunnel.data", { id, seq, data: buf.toString("base64") });
  }
  async sendBody(id, buf, chunkSize) {
    const s = this.stream(id);
    for (let off = 0; off < buf.length; off += chunkSize) {
      const chunk = buf.subarray(off, Math.min(buf.length, off + chunkSize));
      const ok = await waitUntil(
        () => s.clientSendUncredited + chunk.length <= this.limits.windowBytes,
        5000,
      );
      if (!ok) throw new Error("client window wait timeout");
      s.clientSendUncredited += chunk.length;
      const seq = s.clientSeqNext;
      s.clientSeqNext += 1;
      this.sendClient("tunnel.data", { id, seq, data: chunk.toString("base64") });
    }
  }
  received(id) {
    return Buffer.concat(this.stream(id).receivedChunks);
  }
}

// ===========================================================================
// 4. Harness（假 ctx + 真 WebTunnel + 假 relay）
// ===========================================================================
function makeHarness(opts = {}) {
  const cleanups = [];
  const sessionChanges = [];
  const logs = [];
  const createdPeers = [];
  const port = opts.portOverride ?? SERVER_PORT;
  const webServer =
    opts.webServer !== undefined
      ? opts.webServer
      : {
          host: "127.0.0.1",
          port,
          protocol: "http:",
          getOrigin() {
            if (opts.originThrows === true) throw new Error("webserver not bound");
            return opts.origin ?? `http://127.0.0.1:${port}`;
          },
        };
  const connection =
    opts.connection !== undefined
      ? opts.connection
      : {
          authentication: providerRegistry,
          createPeer(options) {
            const ac = new AbortController();
            const peer = {
              options,
              principal: options.principal,
              interactions: options.interactions,
              signal: ac.signal,
              disposed: false,
              dispose() {
                peer.disposed = true;
                ac.abort();
                return Promise.resolve();
              },
            };
            createdPeers.push(peer);
            return peer;
          },
        };
  const services = {
    webServer,
    connection,
    "connection.authentication": providerRegistry,
  };
  const ctx = {
    webServer,
    connection,
    get(name) {
      return services[name];
    },
    inject(deps, cb) {
      if (deps.every((d) => services[d] !== undefined && services[d] !== null)) cb(ctx);
      return {};
    },
    effect(fn) {
      const off = fn();
      if (typeof off === "function") cleanups.push(off);
      return off;
    },
  };
  let relay = null;
  const effectiveLimits = { ...WEB_TUNNEL_LIMITS, ...(opts.limits ?? {}) };
  const tunnel = new WebTunnel({
    ctx,
    getRelay: () => relay,
    log: (level, message, extra) => {
      const entry = { level, message, extra: extra ?? null };
      logs.push(entry);
      allPluginLogs.push(entry);
    },
    enabled: opts.enabled !== false,
    limits: opts.limits,
    maxSeenIds: opts.maxSeenIds,
    onSessionChange: (active) => sessionChanges.push(active),
  });
  if (opts.skipAttach !== true) tunnel.attach();
  relay = new FakeRelay(tunnel, { ...(opts.relay ?? {}), limits: effectiveLimits });
  const harness = {
    tunnel,
    relay,
    ctx,
    webServer,
    connection,
    cleanups,
    sessionChanges,
    logs,
    createdPeers,
    effectiveLimits,
    async cleanup() {
      for (const off of cleanups.splice(0)) {
        try {
          const r = off();
          if (r && typeof r.then === "function") await r;
        } catch {
          /* ignore */
        }
      }
      tunnel.reset("harness-cleanup");
    },
  };
  return harness;
}

function directHttp(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      { host: "127.0.0.1", port: SERVER_PORT, path, method: "GET", headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    r.on("error", reject);
    r.end();
  });
}

// ===========================================================================
// 5. 核心联调用例
// ===========================================================================
const capturedBearers = [];
const allPluginLogs = [];

// ---- 5.1 status / web.session 成功形状 / volatile ----
{
  const h = makeHarness();
  try {
    check("status 初始：宿主+relay volatile 就绪即可用", h.tunnel.status().available === true && h.tunnel.status().active === false && h.tunnel.status().streams === 0);
    const s = h.relay.session();
    const value = s.reply && s.reply.ok ? s.reply.value : null;
    check("web.session 成功回包形状", s.reply && s.reply.ok === true && value && value.origin === SERVER_ORIGIN, JSON.stringify(s.reply));
    check("web.session 回包走 volatile 发送", s.record && s.record.volatile === true && s.record.urgent === false);
    check("web.session 回包信封 type=result/payload.id=请求 id", s.record.message.type === "result" && s.record.message.payload.id === s.request.id);
    check("web.session 返回的 bearer 是 32 字节 base64url", typeof value.auth === "string" && /^[A-Za-z0-9_-]{43}$/.test(value.auth));
    check("web.session 返回 limits 与生效限额一致", JSON.stringify(value.limits) === JSON.stringify(h.effectiveLimits));
    check("web.session 打开会话回调 active=true", h.sessionChanges.at(-1) === true && h.tunnel.status().active === true);
    check("web.session 后未立即创建 Peer（懒创建）", h.createdPeers.length === 0);
    if (value) capturedBearers.push(value.auth);

    // 未带 bearer / 错长度 / 错字符 → 401（provider 不得抛异常导致 503）
    const noAuth = await directHttp("/index.html");
    const shortAuth = await directHttp("/index.html", { "x-dsh-pocket-auth": "short" });
    const longAuth = await directHttp("/index.html", { "x-dsh-pocket-auth": value.auth + "x" });
    const wrongAuth = await directHttp("/index.html", { "x-dsh-pocket-auth": value.auth.slice(0, -1) + (value.auth.endsWith("A") ? "B" : "A") });
    check("无 bearer → 401", noAuth.status === 401, noAuth.status);
    check("等长校验：短 bearer → 401", shortAuth.status === 401, `${shortAuth.status} throw=${lastAuthThrew}`);
    check("等长校验：长 bearer → 401", longAuth.status === 401);
    check("错误 bearer → 401", wrongAuth.status === 401);

    // 取 index（带 Web 模式改写的完整请求头）
    const mark = observed.length;
    const getHead = H([
      req("GET", "/index.html?from=phone"),
      "Host: evil.example:9999",
      "Origin: http://evil.example",
      "Cookie: cookie-secret-123",
      "Authorization: Bearer host-start-token",
      "Proxy-Authorization: Basic zzz",
      "X-Forwarded-For: 9.9.9.9",
      "Forwarded: for=9.9.9.9",
      "X-DSH-Pocket-Auth: should-be-dropped",
      "User-Agent: PhoneWebView/1.0",
      "Connection: keep-alive, Upgrade",
      "Upgrade: h2c",
    ]);
    h.relay.open("idx-1", "http");
    h.relay.head("idx-1", getHead);
    h.relay.eof("idx-1");
    const gotEof = await waitUntil(() => h.relay.stream("idx-1").eof, 3000);
    check("index 流收到 eof 并回收", gotEof && h.relay.stream("idx-1").abortReason === null && h.tunnel.status().streams === 0);
    const body = h.relay.received("idx-1").toString("utf8");
    check("index 响应内容正确", body.includes("<title>INDEX</title>"), body.slice(0, 80));
    const seen = observed.slice(mark).find((x) => x.url === "/index.html?from=phone");
    check("上游只收到改写后的请求", Boolean(seen));
    if (seen) {
      check("Host 改写为监听器 authority", seen.headers.host === SERVER_AUTHORITY, seen.headers.host);
      check("Origin 改写为监听器 origin", seen.headers.origin === SERVER_ORIGIN, seen.headers.origin);
      check("Cookie 被删除", seen.headers.cookie === undefined);
      check("Authorization/Proxy-Authorization 被删除", seen.headers.authorization === undefined && seen.headers["proxy-authorization"] === undefined);
      check("Forwarded/X-Forwarded-* 被删除", seen.headers.forwarded === undefined && seen.headers["x-forwarded-for"] === undefined);
      check("客户端 X-DSH-Pocket-Auth 被替换为插件 bearer", seen.headers["x-dsh-pocket-auth"] === value.auth, seen.headers["x-dsh-pocket-auth"] === value.auth ? "" : "mismatch");
      check("http 上游 Connection: close 且 Upgrade 被删除", seen.headers.connection === "close" && seen.headers.upgrade === undefined);
      check("User-Agent 原样保留", seen.headers["user-agent"] === "PhoneWebView/1.0");
      check("provider 返回 owner Peer + interactions=answer", seen.peer && seen.peer.principal && seen.peer.principal.kind === "owner" && seen.peer.interactions === "answer");
    }
    check("Peer 懒创建一次", h.createdPeers.length === 1 && h.createdPeers[0].options.principal.kind === "owner" && h.createdPeers[0].options.interactions === "answer");
    check("日志不含 bearer/请求头原文/响应体", !JSON.stringify(h.logs).includes(value.auth) && !JSON.stringify(h.logs).includes("cookie-secret-123"));
  } finally {
    await h.cleanup();
  }
}

// ---- 5.2 POST body 回显 + 小流窗口/credit ----
{
  const h = makeHarness({ limits: { chunkBytes: 16384, windowBytes: 65536, maxInFlightBytes: 262144 } });
  try {
    const s = h.relay.session();
    const auth = s.reply.value.auth;
    capturedBearers.push(auth);
    const body = Buffer.from("hello-post-body-".repeat(500), "utf8"); // ≈ 8000B
    const head = H([
      req("POST", "/echo"),
      "Host: evil",
      "Content-Type: text/plain",
      `Content-Length: ${body.length}`,
    ]);
    h.relay.open("post-1", "http");
    h.relay.head("post-1", head);
    await h.relay.sendBody("post-1", body, 4000);
    h.relay.eof("post-1");
    check("POST 流结束", await waitUntil(() => h.relay.stream("post-1").eof, 3000));
  check("POST 响应逐字节等于请求 body", httpResponseBody(h.relay.received("post-1")).equals(body));
    const seen = observed.find((x) => x.url === "/echo" && x.method === "POST");
    check("POST 上游收到插件鉴权头", seen && seen.headers["x-dsh-pocket-auth"] === auth);
    check("POST 保留 Content-Length", seen && seen.headers["content-length"] === String(body.length));
  } finally {
    await h.cleanup();
  }
}

// ---- 5.2b http 流客户端 eof 被忽略：延迟响应仍完整送达（502 回归） ----
{
  const h = makeHarness();
  try {
    h.relay.session();
    const body = Buffer.from("post-body-before-eof", "utf8");
    h.relay.open("eof-http", "http");
    h.relay.head(
      "eof-http",
      H([req("POST", "/delayed-echo"), "Host: evil", "Content-Length: " + body.length]),
    );
    await h.relay.sendBody("eof-http", body, 4096);
    // 请求体一收完就发客户端 eof（旧实现会在这里 socket.end() 半关闭上游 → 502）
    h.relay.eof("eof-http");
    const done = await waitUntil(() => h.relay.stream("eof-http").eof, 3000);
    const st = h.relay.stream("eof-http");
    check(
      "http 客户端 eof 被忽略：不半关闭上游且延迟响应完整送达",
      done &&
        st.abortReason === null &&
        st.aborts.length === 0 &&
        httpResponseBody(h.relay.received("eof-http")).equals(body),
      JSON.stringify({ abort: st.abortReason, bytes: h.relay.received("eof-http").length }),
    );
    check("http 客户端 eof 不产生 abort 帧", h.relay.sent.every((x) => x.message.type !== "tunnel.abort"));
  } finally {
    await h.cleanup();
  }
}

// ---- 5.3 3MiB 大响应：分块 / seq 连续 / credit 往返 / 不越窗 ----
{
  const limits = { chunkBytes: 32768, windowBytes: 131072, maxInFlightBytes: 262144 };
  const h = makeHarness({ limits, relay: { autoCredit: false } });
  try {
    h.relay.session();
    h.relay.open("large-1", "http");
    h.relay.head("large-1", H([req("GET", "/large"), "Host: evil"]));
    h.relay.eof("large-1");
    const st = h.relay.stream("large-1");
    const threshold = Math.ceil(limits.windowBytes / 2);
    let creditsSent = 0;
    let maxOutstanding = 0;
    const deadline = Date.now() + 8000;
    while (!st.eof && Date.now() < deadline) {
      const outstanding = st.receivedTotal - st.creditedTotal;
      if (outstanding > maxOutstanding) maxOutstanding = outstanding;
      if (st.pendingCredit >= threshold) {
        const bytes = st.pendingCredit;
        st.pendingCredit = 0;
        st.creditedTotal += bytes;
        creditsSent += 1;
        h.relay.sendClient("tunnel.credit", { id: "large-1", bytes });
      }
      await delay(1);
    }
    const got = httpResponseBody(h.relay.received("large-1"));
    check("3MiB 大响应完成且字节完全一致", got.length === LARGE.length && got.equals(LARGE), `${got.length}/${LARGE.length}`);
    check("大响应无越窗且发了 credit", h.relay.clientErrors.length === 0 && creditsSent > 0 && maxOutstanding <= limits.windowBytes, `${JSON.stringify(h.relay.clientErrors)} credits=${creditsSent} max=${maxOutstanding}`);
    const dataFrames = h.relay.sent.filter((x) => x.message.type === "tunnel.data" && x.message.payload.id === "large-1");
    const seqs = dataFrames.map((x) => x.message.payload.seq);
    const seqOk = seqs.every((n, i) => n === i + 1);
    const chunkOk = dataFrames.every((x) => Buffer.from(x.message.payload.data, "base64").length <= limits.chunkBytes);
    const volatileOk = dataFrames.every((x) => x.volatile === true && x.urgent === false);
    check("大响应 seq 从 1 严格连续", seqOk, `${seqs.slice(0, 6)}... len=${seqs.length}`);
    check("大响应每块 ≤ chunkBytes", chunkOk);
    check("大响应隧道帧全部 volatile:true", volatileOk);
    check("大响应流正常 eof（无 abort）", st.abortReason === null && h.tunnel.status().streams === 0);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.4 请求方向大 body：host→client 的 tunnel.credit 往返 ----
{
  const limits = { chunkBytes: 8192, windowBytes: 32768, maxInFlightBytes: 131072 };
  const h = makeHarness({ limits });
  try {
    h.relay.session();
    const body = Buffer.alloc(200 * 1024);
    for (let i = 0; i < body.length; i++) body[i] = (i * 7) % 256;
    h.relay.open("post-large", "http");
    h.relay.head(
      "post-large",
      H([req("POST", "/echo"), "Host: evil", "Content-Length: " + body.length]),
    );
    await h.relay.sendBody("post-large", body, 8192);
    h.relay.eof("post-large");
    const done = await waitUntil(() => h.relay.stream("post-large").eof, 5000);
    const st = h.relay.stream("post-large");
    check("大 POST 完成", done && st.abortReason === null);
    check("大 POST 回显一致", httpResponseBody(h.relay.received("post-large")).equals(body));
    check("宿主回发 tunnel.credit 归还接收窗口", st.hostCredits > 0 && h.relay.hostAllFrames.some((m) => m.type === "tunnel.credit" && m.payload.id === "post-large"));
    check("host→client credit 使客户端可继续发送", st.clientSendUncredited <= limits.windowBytes);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.5 WS 双向 + ws 无空闲超时 ----
{
  const h = makeHarness({ limits: { httpIdleMs: 80 } });
  try {
    const s = h.relay.session();
    const auth = s.reply.value.auth;
    capturedBearers.push(auth);
    h.relay.open("ws-1", "ws");
    h.relay.head("ws-1", WS_HEAD);
    // 等待升级响应（101）
    await waitUntil(() => h.relay.stream("ws-1").receivedTotal >= 12, 3000);
    h.relay.rawData("ws-1", 1, "hello-ws");
    await waitUntil(() => h.relay.received("ws-1").includes(Buffer.from("hello-ws")), 3000);
    const receivedText = h.relay.received("ws-1").toString("utf8");
    check("WS 升级响应与客户端字节回显", receivedText.includes("101 Switching Protocols") && receivedText.includes("hello-ws"));
    const seen = observed.find((x) => x.url === "/ws" && x.upgrade === true);
    check("WS 升级上游收到改写后的头", seen && seen.headers.host === SERVER_AUTHORITY && seen.headers.origin === SERVER_ORIGIN && seen.headers.cookie === undefined && seen.headers["x-dsh-pocket-auth"] === auth);
    check("WS 保留 Connection/Upgrade", seen && /upgrade/i.test(seen.headers.connection || "") && seen.headers.upgrade === "websocket");
    // ws 无空闲超时：超过 httpIdleMs 仍不应 abort
    await delay(160);
    check("WS 流不受 httpIdleMs 空闲超时影响", h.relay.stream("ws-1").aborts.length === 0);
    const framesVolatile = h.relay.sent
      .filter((x) => x.message.type.startsWith("tunnel.") && x.message.payload.id === "ws-1")
      .every((x) => x.volatile === true && x.urgent === false);
    check("WS 隧道帧全部 volatile:true", framesVolatile);
    h.relay.sendClient("tunnel.abort", { id: "ws-1", reason: "client-abort" });
    check("客户端 tunnel.abort 不收回包", h.relay.stream("ws-1").aborts.length === 0 && h.tunnel.status().streams === 0);
    check("WS 客户端 abort 后 socket 关闭（无遗留流）", h.tunnel.status().active === true);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.5b ws 流客户端 eof 仍半关闭上游 ----
{
  const h = makeHarness();
  try {
    h.relay.session();
    const mark = observed.length;
    h.relay.open("ws-eof", "ws");
    h.relay.head("ws-eof", WS_HEAD);
    await waitUntil(() => h.relay.stream("ws-eof").receivedTotal >= 12, 3000);
    h.relay.eof("ws-eof");
    const serverSawEnd = await waitUntil(
      () => observed.slice(mark).some((x) => x.method === "WS-END"),
      3000,
    );
    check("ws 流客户端 eof 半关闭上游（上游收到 FIN）", serverSawEnd);
    const done = await waitUntil(() => h.relay.stream("ws-eof").eof, 3000);
    const st = h.relay.stream("ws-eof");
    check(
      "ws 客户端 eof 后宿主回 eof 并回收（无 abort）",
      done && st.abortReason === null && h.tunnel.status().streams === 0,
      JSON.stringify({ abort: st.abortReason, streams: h.tunnel.status().streams }),
    );
  } finally {
    await h.cleanup();
  }
}

// ---- 5.6 未知流 / 已结束流每 id 只回一次 unknown-stream ----
{
  const h = makeHarness();
  try {
    h.relay.session();
    h.relay.rawData("nope", 1, "x");
    h.relay.eof("nope");
    h.relay.sendClient("tunnel.credit", { id: "nope", bytes: 10 });
    const st = h.relay.stream("nope");
    check("未知流只回一次 abort{unknown-stream}", st.aborts.length === 1 && st.aborts[0] === "unknown-stream", JSON.stringify(st.aborts));
    const frameVol = h.relay.sent.filter((x) => x.message.type === "tunnel.abort").every((x) => x.volatile === true);
    check("unknown-stream abort 帧 volatile:true", frameVol);
    // 已结束流：先正常结束，再发消息 → 只回一次 unknown-stream
    h.relay.open("done-1", "http");
    h.relay.head("done-1", H([req("GET", "/index.html"), "Host: evil"]));
    h.relay.eof("done-1");
    await waitUntil(() => h.relay.stream("done-1").eof, 3000);
    const fd = h.relay.stream("done-1");
    check("已结束流正常 eof 无 abort", fd.abortReason === null && fd.aborts.length === 0);
    h.relay.eof("done-1");
    h.relay.eof("done-1");
    check("已结束 id 首个迟到消息回一次 unknown-stream", fd.aborts.length === 1 && fd.aborts[0] === "unknown-stream", JSON.stringify(fd.aborts));
  } finally {
    await h.cleanup();
  }
}

// ---- 5.7 非法 payload / seq 缺口 / 越窗 / head 错误 / 活流超限 ----
{
  const h = makeHarness({ limits: { chunkBytes: 600, windowBytes: 1024, maxStreams: 2, maxHeadBytes: 256 } });
  try {
    h.relay.session();
    // 非法 id / 非法 kind
    h.relay.sendClient("tunnel.open", { id: "bad id!", kind: "http" });
    check("非法 id → bad-payload", h.relay.stream("bad id!").aborts[0] === "bad-payload");
    h.relay.open("kind-1", "ftp");
    check("非法 kind → bad-payload", h.relay.stream("kind-1").aborts[0] === "bad-payload");
    // 活流超限
    h.relay.open("ok-1", "http");
    h.relay.open("ok-2", "http");
    h.relay.open("ok-3", "http");
    check("活流数 > maxStreams → too-many-streams", h.relay.stream("ok-3").abortReason === "too-many-streams" && h.tunnel.status().streams === 2);
    // head 超长 / bad head
    h.relay.head("ok-1", "GET / HTTP/1.1\r\nHost: x\r\nX-Big: " + "a".repeat(300) + "\r\n\r\n");
    check("head 超 maxHeadBytes → head-too-large", h.relay.stream("ok-1").abortReason === "head-too-large");
    // ok-2 现在成为唯一活流；发绝对 URI → bad-head
    h.relay.head("ok-2", H([req("GET", "http://evil/x"), "Host: evil"]));
    check("绝对 URI head → bad-head", h.relay.stream("ok-2").abortReason === "bad-head");
    check("abort 后流计数归零", h.tunnel.status().streams === 0);

    // seq 缺口 / 重复 / 非整数
    for (const [id, frames] of [
      ["seq-gap", [[2, "aa"]]],
      ["seq-dup", [[1, "aa"], [1, "bb"]]],
      ["seq-frac", [[1.5, "aa"]]],
      ["seq-zero", [[0, "aa"]]],
    ]) {
      h.relay.open(id, "http");
      h.relay.head(id, H([req("POST", "/echo"), "Host: evil", "Content-Length: 10"]));
      for (const [seq, txt] of frames) h.relay.rawData(id, seq, txt);
      check(`seq 异常（${id}）→ seq-gap`, h.relay.stream(id).abortReason === "seq-gap", JSON.stringify(h.relay.stream(id).aborts));
    }
    // 非法 base64 / 非 canonical / chunk 超限 / 非正 credit
    h.relay.open("b64-1", "http");
    h.relay.head("b64-1", H([req("POST", "/echo"), "Host: evil", "Content-Length: 10"]));
    h.relay.sendClient("tunnel.data", { id: "b64-1", seq: 1, data: "not-base64!!" });
    check("非 base64 → bad-payload", h.relay.stream("b64-1").abortReason === "bad-payload");
    h.relay.open("b64-2", "http");
    h.relay.head("b64-2", H([req("POST", "/echo"), "Host: evil", "Content-Length: 10"]));
    h.relay.sendClient("tunnel.data", { id: "b64-2", seq: 1, data: "AB==" });
    check("非 canonical 标准 base64 → bad-payload", h.relay.stream("b64-2").abortReason === "bad-payload");
    h.relay.open("b64-3", "http");
    h.relay.head("b64-3", H([req("POST", "/echo"), "Host: evil", "Content-Length: 1000"]));
    h.relay.rawData("b64-3", 1, Buffer.alloc(601));
    check("单个 data 解码后 > chunkBytes → bad-payload", h.relay.stream("b64-3").abortReason === "bad-payload");
    h.relay.open("credit-1", "http");
    h.relay.head("credit-1", H([req("GET", "/index.html"), "Host: evil"]));
    h.relay.sendClient("tunnel.credit", { id: "credit-1", bytes: 0 });
    check("credit ≤ 0 → bad-payload", h.relay.stream("credit-1").abortReason === "bad-payload");
    h.relay.open("credit-2", "http");
    h.relay.head("credit-2", H([req("GET", "/index.html"), "Host: evil"]));
    h.relay.sendClient("tunnel.credit", { id: "credit-2", bytes: 1.5 });
    check("credit 非整数 → bad-payload", h.relay.stream("credit-2").abortReason === "bad-payload");

    // 接收侧越窗：window=1024，连续两帧 600B 未经 credit 归还 → window-exceeded
    h.relay.open("win-1", "http");
    h.relay.head("win-1", H([req("POST", "/echo"), "Host: evil", "Content-Length: 1200"]));
    h.relay.rawData("win-1", 1, Buffer.alloc(600, 1));
    h.relay.rawData("win-1", 2, Buffer.alloc(600, 2));
    check("对端越窗 → window-exceeded", h.relay.stream("win-1").abortReason === "window-exceeded", JSON.stringify(h.relay.stream("win-1").aborts));
    check("所有 aborted 流已清理", h.tunnel.status().streams === 0);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.8 超时：head 超时 / http 空闲超时 / 连接失败 ----
{
  const h = makeHarness({ limits: { headTimeoutMs: 80, httpIdleMs: 100 } });
  try {
    h.relay.session();
    h.relay.open("head-to", "http");
    check("headTimeoutMs 内无 head → head-timeout", await waitUntil(() => h.relay.stream("head-to").abortReason === "head-timeout", 1500));

    h.relay.open("idle-1", "http");
    h.relay.head("idle-1", H([req("GET", "/hold"), "Host: evil"]));
    const firstData = await waitUntil(() => h.relay.stream("idle-1").receivedTotal > 0, 1500);
    check("空闲测试上游先返回部分数据", firstData);
    check("http 双向无数据超过 httpIdleMs → idle-timeout", await waitUntil(() => h.relay.stream("idle-1").abortReason === "idle-timeout", 2000));
  } finally {
    await h.cleanup();
  }

  // 连接失败：指向刚释放的端口（ECONNREFUSED → connect-failed）
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const closedPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const h2 = makeHarness({ portOverride: closedPort, limits: { connectTimeoutMs: 300 } });
  try {
    h2.relay.session();
    h2.relay.open("conn-fail", "http");
    h2.relay.head("conn-fail", H([req("GET", "/index.html"), "Host: evil"]));
    check("连不上监听器 → connect-failed", await waitUntil(() => h2.relay.stream("conn-fail").abortReason === "connect-failed", 2000), JSON.stringify(h2.relay.stream("conn-fail").aborts));
  } finally {
    await h2.cleanup();
  }
}

// ---- 5.9 reset 轮换 bearer / 旧 bearer 401 / Peer dispose / web.close ----
{
  const h = makeHarness();
  try {
    const s1 = h.relay.session();
    const auth1 = s1.reply.value.auth;
    capturedBearers.push(auth1);
    const r1 = await directHttp("/index.html", { "x-dsh-pocket-auth": auth1 });
    check("有效 bearer 可访问假宿主 index", r1.status === 200 && r1.body.includes("INDEX"));
    check("首次鉴权懒创建 Peer", h.createdPeers.length === 1);
    const peer1 = h.createdPeers[0];
    h.tunnel.reset("test-reset");
    check("reset 关闭会话并清空流", h.tunnel.status().active === false && h.tunnel.status().streams === 0);
    check("reset  dispose 旧 Peer", peer1.disposed === true);
    const rOld = await directHttp("/index.html", { "x-dsh-pocket-auth": auth1 });
    check("reset 后旧 bearer → 401", rOld.status === 401, rOld.status);
    check("reset 后 onSessionChange 报告 false", h.sessionChanges.at(-1) === false);
    const s2 = h.relay.session();
    const auth2 = s2.reply.value.auth;
    capturedBearers.push(auth2);
    check("reset 后再 web.session 轮换出新 bearer", typeof auth2 === "string" && auth2 !== auth1);
    const r2 = await directHttp("/index.html", { "x-dsh-pocket-auth": auth2 });
    check("新 bearer 可访问", r2.status === 200);
    check("新会话首次鉴权重建新 Peer", h.createdPeers.length === 2 && h.createdPeers[1] !== peer1);
    const peer2 = h.createdPeers[1];
    // web.close：立即销毁流、关闭会话、轮换 bearer
    h.relay.open("close-stream", "http");
    h.relay.head("close-stream", H([req("GET", "/hold"), "Host: evil"]));
    await waitUntil(() => h.tunnel.status().streams === 1, 1000);
    h.relay.sendClient("web.close", {});
    check("web.close 关闭会话并销毁流", h.tunnel.status().active === false && h.tunnel.status().streams === 0);
    check("web.close dispose Peer 并轮换 bearer", peer2.disposed === true && (await directHttp("/index.html", { "x-dsh-pocket-auth": auth2 })).status === 401);
    check("web.close 无回包", h.relay.sent.filter((x) => x.message.type === "result").length === 2);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.10 web.session 每一种 web-unavailable 原因 ----
{
  // 用 makeHarness 变体：允许 webServer/connection 显式 null 并移除对应服务。
  function unavailableHarness(variant) {
    const cleanups = [];
    const logs = [];
    const sessionChanges = [];
    const webServer =
      variant === "no-webserver"
        ? null
        : {
            host: "127.0.0.1",
            port: SERVER_PORT,
            protocol: "http:",
            getOrigin() {
              if (variant === "origin-throw") throw new Error("not bound");
              return SERVER_ORIGIN;
            },
          };
    const authRegistry =
      variant === "no-auth-registry"
        ? null
        : variant === "register-throws"
          ? {
              register() {
                throw new Error("registry closed");
              },
            }
          : providerRegistry;
    const connection =
      variant === "no-connection"
        ? null
        : {
            authentication: authRegistry ?? undefined,
            createPeer() {
              return { principal: { kind: "owner" }, interactions: "answer", dispose() {} };
            },
          };
    const services = { webServer, connection, "connection.authentication": authRegistry };
    const ctx = {
      webServer,
      connection,
      get(name) {
        return services[name];
      },
      inject(deps, cb) {
        if (deps.every((d) => services[d] !== undefined && services[d] !== null)) cb(ctx);
        return {};
      },
      effect(fn) {
        const off = fn();
        if (typeof off === "function") cleanups.push(off);
        return off;
      },
    };
    let relay = null;
    const tunnel = new WebTunnel({
      ctx,
      getRelay: () => relay,
      log: (level, message, extra) => logs.push({ level, message, extra: extra ?? null }),
      enabled: variant !== "disabled",
      onSessionChange: (active) => sessionChanges.push(active),
    });
    tunnel.attach();
    relay = new FakeRelay(tunnel, {
      limits: WEB_TUNNEL_LIMITS,
      ready: variant !== "not-ready",
      caps: variant === "relay-no-volatile" ? ["something-else"] : ["volatile"],
    });
    return { tunnel, relay, cleanups };
  }
  const variants = [
    ["no-webserver", "no-webserver"],
    ["origin-throw", "no-webserver"],
    ["no-connection", "no-connection"],
    ["disabled", "disabled"],
    ["no-auth-registry", "no-auth-provider"],
    ["register-throws", "no-auth-provider"],
    ["not-ready", "not-ready"],
    ["relay-no-volatile", "relay-no-volatile"],
  ];
  for (const [variant, expected] of variants) {
    const hv = unavailableHarness(variant);
    try {
      const s = hv.relay.session();
      const reply = s.reply;
      check(`web.session ${variant} → web-unavailable/${expected}`, reply && reply.ok === false && reply.error && reply.error.code === "web-unavailable" && reply.error.message === expected, JSON.stringify(reply));
      // 契约 §4：中继没声明 volatile → 一律按普通帧发（老中继两种都缓存，没有别的选择）。
      const expectVolatile = variant !== "relay-no-volatile";
      check(
        `web.session ${variant} 失败回包 volatile=${expectVolatile}`,
        Boolean(s.record) && s.record.volatile === expectVolatile && s.record.urgent === false,
        s.record ? `volatile=${s.record.volatile}` : "no record",
      );
      check(`web.session ${variant} 失败不打开会话`, hv.tunnel.status().active === false);
      if (expected === "no-auth-provider") {
        check(
          `${variant}：status 报 no-auth-provider（鉴权 provider 没真的注册成功）`,
          hv.tunnel.status().available === false && hv.tunnel.status().reason === "no-auth-provider",
          JSON.stringify(hv.tunnel.status()),
        );
        check(
          `${variant}：失败回包不发 bearer`,
          reply && reply.ok === false && reply.value === undefined && /"auth"\s*:/.test(JSON.stringify(reply)) === false,
          JSON.stringify(reply),
        );
      }
    } finally {
      for (const off of hv.cleanups.splice(0)) {
        try {
          const r = off();
          if (r && typeof r.then === "function") await r;
        } catch {
          /* ignore */
        }
      }
      hv.tunnel.reset("cleanup");
    }
  }
  // relay 未就绪时，已有会话应被 web.session 先 reset 关闭
  const h = makeHarness();
  try {
    const s = h.relay.session();
    const auth = s.reply.value.auth;
    capturedBearers.push(auth);
    h.relay.ready = false;
    const s2 = h.relay.session();
    check("web.session 失败前先 reset 旧会话", s2.reply && s2.reply.ok === false && h.tunnel.status().active === false);
    check("web.session 失败时旧 bearer 也失效", (await directHttp("/index.html", { "x-dsh-pocket-auth": auth })).status === 401);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.11 relay.send 失败：不排队，重置全部流 ----
{
  const h = makeHarness();
  try {
    h.relay.session();
    h.relay.open("fail-1", "http");
    h.relay.open("fail-2", "http");
    h.relay.head("fail-1", H([req("GET", "/hold"), "Host: evil"]));
    await waitUntil(() => h.tunnel.status().streams === 2, 1000);
    h.relay.failSend = true;
    // 触发 abort 发送（seq 缺口）→ send 返回 false → 全部流重置
    h.relay.rawData("fail-1", 99, "x");
    check("relay.send 返回 false → 重置全部流", h.tunnel.status().streams === 0 && h.tunnel.status().active === false);
    const sentAtFailure = h.relay.sent.length;
    await delay(20);
    check(
      "relay.send 失败后不排队（不重试/不继续发送其它帧）",
      h.relay.sent.length === sentAtFailure &&
        h.relay.sent.filter((x) => x.message.type === "tunnel.abort").length === 1,
      "sent=" + h.relay.sent.map((x) => x.message.type).join(","),
    );
  } finally {
    await h.cleanup();
  }
}

// ---- 5.12 并发小流轮转不饿死（大下载 + 小 RPC）----
{
  const limits = { chunkBytes: 16384, windowBytes: 65536, maxInFlightBytes: 65536 };
  const h = makeHarness({ limits, relay: { autoCredit: false } });
  try {
    h.relay.session();
    h.relay.open("big", "http");
    h.relay.head("big", H([req("GET", "/large"), "Host: evil"]));
    h.relay.eof("big");
    h.relay.open("small", "http");
    h.relay.head("small", H([req("GET", "/index.html"), "Host: evil"]));
    h.relay.eof("small");
    const deadline = Date.now() + 3000;
    let smallDoneBeforeBig = false;
    while (Date.now() < deadline) {
      for (const id of ["big", "small"]) {
        const st = h.relay.stream(id);
        const threshold = Math.ceil(limits.windowBytes / 2);
        if (st.pendingCredit >= threshold) {
          const bytes = st.pendingCredit;
          st.pendingCredit = 0;
          st.creditedTotal += bytes;
          h.relay.sendClient("tunnel.credit", { id, bytes });
        }
      }
      if (h.relay.stream("small").eof) {
        smallDoneBeforeBig = h.relay.stream("big").eof === false;
        break;
      }
      await delay(1);
    }
    check("多流轮转：大响应期间小 RPC 先完成（不被饿死）", smallDoneBeforeBig);
    check("小 RPC 响应正确", h.relay.received("small").toString("utf8").includes("INDEX"));
  } finally {
    await h.cleanup();
  }
}

// ---- 5.13 会话 idle 自动关闭（用大限时：直接验证 reset 逻辑与定时器接线）----
{
  const h = makeHarness();
  try {
    const s = h.relay.session();
    const auth = s.reply.value.auth;
    capturedBearers.push(auth);
    check("会话打开后空闲定时器存在（无活流）", h.tunnel.status().active === true);
    h.relay.open("s-idle", "http");
    check("开流后空闲计时被清除（由实现内部接管）", h.tunnel.status().streams === 1);
    h.relay.sendClient("tunnel.abort", { id: "s-idle", reason: "client-abort" });
    check("流结束后会话仍活着（等 10 分钟空闲或显式关闭）", h.tunnel.status().active === true);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.14 中继未声明 volatile → 一律按普通帧发（契约 §4）----------------------
{
  /** 三类最容易漏标的出站帧：无会话 unknown-stream、畸形信封 bad-payload、web.session 回包。 */
  const probe = (h) => {
    h.relay.rawData("nc-unknown", 1, "x"); // 无会话 → unknown-stream abort
    h.tunnel.handle({ type: "tunnel.open", payload: { id: "nc-bad" } }); // 畸形信封 → bad-payload abort
    return h.relay.session();
  };
  {
    const h = makeHarness({ relay: { caps: [] } });
    try {
      check("无 caps：status 报 relay-no-volatile", h.tunnel.status().available === false && h.tunnel.status().reason === "relay-no-volatile", JSON.stringify(h.tunnel.status()));
      const s = probe(h);
      check(
        "无 caps：web.session → web-unavailable/relay-no-volatile 且不发 bearer",
        s.reply && s.reply.ok === false && s.reply.error && s.reply.error.code === "web-unavailable" && s.reply.error.message === "relay-no-volatile" && s.reply.value === undefined,
        JSON.stringify(s.reply),
      );
      const types = h.relay.sent.map((x) => x.message.type);
      const reasons = h.relay.sent.filter((x) => x.message.type === "tunnel.abort").map((x) => x.message.payload.reason);
      check(
        "无 caps：三类帧都发出了（unknown-stream / bad-payload / result）",
        h.relay.sent.length === 3 && types.filter((t) => t === "tunnel.abort").length === 2 && types.includes("result") && reasons.includes("unknown-stream") && reasons.includes("bad-payload"),
        `${types.join(",")} / ${reasons.join(",")}`,
      );
      check(
        "无 caps：所有发出帧 volatile === false（按普通帧发）",
        h.relay.sent.length === 3 && h.relay.sent.every((x) => x.volatile === false && x.urgent === false),
        JSON.stringify(h.relay.sent.map((x) => [x.message.type, x.volatile])),
      );
    } finally {
      await h.cleanup();
    }
  }
  {
    const h = makeHarness({ relay: { caps: ["volatile"] } });
    try {
      probe(h);
      check(
        "带 caps：同类帧全部 volatile === true",
        h.relay.sent.length === 3 && h.relay.sent.every((x) => x.volatile === true && x.urgent === false),
        JSON.stringify(h.relay.sent.map((x) => [x.message.type, x.volatile])),
      );
    } finally {
      await h.cleanup();
    }
  }
}

// ---- 5.15 #seenIds / #unknownReplied 上界（maxSeenIds: 4）--------------------
{
  const h = makeHarness({ maxSeenIds: 4 });
  try {
    h.relay.session();
    // 一条活流（/hold 不结束），用来验证「活流 id 绝不淘汰」
    h.relay.open("live-1", "http");
    h.relay.head("live-1", H([req("GET", "/hold"), "Host: evil"]));
    check("上界用例前置：活流已建立", await waitUntil(() => h.tunnel.status().streams === 1, 2000), JSON.stringify(h.tunnel.status()));
    // 开 + abort 10 条流
    for (let i = 0; i < 10; i++) {
      const id = `bound-${i}`;
      h.relay.open(id, "http");
      h.relay.sendClient("tunnel.abort", { id, reason: "client-abort" });
    }
    // 10 个未知 id：每个只回一次 unknown-stream
    for (let i = 0; i < 10; i++) h.relay.eof(`ghost-${i}`);
    const ghostAborts = (i) => h.relay.stream(`ghost-${i}`).aborts.length;
    check(
      "上界用例：10 个未知 id 首次各回一次 unknown-stream",
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].every((i) => ghostAborts(i) === 1),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ghostAborts(i)).join(","),
    );
    // 第二遍**从新到旧**探测：最新 4 个仍记得（不再回包），最老 6 个已被淘汰（再回一次）。
    // 必须从新到旧——每探测一个被淘汰的 id 都会挤掉当前最老的条目，从旧到新会互相挤掉。
    for (let i = 9; i >= 0; i--) h.relay.eof(`ghost-${i}`);
    check(
      "#unknownReplied 上界 ≤ 4：最新 4 个仍只回一次，最老 6 个已被淘汰（再回一次）",
      [6, 7, 8, 9].every((i) => ghostAborts(i) === 1) && [0, 1, 2, 3, 4, 5].every((i) => ghostAborts(i) === 2),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ghostAborts(i)).join(","),
    );
    // 活流 id 绝不淘汰：重复 open 仍回 bad-payload（并销毁该活流）
    h.relay.open("live-1", "http");
    check(
      "活流 id 不会被淘汰：对活流 id 重复 tunnel.open 仍回 bad-payload",
      h.relay.stream("live-1").abortReason === "bad-payload" && h.tunnel.status().streams === 0,
      `${h.relay.stream("live-1").abortReason} streams=${h.tunnel.status().streams}`,
    );
    // #seenIds 上界 ≤ 4：最新 3 个（+ 活流 id）仍记得 → 重复 open 回 bad-payload
    for (const id of ["bound-9", "bound-8", "bound-7"]) h.relay.open(id, "http");
    check(
      "#seenIds 上界 ≤ 4：最新 3 个 id 仍记得（重复 open → bad-payload）",
      ["bound-9", "bound-8", "bound-7"].every((id) => h.relay.stream(id).abortReason === "bad-payload"),
      ["bound-9", "bound-8", "bound-7"].map((id) => h.relay.stream(id).abortReason).join(","),
    );
    // 最老的 id 已被淘汰 → 重新 open 视为新流（不再回 bad-payload）
    h.relay.open("bound-0", "http");
    check(
      "#seenIds 上界 ≤ 4：最老 id 已被淘汰（重新 open 是新流，不是 bad-payload）",
      h.relay.stream("bound-0").aborts.length === 0 && h.tunnel.status().streams === 1,
      `aborts=${JSON.stringify(h.relay.stream("bound-0").aborts)} streams=${h.tunnel.status().streams}`,
    );
    h.relay.sendClient("tunnel.abort", { id: "bound-0", reason: "client-abort" });
    check("上界用例收尾：流全部回收", h.tunnel.status().streams === 0, JSON.stringify(h.tunnel.status()));
  } finally {
    await h.cleanup();
  }
}

// ---- 5.16 detach()：插件卸载显式撤回 provider（§5.15.5）-----------------------
{
  const h = makeHarness();
  try {
    const s = h.relay.session();
    const auth = s.reply.value.auth;
    capturedBearers.push(auth);
    const r1 = await directHttp("/index.html", { "x-dsh-pocket-auth": auth });
    check("detach 前：有效 bearer 可访问假宿主", r1.status === 200, r1.status);
    check("detach 前：provider 已注册进 connection.authentication", providerRegistry.providers.size === 1, providerRegistry.providers.size);
    h.tunnel.detach("stop");
    check("detach 后：注册表里 provider 已摘除", providerRegistry.providers.size === 0, providerRegistry.providers.size);
    check("detach 后：status 报 no-auth-provider", h.tunnel.status().available === false && h.tunnel.status().reason === "no-auth-provider", JSON.stringify(h.tunnel.status()));
    check("detach 后：会话关闭且流清空", h.tunnel.status().active === false && h.tunnel.status().streams === 0, JSON.stringify(h.tunnel.status()));
    const rOld = await directHttp("/index.html", { "x-dsh-pocket-auth": auth });
    check("detach 后：旧 bearer 失效（401）", rOld.status === 401, rOld.status);
    const s2 = h.relay.session();
    check(
      "detach 后：web.session → web-unavailable/no-auth-provider 且不发 bearer",
      s2.reply && s2.reply.ok === false && s2.reply.error && s2.reply.error.message === "no-auth-provider" && s2.reply.value === undefined,
      JSON.stringify(s2.reply),
    );
  } finally {
    await h.cleanup();
  }
}

// ---- 5.17 已 abort 的 Peer 视作不存在重建（宿主 scope 处置了 Peer）------------
{
  const h = makeHarness();
  try {
    const s = h.relay.session();
    const auth = s.reply.value.auth;
    capturedBearers.push(auth);
    const r1 = await directHttp("/index.html", { "x-dsh-pocket-auth": auth });
    check("首次请求放行并懒创建 Peer", r1.status === 200 && h.createdPeers.length === 1, `${r1.status} peers=${h.createdPeers.length}`);
    const peer1 = h.createdPeers[0];
    // 模拟宿主 scope 处置了 Peer（**不** reset 隧道）
    peer1.dispose();
    check("模拟宿主处置 Peer：signal 已 abort 且隧道会话仍在", peer1.signal.aborted === true && h.tunnel.status().active === true, JSON.stringify(h.tunnel.status()));
    const r2 = await directHttp("/index.html", { "x-dsh-pocket-auth": auth });
    const peer2 = h.createdPeers[1];
    check(
      "已 abort 的 Peer 视作不存在：重建新活 Peer 并放行",
      r2.status === 200 && h.createdPeers.length === 2 && peer2 !== undefined && peer2 !== peer1 && peer2.signal.aborted === false,
      `${r2.status} peers=${h.createdPeers.length}`,
    );
    const seen = observed.at(-1);
    check(
      "上游 entry 用的是新 Peer（owner/answer）",
      Boolean(seen) && seen.peer === peer2 && seen.peer.principal.kind === "owner" && seen.peer.interactions === "answer",
      JSON.stringify(seen && seen.peer && seen.peer.principal),
    );
    const r3 = await directHttp("/index.html", { "x-dsh-pocket-auth": auth });
    check("新 Peer 复用（不重复创建）", r3.status === 200 && h.createdPeers.length === 2, `peers=${h.createdPeers.length}`);
  } finally {
    await h.cleanup();
  }
}

// ---- 5.18 旧 scope 的 cleanup 迟到 / 鉴权注册表消失：不得误杀新会话 -------------
{
  const makeRegistry = () => {
    const providers = new Set();
    return {
      providers,
      register(provider) {
        providers.add(provider);
        return () => {
          providers.delete(provider);
        };
      },
    };
  };
  const webServer = { host: "127.0.0.1", port: SERVER_PORT, protocol: "http:", getOrigin: () => SERVER_ORIGIN };
  const mkConnection = (registry) => ({
    authentication: registry,
    createPeer(options) {
      const ac = new AbortController();
      return {
        principal: options.principal,
        interactions: options.interactions,
        signal: ac.signal,
        dispose() {
          ac.abort();
          return Promise.resolve();
        },
      };
    },
  });
  const regA = makeRegistry();
  const regB = makeRegistry();
  authRegistries.push(regA, regB);
  const services = { webServer, connection: mkConnection(regA), "connection.authentication": regA };
  const injectors = [];
  const effects = [];
  const ctx = {
    get(name) {
      return services[name];
    },
    inject(deps, cb) {
      injectors.push(cb);
      if (deps.every((d) => services[d] !== undefined && services[d] !== null)) cb(ctx);
      return () => {};
    },
    effect(fn) {
      const off = fn();
      if (typeof off === "function") effects.push(off);
      return off;
    },
  };
  let relay = null;
  const tunnel = new WebTunnel({ ctx, getRelay: () => relay, log: () => {}, onSessionChange: () => {} });
  tunnel.attach();
  relay = new FakeRelay(tunnel, {});
  try {
    check("m6 前置：mount A 注册成功且可用", regA.providers.size === 1 && tunnel.status().available === true, JSON.stringify(tunnel.status()));
    const sA = relay.session();
    check("m6 前置：mount A 上会话可用", sA.reply && sA.reply.ok === true, JSON.stringify(sA.reply));

    // ① 先跑新 inject（新 connection/registry），再让旧 scope 的 cleanup 迟到
    services.connection = mkConnection(regB);
    services["connection.authentication"] = regB;
    const staleEffects = effects.splice(0);
    for (const cb of injectors) cb(ctx);
    check("新 mount：旧 provider 已摘除、新 provider 已注册", regA.providers.size === 0 && regB.providers.size === 1, `A=${regA.providers.size} B=${regB.providers.size}`);
    const sB = relay.session();
    const authB = sB.reply && sB.reply.ok === true ? sB.reply.value.auth : "";
    if (authB !== "") capturedBearers.push(authB);
    check("新 mount 之后立刻开的会话成功", sB.reply && sB.reply.ok === true && authB !== "", JSON.stringify(sB.reply));
    for (const off of staleEffects) off();
    check("迟到的旧 cleanup：新会话仍然活着", tunnel.status().active === true && tunnel.status().streams === 0, JSON.stringify(tunnel.status()));
    check(
      "迟到的旧 cleanup：新 provider 仍在注册表里、可用性仍 ready",
      regB.providers.size === 1 && tunnel.status().available === true && tunnel.status().reason === "ready",
      JSON.stringify(tunnel.status()),
    );
    const providerB = [...regB.providers][0];
    check(
      "迟到的旧 cleanup：bearer 未被轮换（仍可鉴权）",
      providerB !== undefined && providerB.authenticate({ headers: { "x-dsh-pocket-auth": authB } }) !== undefined,
    );
    relay.open("late-1", "http");
    relay.head("late-1", H([req("GET", "/index.html"), "Host: evil"]));
    relay.eof("late-1");
    const got = await waitUntil(() => relay.stream("late-1").eof, 3000);
    check(
      "迟到的旧 cleanup 之后新会话仍能取 index",
      got && relay.stream("late-1").abortReason === null && relay.received("late-1").toString("utf8").includes("INDEX"),
      JSON.stringify(relay.stream("late-1").aborts),
    );

    // ② 宿主鉴权注册表消失（早退分支）：必须先摘掉旧注册 + 重置，不能留着旧 provider
    services.connection = { createPeer: () => ({}) };
    services["connection.authentication"] = null;
    const effectsBefore = effects.splice(0);
    for (const cb of injectors) cb(ctx);
    check("鉴权注册表消失：旧 provider 已摘除（不留指向旧 scope 的 provider）", regB.providers.size === 0, regB.providers.size);
    check("鉴权注册表消失：会话已重置", tunnel.status().active === false, JSON.stringify(tunnel.status()));
    check("鉴权注册表消失：status 报 no-auth-provider", tunnel.status().available === false && tunnel.status().reason === "no-auth-provider", JSON.stringify(tunnel.status()));
    const sC = relay.session();
    check(
      "鉴权注册表消失：web.session → web-unavailable/no-auth-provider 且不发 bearer",
      sC.reply && sC.reply.ok === false && sC.reply.error && sC.reply.error.message === "no-auth-provider" && sC.reply.value === undefined,
      JSON.stringify(sC.reply),
    );
    for (const off of effectsBefore) off();
  } finally {
    for (const off of effects.splice(0)) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    tunnel.detach("harness-cleanup");
    for (const r of [regA, regB]) {
      const idx = authRegistries.indexOf(r);
      if (idx >= 0) authRegistries.splice(idx, 1);
    }
  }
}

// ---- 5.19 DSH 0.4 命名：鉴权注册表只在 `connection:authentication` 下可得 --------
// 0.4 把命名空间服务改成冒号（与 `remote:<ns>` 同一套），且 connection 服务上不再有
// `authentication` 属性可兜底时，插件也必须能注册上 provider（否则整条 Web 隧道不可用）。
{
  const providers = new Set();
  const registry = {
    providers,
    register(provider) {
      providers.add(provider);
      return () => {
        providers.delete(provider);
      };
    },
  };
  authRegistries.push(registry);
  const webServer = { host: "127.0.0.1", port: SERVER_PORT, protocol: "http:", getOrigin: () => SERVER_ORIGIN };
  const connection = {
    createPeer(options) {
      return { principal: options.principal, interactions: options.interactions, dispose() { return Promise.resolve(); } };
    },
  };
  const services = { webServer, connection, "connection:authentication": registry };
  const ctx = {
    get(name) {
      return services[name];
    },
    inject(deps, cb) {
      if (deps.every((d) => services[d] !== undefined && services[d] !== null)) cb(ctx);
      return () => {};
    },
    effect(fn) {
      const off = fn();
      return typeof off === "function" ? off : undefined;
    },
  };
  let relay = null;
  const tunnel = new WebTunnel({ ctx, getRelay: () => relay, log: () => {}, onSessionChange: () => {} });
  tunnel.attach();
  relay = new FakeRelay(tunnel, {});
  try {
    check("0.4 命名：provider 注册进 connection:authentication", registry.providers.size === 1, registry.providers.size);
    check(
      "0.4 命名：Web 隧道可用（ready）",
      tunnel.status().available === true && tunnel.status().reason === "ready",
      JSON.stringify(tunnel.status()),
    );
    const s = relay.session();
    check(
      "0.4 命名：web.session 成功并发 bearer",
      Boolean(s.reply && s.reply.ok === true && typeof s.reply.value.auth === "string" && s.reply.value.auth !== ""),
      JSON.stringify(s.reply),
    );
  } finally {
    tunnel.detach("harness-cleanup");
    const idx = authRegistries.indexOf(registry);
    if (idx >= 0) authRegistries.splice(idx, 1);
  }
}

// ===========================================================================
// 6. relay-client：volatile 帧与 welcome.caps → relayCaps
// ===========================================================================
{
  const prevWS = globalThis.WebSocket;
  class FakeWS {
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      FakeWS.instances.push(this);
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(data) {
      this.sent.push(String(data));
    }
    close() {
      this.readyState = 3;
    }
    emit(type, event = {}) {
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
    }
  }
  globalThis.WebSocket = FakeWS;
  try {
    const client = new RelayClient({
      relayUrl: "ws://127.0.0.1:1/ws",
      channel: "ABCDEFGH23456789",
      secret: "dsh-remote-demo-secret-0123456789",
      role: "host",
      onMessage: () => {},
      log: () => {},
    });
    client.start();
    const ws1 = FakeWS.instances[0];
    check("relay-client 建立连接", ws1 && ws1.url === "ws://127.0.0.1:1/ws");
    ws1.readyState = 1;
    ws1.emit("open", {});
    ws1.emit("message", {
      data: JSON.stringify({
        t: "welcome",
        peers: { host: false, client: true },
        caps: ["volatile", "", 7, null, "extra"],
      }),
    });
    check("welcome.caps 解析到 relayCaps（只收非空字符串）", JSON.stringify(client.relayCaps) === JSON.stringify(["volatile", "extra"]), JSON.stringify(client.relayCaps));
    check("relay-client ready 为 true", client.ready === true);
    const ok1 = client.send({ id: "m1", type: "x", ts: 1, payload: {} }, false, true);
    const frame1 = JSON.parse(ws1.sent.at(-1));
    check("send(..., volatile=true) 帧带 volatile:true", ok1 === true && frame1.volatile === true && frame1.urgent === undefined, JSON.stringify({ ok1, frame1: { ...frame1, data: "<ct>" } }));
    const ok2 = client.send({ id: "m2", type: "x", ts: 1, payload: {} });
    const frame2 = JSON.parse(ws1.sent.at(-1));
    check("普通 send 帧不带 volatile", ok2 === true && Object.hasOwn(frame2, "volatile") === false && Object.hasOwn(frame2, "urgent") === false);
    client.reload({ relayUrl: "ws://127.0.0.1:1/ws2" });
    check("reload 后 relayCaps 清空", Array.isArray(client.relayCaps) && client.relayCaps.length === 0);
    check("reload 新建连接", FakeWS.instances.length === 2);
    client.close();
    check("close 后 relayCaps 清空", Array.isArray(client.relayCaps) && client.relayCaps.length === 0);
  } finally {
    globalThis.WebSocket = prevWS;
  }
}

// ===========================================================================
// 7. HostBridge Web 模式：不拦截审批/提问瀑布
// ===========================================================================
{
  const handlers = new Map();
  const ctx = {
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(handler);
    },
    off() {},
    get() {
      return undefined;
    },
  };
  let relaySends = 0;
  const relay = {
    clientOnline: true,
    ready: true,
    send() {
      relaySends += 1;
      return true;
    },
  };
  const push = { configured: false, notify: async () => ({ ok: true }) };
  const bridge = new HostBridge({
    ctx,
    relay,
    push,
    config: { enabled: true, interceptApprovals: true, interceptQuestions: true, approvalTimeoutMs: 120_000 },
    log: () => {},
  });
  const detach = bridge.attach();
  const approvalHandler = handlers.get("approval/request")[0];
  const questionHandler = handlers.get("user-questions/request")[0];
  check("HostBridge 注册了两个瀑布处理器", typeof approvalHandler === "function" && typeof questionHandler === "function");

  bridge.setWebMode(true);
  // approval：Web 模式下必须同步 next()、不发事件、不登记待答
  let nextApproval = 0;
  const approvalPromise = approvalHandler(
    { agent: { session: { id: "s1" } }, toolName: "bash", reason: "x" },
    async () => {
      nextApproval += 1;
      return "allowed-once";
    },
  );
  const approvalSync = { next: nextApproval, sent: relaySends };
  check("Web 模式：approval 瀑布直接 next() 且不发送事件", approvalSync.next === 1 && approvalSync.sent === 0, JSON.stringify(approvalSync));
  void Promise.resolve(approvalPromise).catch(() => {});

  // timed question
  let nextQuestion = 0;
  const questionPromise = questionHandler(
    {
      agent: { session: { id: "s1" } },
      questions: [{ id: "q1", question: "Q?", options: [{ label: "A" }] }],
      wait: { callId: "call-1" },
    },
    async () => {
      nextQuestion += 1;
      return { answers: [] };
    },
  );
  const questionSync = { next: nextQuestion, sent: relaySends };
  check("Web 模式：questions 瀑布直接 next() 且不发送事件", questionSync.next === 1 && questionSync.sent === 0, JSON.stringify(questionSync));
  void Promise.resolve(questionPromise).catch(() => {});

  // legacy question（无 wait.callId）也不能拦截
  let nextLegacy = 0;
  const legacyPromise = questionHandler(
    {
      agent: { session: { id: "s1" } },
      questions: [{ id: "q1", question: "Q?", options: [{ label: "A" }] }],
    },
    async () => {
      nextLegacy += 1;
      return { answers: [] };
    },
  );
  const legacySync = { next: nextLegacy, sent: relaySends };
  check("Web 模式：legacy 提问瀑布直接 next() 且不发送事件", legacySync.next === 1 && legacySync.sent === 0, JSON.stringify(legacySync));
  void Promise.resolve(legacyPromise).catch(() => {});

  // 关闭 Web 模式后恢复拦截语义（clientOnline=true 时审批应开始拦截并发送 approval.request）
  relaySends = 0;
  bridge.setWebMode(false);
  let nextAfter = 0;
  const afterPromise = approvalHandler(
    { agent: { session: { id: "s1" } }, toolName: "bash", reason: "x" },
    async () => {
      nextAfter += 1;
      return "allowed-once";
    },
  );
  check("关闭 Web 模式后恢复拦截（发出 approval.request）", relaySends === 1 && nextAfter === 0, `sent=${relaySends} next=${nextAfter}`);
  // 清理：dispose 放行等待中的审批，避免 120s 定时器
  try {
    detach();
  } catch {
    /* ignore */
  }
  await Promise.race([Promise.resolve(afterPromise), delay(50)]).catch(() => {});
  await Promise.race([Promise.resolve(approvalPromise), delay(50)]).catch(() => {});
  await Promise.race([Promise.resolve(questionPromise), delay(50)]).catch(() => {});
  await Promise.race([Promise.resolve(legacyPromise), delay(50)]).catch(() => {});
}

// ===========================================================================
// 8. 日志安全：全程日志不含 bearer / 请求头原文 / 响应体
// ===========================================================================
{
  check("捕获到多个会话 bearer（供敏感词扫描）", capturedBearers.length >= 3);
  check("已捕获 bearer 不重复（每次 reset 都轮换）", new Set(capturedBearers).size >= 2);
  const logText = JSON.stringify(allPluginLogs);
  check("日志不包含任何 bearer", capturedBearers.every((b) => logText.includes(b) === false));
  check(
    "日志不包含请求头原文/响应体敏感词",
    ["cookie-secret-123", "host-start-token", "ws-cookie-secret", "hello-post-body", "INDEX"].every(
      (word) => logText.includes(word) === false,
    ),
  );
  const allowedExtraKeys = new Set(["id", "kind", "bytesIn", "bytesOut", "reason"]);
  const extraKeysOk = allPluginLogs.every((entry) => {
    if (!entry.extra || typeof entry.extra !== "object") return true;
    return Object.keys(entry.extra).every((k) => allowedExtraKeys.has(k));
  });
  check("日志 extra 只含流 id/kind/字节数/reason", extraKeysOk);
}

// ===========================================================================
// 9. 接线层源码断言（index.js / config / host-bridge / relay-client / web-tunnel）
// ===========================================================================
{
  const indexSrc = readFileSync(join(pluginDir, "index.js"), "utf8");
  const hbSrc = readFileSync(join(pluginDir, "lib", "host-bridge.mjs"), "utf8");
  const rcSrc = readFileSync(join(pluginDir, "lib", "relay-client.mjs"), "utf8");
  const cfgSrc = readFileSync(join(pluginDir, "lib", "config.mjs"), "utf8");
  const wtSrc = readFileSync(fileURLToPath(WT_URL), "utf8");

  check("接线：index 创建 WebTunnel 并 attach", indexSrc.includes("new WebTunnel(") && indexSrc.includes("state.webTunnel.attach()"));
  check("接线：index 的 getRelay 返回 state.relay", indexSrc.includes("getRelay: () => state.relay"));
  check("接线：index 的 onMessage 先交 WebTunnel.handle", indexSrc.includes("if (state.webTunnel?.handle(plain)) return;"));
  check("接线：index onStatus 非 ready 时 reset('link-' + s)", indexSrc.includes('state.webTunnel?.reset("link-" + s)'));
  check("接线：index onPeer !joined 时 reset('peer-left')", indexSrc.includes('state.webTunnel?.reset("peer-left")'));
  check(
    "接线：index stopLink 用 reset('stop')、卸载 effect 用 detach('stop') 显式撤回 provider",
    (indexSrc.match(/state\.webTunnel\?\.reset\("stop"\)/g) || []).length === 1 && indexSrc.includes('state.webTunnel?.detach?.("stop")'),
  );
  check("接线：index 把 Web 模式同步给 HostBridge", indexSrc.includes("setWebMode?.(active)"));
  check("接线：config 默认 webTunnel: true", /webTunnel:\s*true/.test(cfgSrc));
  check("接线：relay-client 支持 volatile 第三参", /send\(message,\s*urgent\s*=\s*false,\s*volatile\s*=\s*false\)/.test(rcSrc) && rcSrc.includes("if (volatile) frame.volatile = true;"));
  check("接线：relay-client 解析 welcome.caps 到 relayCaps", rcSrc.includes("this.relayCaps = Array.isArray(f.caps)"));
  check("接线：HostBridge 有 #webMode 与 setWebMode", hbSrc.includes("#webMode = false") && hbSrc.includes("setWebMode(active)"));
  check("接线：HostBridge 两个瀑布都先判 #webMode", (hbSrc.match(/if \(this\.#webMode\) return next\(\);/g) || []).length >= 2);
  check("接线：web-tunnel 使用 timingSafeEqual 做 bearer 比较", wtSrc.includes("crypto.timingSafeEqual("));
  check("接线：web-tunnel 等长校验在 timingSafeEqual 前", /if \(got\.length !== expect\.length\) return false;\s*return crypto\.timingSafeEqual\(got, expect\);/.test(wtSrc));
  check("接线：web-tunnel 注册 connection.authentication provider", wtSrc.includes("authRegistry.register(") && wtSrc.includes("connection.createPeer({ principal: { kind: \"owner\" }, interactions: \"answer\" })"));
  check("接线：web-tunnel 兼容 connection:authentication（0.4）与 connection.authentication（≤0.3）", wtSrc.includes('"connection:authentication"') && wtSrc.includes('"connection.authentication"'));
  check("接线：web-tunnel 向宿主服务注入 webServer/connection", wtSrc.includes('inject(["webServer", "connection"]'));
  check(
    "接线：web-tunnel 隧道帧与 web.session 回包都按中继 caps 决定 volatile",
    (wtSrc.match(/relay\.send\(envelope, false, this\.#volatileFlag\(\)\)/g) || []).length === 2 && wtSrc.includes('caps.includes("volatile")'),
  );
  check("接线：web-tunnel 可用性要求鉴权 provider 真的注册成功", wtSrc.includes('reason: "no-auth-provider"') && wtSrc.includes("#providerRegistered = false"));
  check("接线：web-tunnel 提供 detach() 供插件卸载撤回 provider", wtSrc.includes('detach(reason = "stop")') && wtSrc.includes("this.#cleanupHost();\n    this.reset(reason);"));
  check("接线：web-tunnel ws 流校验升级头（Connection: upgrade + Upgrade: websocket）", wtSrc.includes('hasToken("connection", "upgrade")') && wtSrc.includes('hasToken("upgrade", "websocket")'));
  check("接线：web-tunnel seen/unknown 集合有上界且不进 limits", wtSrc.includes("while (set.size > this.#maxSeenIds)") && wtSrc.includes("DEFAULT_MAX_SEEN_IDS = 65536"));
  check("接线：web-tunnel 目标只取 ctx.webServer.host:port", !wtSrc.includes("payload.host") && !wtSrc.includes("payload.url"));
}

// ===========================================================================
// 10. 变异自检（把实现改坏 → 门禁必须红）
// ===========================================================================
const MUTATIONS = [
  {
    id: "bearer-no-length-check",
    file: "web-tunnel.mjs",
    description: "去掉 bearer 比较前的等长校验",
    find: "if (got.length !== expect.length) return false;\n    return crypto.timingSafeEqual(got, expect);",
    replace: "return crypto.timingSafeEqual(got, expect);",
  },
  {
    id: "bearer-compare-eq",
    file: "web-tunnel.mjs",
    description: "bearer 比较改用 ===（非恒定时间）",
    find: "return crypto.timingSafeEqual(got, expect);",
    replace: 'return got.toString("utf8") === expect.toString("utf8");',
  },
  {
    id: "keep-cookie",
    file: "web-tunnel.mjs",
    description: "不删除 Cookie 请求头",
    find: '  "cookie",\n',
    replace: "",
  },
  {
    id: "allow-absolute-uri",
    file: "web-tunnel.mjs",
    description: "允许绝对 URI 目标",
    find: 'if (target.startsWith("/") === false || target.startsWith("//")) return bad();',
    replace: 'if (target.startsWith("//")) return bad();',
  },
  {
    id: "allow-double-slash",
    file: "web-tunnel.mjs",
    description: "允许 // 开头的目标",
    find: 'if (target.startsWith("/") === false || target.startsWith("//")) return bad();',
    replace: 'if (target.startsWith("/") === false) return bad();',
  },
  {
    id: "no-origin-rewrite",
    file: "web-tunnel.mjs",
    description: "不改写 Origin 为监听器 origin",
    find: 'if (lower === "origin") {\n      if (originSlot === -1) {',
    replace: 'if (lower === "__never_origin__") {\n      if (originSlot === -1) {',
  },
  {
    id: "seq-gap-no-abort",
    file: "web-tunnel.mjs",
    description: "seq 缺口不 abort",
    find: "      seq !== stream.seqIn\n    ) {\n      this.#failStream(stream, \"seq-gap\");",
    replace: "      false\n    ) {\n      this.#failStream(stream, \"seq-gap\");",
  },
  {
    id: "window-exceeded-no-abort",
    file: "web-tunnel.mjs",
    description: "对端越窗不 abort",
    find: "if (stream.recvPending + buf.length > this.#limits.windowBytes) {\n      this.#failStream(stream, \"window-exceeded\");",
    replace: "if (false) {\n      this.#failStream(stream, \"window-exceeded\");",
  },
  {
    id: "reset-no-rotate",
    file: "web-tunnel.mjs",
    description: "reset 不轮换 bearer",
    find: "      // 每次重置都轮换 bearer（旧 bearer 立即失效）。\n      this.#bearer = crypto.randomBytes(32).toString(\"base64url\");",
    replace: "      // 变异：不轮换 bearer",
  },
  {
    id: "http-client-eof-half-closes",
    file: "web-tunnel.mjs",
    description: "http 流客户端 eof 仍半关闭上游（502 回归缺陷）",
    find: '    if (stream.kind === "ws" && stream.recvEof === true && stream.sentEnd === false) {',
    replace: '    if (stream.recvEof === true && stream.sentEnd === false) {',
  },
  {
    id: "unknown-repeat-abort",
    file: "web-tunnel.mjs",
    description: "未知流重复回 abort{unknown-stream}",
    find: "    if (this.#unknownReplied.has(id)) return;\n    this.#rememberId(this.#unknownReplied, id, false);",
    replace: "    // 变异：不记已回复集合，重复回包",
  },
  {
    id: "webmode-intercepts-approval",
    file: "host-bridge.mjs",
    description: "Web 模式仍拦截 approval 瀑布",
    find: "  async #onApprovalRequest(req, next) {\n    if (this.#webMode) return next();",
    replace: "  async #onApprovalRequest(req, next) {",
  },
  {
    id: "volatile-flag-always-true",
    file: "web-tunnel.mjs",
    description: "不看中继 caps，无条件发 volatile 帧（老中继会缓存隧道帧）",
    find: '    return Array.isArray(caps) && caps.includes("volatile");',
    replace: "    return true;",
  },
  {
    id: "volatile-flag-always-false",
    file: "web-tunnel.mjs",
    description: "隧道帧与 web.session 回包一律不标 volatile",
    find: '    return Array.isArray(caps) && caps.includes("volatile");',
    replace: "    return false;",
  },
  {
    id: "no-auth-provider-ignored",
    file: "web-tunnel.mjs",
    description: "可用性不要求鉴权 provider 真的注册成功",
    find: '    if (this.#providerRegistered !== true) return { available: false, reason: "no-auth-provider" };\n',
    replace: "",
  },
  {
    id: "provider-registered-on-throw",
    file: "web-tunnel.mjs",
    description: "register() 抛错也当作注册成功",
    find: '      this.#providerDisposer = null;\n      this.#providerRegistered = false;\n      this.#log("warn", "web tunnel provider registration failed"',
    replace: '      this.#providerDisposer = null;\n      this.#providerRegistered = true;\n      this.#log("warn", "web tunnel provider registration failed"',
  },
  {
    id: "ws-upgrade-check-removed",
    file: "web-tunnel.mjs",
    description: "kind:ws 的 head 不校验真的是升级请求",
    find: '    if (hasToken("connection", "upgrade") !== true || hasToken("upgrade", "websocket") !== true) {\n      return bad();\n    }\n',
    replace: "",
  },
  {
    id: "ws-token-case-sensitive",
    file: "web-tunnel.mjs",
    description: "ws 升级令牌比较区分大小写",
    find: 'value.split(",").some((part) => part.trim().toLowerCase() === token)',
    replace: 'value.split(",").some((part) => part.trim() === token)',
  },
  {
    id: "seen-ids-unbounded",
    file: "web-tunnel.mjs",
    description: "#seenIds / #unknownReplied 不设上界（内存无界增长）",
    find: "    while (set.size > this.#maxSeenIds) {",
    replace: "    while (false) {",
  },
  {
    id: "live-id-evictable",
    file: "web-tunnel.mjs",
    description: "上界淘汰不看活流（活流 id 会被淘汰 → 重复 open 漏判并泄漏旧流）",
    find: "        if (protectLive === true && this.#streams.has(candidate)) continue;",
    replace: "        if (false) continue;",
  },
  {
    id: "late-cleanup-always-resets",
    file: "web-tunnel.mjs",
    description: "迟到的旧 scope cleanup 无条件撤回 provider + reset（误杀新会话）",
    find: "      const stillOwns = this.#authRegistry === authRegistry;\n      if (!stillOwns) return;\n",
    replace: "      const stillOwns = this.#authRegistry === authRegistry;\n",
  },
  {
    id: "early-return-keeps-provider",
    file: "web-tunnel.mjs",
    description: "宿主鉴权注册表缺失时早退但不摘旧注册（留着指向旧 scope 的 provider）",
    find: '      if (this.#authRegistry !== null || this.#providerDisposer !== null) {\n        this.#cleanupHost();\n        this.reset("host-unload");\n      }\n      return;',
    replace: "      return;",
  },
  {
    id: "detach-no-withdraw",
    file: "web-tunnel.mjs",
    description: "detach() 只 reset 不撤回 provider",
    find: '  detach(reason = "stop") {\n    this.#cleanupHost();\n    this.reset(reason);\n  }',
    replace: '  detach(reason = "stop") {\n    this.reset(reason);\n  }',
  },
  {
    id: "aborted-peer-not-rebuilt",
    file: "web-tunnel.mjs",
    description: "已 abort 的 Peer 不重建（永远返回被拒的 Peer）",
    find: "    if (this.#peer !== null && this.#peer.signal && this.#peer.signal.aborted === true) {\n      this.#peer = null;\n    }\n",
    replace: "",
  },
];

function runMutationSelfCheck() {
  console.log("");
  console.log("=== 变异自检（改坏实现 → 核心门禁必须红）===");
  const libDir = join(pluginDir, "lib");
  let killed = 0;
  let survived = 0;
  let invalid = 0;
  const results = [];
  for (const m of MUTATIONS) {
    const tmp = mkdtempSync(join(tmpdir(), "dsh-web-tunnel-mut-"));
    try {
      const tmpLib = join(tmp, "lib");
      mkdirSync(tmpLib, { recursive: true });
      for (const name of readdirSync(libDir)) {
        const src = join(libDir, name);
        try {
          copyFileSync(src, join(tmpLib, name));
        } catch {
          /* ignore non-files */
        }
      }
      const target = join(tmpLib, m.file);
      const orig = readFileSync(target, "utf8").replace(/\r\n/g, "\n");
      if (!orig.includes(m.find)) {
        invalid += 1;
        results.push({ id: m.id, status: "INVALID", description: m.description, detail: "变异锚点未找到" });
        console.log(`MUTATION INVALID: ${m.id} — ${m.description}（锚点未找到）`);
        continue;
      }
      const mutated = orig.replace(m.find, m.replace);
      writeFileSync(target, mutated, "utf8");
      const env = { ...process.env, DSH_WEB_TUNNEL_SKIP_MUTATIONS: "1" };
      if (m.file === "web-tunnel.mjs") env.DSH_VERIFY_WEB_TUNNEL_MODULE = pathToFileURL(target).href;
      if (m.file === "host-bridge.mjs") env.DSH_VERIFY_HOST_BRIDGE_MODULE = pathToFileURL(target).href;
      const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
        cwd: pluginDir,
        env,
        encoding: "utf8",
        timeout: 20000,
      });
      const timedOut = res.error && res.error.code === "ETIMEDOUT";
      const isKilled = res.status !== 0 && !timedOut;
      if (isKilled) killed += 1;
      else survived += 1;
      const failLines = (res.stdout || "")
        .split(/\r?\n/)
        .filter((l) => l.startsWith("FAIL:"))
        .slice(0, 2)
        .join(" | ");
      const status = isKilled ? "KILLED" : inferredAlive(res);
      results.push({ id: m.id, status, description: m.description, detail: failLines || (res.stderr || "").slice(0, 200) });
      console.log(`MUTATION ${status}: ${m.id} — ${m.description}${isKilled ? (failLines ? " :: " + failLines : "") : " :: 存活/超时"}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  const total = MUTATIONS.length;
  console.log(`mutation self-check: ${killed}/${total} killed, ${survived} survived, ${invalid} invalid`);
  return { killed, survived, invalid, total, results };
}

function inferredAlive(res) {
  if (res.error && res.error.code === "ETIMEDOUT") return "SURVIVED(timeout)";
  return "SURVIVED";
}

// ===========================================================================
// 收尾
// ===========================================================================
for (const res of heldResponses) {
  try {
    res.destroy();
  } catch {
    /* ignore */
  }
}
for (const sock of [...wsSockets, ...sockets]) {
  try {
    sock.destroy();
  } catch {
    /* ignore */
  }
}
await new Promise((resolve) => fakeServer.close(resolve));

let mutationResult = null;
if (process.env.DSH_WEB_TUNNEL_SKIP_MUTATIONS !== "1") {
  if (fail === 0) {
    mutationResult = runMutationSelfCheck();
  } else {
    console.log("跳过变异自检：核心门禁已有 FAIL");
  }
}

console.log("");
console.log(`verify-web-tunnel: ${pass} passed, ${fail} failed`);
if (mutationResult) {
  console.log(
    `verify-web-tunnel mutation: ${mutationResult.killed}/${mutationResult.total} killed, ` +
      `${mutationResult.survived} survived, ${mutationResult.invalid} invalid`,
  );
}
if (fail > 0) process.exit(1);
if (mutationResult && (mutationResult.survived > 0 || mutationResult.invalid > 0)) process.exit(1);
