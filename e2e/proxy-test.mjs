#!/usr/bin/env node
// Copyright (c) 2026 dukedsh.
// e2e/proxy-test.mjs — Phase 2 回环代理端到端用例（契约 §5.15.6）
//
// 拓扑：浏览器/测试 HTTP 客户端 → 回环代理（e2e/loopback-proxy.mjs）→ TunnelClient →
//       RelayLink → 临时中继 → 插件 WebTunnel → 假 DSH Web 监听器（tunnel-host-harness.mjs）。
// 不读真实配置、不碰用户 DSH、随机 channel；需要旧中继/401 时只用自建临时实例。
//
// 用法：node e2e/proxy-test.mjs
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import { randomBytes } from "node:crypto";
import { startTunnelHost, startLegacyRelay, sleep, waitFor, sha256, randomChannel } from "./tunnel-host-harness.mjs";
import { RelayLink } from "./link.mjs";
import { EpochStore, msg } from "./protocol.mjs";
import { decodeChunked, parseHttpResponse, buildWebTunnelHello, WEB_TUNNEL_CLIENT_FEATURE } from "./tunnel-client.mjs";
import {
  startLoopbackProxy,
  gateHttpRequest,
  rewriteProxyResponseHead,
  stepChunkedBody,
  initialChunkedBodyState,
} from "./loopback-proxy.mjs";

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond === true) {
    pass++;
    console.log("ok: " + label);
  } else {
    fail++;
    console.log(
      "FAIL: " +
        label +
        (detail === undefined ? "" : " — " + (typeof detail === "string" ? detail : JSON.stringify(detail))),
    );
  }
};

function httpRequest(url, { method = "GET", headers = {}, body, timeoutMs = 15000 } = {}) {
  const u = new URL(url);
  const h = { ...headers };
  if (body !== undefined && body !== null && h["Content-Length"] === undefined && h["content-length"] === undefined) {
    h["Content-Length"] = String(Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body)));
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            statusText: res.statusMessage,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("http timeout " + method + " " + u.pathname)));
    req.on("error", reject);
    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

/** 原始 TCP 请求（请求以 Connection: close + 半关闭发送；收集到服务端关闭为止）。 */
function rawRequest(port, raw, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks = [];
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(new Error("raw request timeout"));
    }, timeoutMs);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const rawBuf = Buffer.concat(chunks);
      resolve({ raw: rawBuf, text: rawBuf.toString("latin1") });
    };
    // 不再半关闭写端：保持浏览器连接打开直到拿到响应（Connection: close 由服务端收尾）。
    socket.on("connect", () => socket.write(raw));
    socket.on("data", (d) => chunks.push(d));
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** 原始 TCP 浏览器连接（可分段写入请求体、稍后读取响应）。 */
function rawClient(proxy) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxy.port, "127.0.0.1");
    const chunks = [];
    let closed = false;
    let settled = false;
    socket.on("data", (d) => chunks.push(d));
    socket.on("close", () => {
      closed = true;
    });
    socket.on("error", (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    socket.on("connect", () => {
      settled = true;
      resolve({
        socket,
        write: (buf) => socket.write(buf),
        end: () => socket.end(),
        raw: () => Buffer.concat(chunks),
        isClosed: () => closed,
        waitClosed: (ms = 8000) => waitFor(() => closed, ms, "raw client close"),
      });
    });
  });
}

function urlOf(proxy, rel = "/") {
  const p = rel.startsWith("/") ? rel.slice(1) : rel;
  return new URL("./" + p, proxy.url).href;
}

function rawHead(proxy, method, rel, extraHeaders = "") {
  const target = "/" + proxy.prefix + "/" + rel.replace(/^\/+/, "");
  return `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n${extraHeaders}\r\n`;
}

async function control(host, path, body) {
  const init = body === undefined ? { method: "GET" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(host.controlUrl + path, init);
  const json = await res.json();
  if (!res.ok) throw new Error(`control ${path} HTTP ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

function upgradeViaProxy(proxy, target = "/ws") {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxy.port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("ws upgrade timeout"));
    }, 8000);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      clearTimeout(timer);
      settled = true;
      socket.off("data", onData);
      const head = buf.subarray(0, sep + 4).toString("latin1");
      if (!head.startsWith("HTTP/1.1 101")) {
        socket.destroy();
        reject(new Error("ws upgrade failed: " + head.slice(0, 200)));
        return;
      }
      const state = { socket, head, buf: buf.subarray(sep + 4), closed: false };
      socket.on("close", () => {
        state.closed = true;
      });
      socket.on("data", (x) => {
        state.buf = Buffer.concat([state.buf, x]);
      });
      socket.on("error", () => {});
      resolve(state);
    };
    socket.on("data", onData);
    socket.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    socket.on("connect", () => {
      socket.write(
        `GET /${proxy.prefix}${target} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${proxy.port}\r\n` +
          "Connection: Upgrade\r\n" +
          "Upgrade: websocket\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`,
      );
    });
  });
}

// ---- 主流程 -----------------------------------------------------------------------------
let host = null;
let link = null;
let current = null; // {proxy, events, logs}
let legacy = null;
let legacyLink = null;
const clientSends = [];
const seenPrefixes = new Set();

async function freshProxy(opts = {}) {
  if (current !== null && current.proxy.stopped !== true) {
    await current.proxy.stop();
  }
  const logs = [];
  const proxy = await startLoopbackProxy({
    link,
    stallMs: 1000,
    maxQueue: 32,
    ...opts,
    log: (...args) => logs.push(args),
  });
  const events = { unavailable: [], reset: [], streamAbort: [] };
  const sent = [];
  proxy.on("unavailable", (e) => events.unavailable.push(e));
  proxy.on("reset", (e) => events.reset.push(e));
  proxy.on("stream-abort", (e) => events.streamAbort.push(e));
  // 测试钩子记录客户端实际发出的隧道帧类型/reason（不改变发送行为）。
  proxy._test.client.testHooks.onSend = (type, payload) => {
    sent.push({ type, ...(payload && typeof payload.reason === "string" ? { reason: payload.reason } : {}) });
  };
  current = { proxy, events, logs, sent };
  seenPrefixes.add(proxy.prefix);
  return current;
}

async function addRoute(def) {
  return control(host, "/route", def);
}

try {
  // 限额缩小窗口/块大小（仍是 web.session 返回的有效 limits），让大请求/停滞用例更快更稳；
  // 代理按 session.limits 动态取值，不写死契约默认值。
  host = await startTunnelHost({
    requireAuth: true,
    limits: { windowBytes: 65536, chunkBytes: 16384, maxInFlightBytes: 262144 },
  });
  link = new RelayLink({
    relayUrl: host.relayUrl,
    channel: host.channel,
    secret: host.secret,
    token: host.relayToken,
    role: "client",
    epochStore: new EpochStore(null),
    onMessage: () => {},
    onStatus: () => {},
    onPeer: () => {},
  });
  const origSend = link.send.bind(link);
  link.send = (m, urgent, volatile) => {
    clientSends.push({ type: m.type, volatile: volatile === true });
    return origSend(m, urgent, volatile);
  };

  let cur = await freshProxy();
  check("代理只监听 127.0.0.1 随机端口并生成随机前缀", cur.proxy.port > 0 && /^[A-Za-z0-9_-]{22,}$/.test(cur.proxy.prefix), cur.proxy.url);
  check("代理初始 web.session 已建立", cur.proxy._test.client.session !== null && cur.proxy.stats().activeStreams === 0, cur.proxy.stats());

  // ---- 纯函数导出自检（供 ArkTS/Kotlin 差分对拍，不改变代理行为）------------------------------
  {
    const hello = buildWebTunnelHello({ clientName: "diff", features: ["session-state-v1", "web-tunnel-v1"] });
    check(
      "hello features：自动并入 web-tunnel-v1 且去重保留其它 feature",
      WEB_TUNNEL_CLIENT_FEATURE === "web-tunnel-v1" &&
        JSON.stringify(hello.features) === JSON.stringify(["session-state-v1", "web-tunnel-v1"]),
      hello,
    );
    const gOk = gateHttpRequest("GET /PFX/ HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n\r\n", { port: 1234, prefix: "PFX" });
    const gBadTe = gateHttpRequest(
      "POST /PFX/x?secret=1 HTTP/1.1\r\nHost: 127.0.0.1:1234\r\nTransfer-Encoding: gzip\r\n\r\n",
      { port: 1234, prefix: "PFX" },
    );
    const gBadHead = gateHttpRequest("GET /PFX/y HTTP/1.1\r\nHost: 127.0.0.1:1234\r\nBad Header\r\n\r\n", {
      port: 1234,
      prefix: "PFX",
    });
    check(
      "纯函数 gateHttpRequest：ok / 坏 TE 400 / 畸形头 400（路径去 query）",
      gOk.ok === true &&
        gOk.strippedTarget === "/" &&
        gBadTe.ok === false &&
        gBadTe.status === 400 &&
        gBadTe.path === "/PFX/x" &&
        gBadHead.ok === false &&
        gBadHead.status === 400 &&
        gBadHead.path === "/PFX/y",
      { gOk, gBadTe, gBadHead },
    );
    const interimPure = rewriteProxyResponseHead(
      "HTTP/1.1 103 Early Hints\r\nSet-Cookie: a=1\r\nLocation: http://127.0.0.1:99/landing?x=1\r\nLink: </a.js>; rel=preload\r\n\r\n",
      { sessionOrigin: "http://127.0.0.1:99", proxyPort: 5555, prefix: "PFX", method: "GET", interim: true },
    );
    check(
      "纯函数 rewriteProxyResponseHead：1xx 剥 cookie + 改写 Location + 不补 Connection",
      interimPure.ok === true &&
        !/set-cookie/i.test(interimPure.text) &&
        interimPure.text.includes("Location: http://127.0.0.1:5555/PFX/landing?x=1") &&
        interimPure.text.includes("Link: </a.js>; rel=preload") &&
        !/connection:/i.test(interimPure.text),
      interimPure.text,
    );
    const chunkRaw = Buffer.from("5;ext=1\r\nhello\r\n5\r\nworld\r\n0\r\nX-Trailer: yes\r\n\r\n", "latin1");
    let cState = initialChunkedBodyState();
    let cOut = Buffer.alloc(0);
    let cDone = false;
    for (let i = 0; i < 64 && !cDone; i++) {
      const step = stepChunkedBody(cState, chunkRaw.subarray(cOut.length === 0 ? 0 : cOut.length));
      cState = step.state;
      if (step.piece) cOut = Buffer.concat([cOut, step.piece]);
      cDone = step.complete;
      if (step.consumed === 0 && !step.complete) break;
    }
    check(
      "纯函数 stepChunkedBody：保留原始 chunk 分帧直至完成",
      cDone && cState.state === "done" && cOut.equals(chunkRaw),
      { done: cDone, state: cState, bytes: cOut.length },
    );
  }

  // ---- ① gate：无前缀 / Host 不符 / CONNECT / `//` -----------------------------------------
  {
    const proxy = cur.proxy;
    const receivedBefore = host.web.received.length;
    const noPrefix = await httpRequest(`http://127.0.0.1:${proxy.port}/`);
    check("gate：无前缀 → 404", noPrefix.status === 404, noPrefix.status);
    const wrongHost = await httpRequest(proxy.url, { headers: { Host: "evil.example" } });
    check("gate：Host 不符 → 404", wrongHost.status === 404, wrongHost.status);
    const connectRaw = await rawRequest(
      proxy.port,
      `CONNECT 127.0.0.1:${proxy.port} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n\r\n`,
    );
    check("gate：CONNECT → 404", connectRaw.text.startsWith("HTTP/1.1 404"), connectRaw.text.slice(0, 40));
    const noPrefixQuery = await httpRequest(`http://127.0.0.1:${proxy.port}/foo?secret=QUERY_MARKER_123`);
    check("gate：带 query 的无前缀请求 → 404", noPrefixQuery.status === 404, noPrefixQuery.status);
    check("gate：被拒请求一个字节都没转发给宿主", host.web.received.length === receivedBefore, host.web.received.length - receivedBefore);

    const gateStats = proxy.stats();
    check("gate：stats.gateRejected 递增", gateStats.gateRejected >= 4, gateStats.gateRejected);
    check(
      "gate：stats.gateRejectedPaths 记录路径前缀且不含 query",
      gateStats.gateRejectedPaths.includes("/") &&
        gateStats.gateRejectedPaths.includes("/foo") &&
        !JSON.stringify(gateStats).includes("QUERY_MARKER_123"),
      gateStats.gateRejectedPaths,
    );
    check("gate：stats 不含 bearer / 头原文", !JSON.stringify(gateStats).includes("x-test-secret") && !JSON.stringify(gateStats).includes("auth\":\""), Object.keys(gateStats));

    // 环形缓冲：最多 16 条、去重、只记 `?` 之前的路径；绝不泄漏 query。
    const receivedBeforeRing = host.web.received.length;
    for (let i = 0; i < 18; i++) {
      const rr = await httpRequest(`http://127.0.0.1:${proxy.port}/ring-${i}?q=GATE_SECRET_${i}`);
      if (rr.status !== 404) throw new Error("ring gate request not 404: " + rr.status);
    }
    const ringStats = proxy.stats();
    check(
      "gate：gateRejectedPaths 为最多 16 条去重环形缓冲（只到 ? 之前）",
      ringStats.gateRejectedPaths.length <= 16 &&
        ringStats.gateRejectedPaths.length === 16 &&
        ringStats.gateRejectedPaths.includes("/ring-17") &&
        !ringStats.gateRejectedPaths.includes("/ring-0") &&
        ringStats.gateRejectedPaths.every((p) => typeof p === "string" && !p.includes("?") && !p.includes("GATE_SECRET_")),
      ringStats.gateRejectedPaths,
    );
    await httpRequest(`http://127.0.0.1:${proxy.port}/ring-17?second=1`);
    check(
      "gate：重复被拒路径不重复入缓冲",
      proxy.stats().gateRejectedPaths.length === 16 && proxy.stats().gateRejectedPaths.includes("/ring-17"),
      proxy.stats().gateRejectedPaths,
    );
    check("gate：环形缓冲中的请求仍零转发", host.web.received.length === receivedBeforeRing);

    const ok = await httpRequest(proxy.url);
    check("gate：正确前缀 → 200", ok.status === 200 && ok.body.toString("utf8").includes('id="root"'), ok.status);
    check("gate：正确前缀的请求已到宿主", host.web.received.length === receivedBefore + 1, host.web.received.length - receivedBefore);
    const absRaw = await rawRequest(
      proxy.port,
      `GET ${proxy.url}?abs=1 HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n\r\n`,
    );
    check("gate：绝对形式先归一化 → 200", absRaw.text.startsWith("HTTP/1.1 200"), absRaw.text.slice(0, 50));
    const doubleSlash = await rawRequest(
      proxy.port,
      `GET //127.0.0.1:${proxy.port}/${proxy.prefix}/ HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n\r\n`,
    );
    check("gate：`//` 开头 → 404", doubleSlash.text.startsWith("HTTP/1.1 404"), doubleSlash.text.slice(0, 40));

    // §5.15.6 新口径：/<prefix>（无尾斜杠）视为 /，应 200 且上游收到 GET /。
    const receivedBeforeNoSlash = host.web.received.length;
    const noSlash = await httpRequest(`http://127.0.0.1:${proxy.port}/${proxy.prefix}`);
    const upNoSlash = host.web.received[receivedBeforeNoSlash];
    check(
      "gate：/<prefix>（无尾斜杠）→ 200 且上游收到 GET /",
      noSlash.status === 200 &&
        noSlash.body.toString("utf8").includes('id="root"') &&
        upNoSlash?.method === "GET" &&
        upNoSlash?.url === "/",
      { status: noSlash.status, upstream: upNoSlash ? `${upNoSlash.method} ${upNoSlash.url}` : "(none)" },
    );

    // §5.15.6 补订：门禁状态码统一（400/404 全部 gateRejected + 记路径、零转发）。
    const receivedBeforeStrictGate = host.web.received.length;
    const gateBeforeStrict = proxy.stats().gateRejected;
    const connectLower = await rawRequest(
      proxy.port,
      `connect 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n\r\n`,
    );
    const badTe = await rawRequest(
      proxy.port,
      `POST /${proxy.prefix}/te-bad?token=TE_QUERY_SECRET HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n` +
        "Transfer-Encoding: gzip\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    const badHead = await rawRequest(
      proxy.port,
      `GET /${proxy.prefix}/bad-head?token=BAD_QUERY_SECRET HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n` +
        "Bad Header\r\nConnection: close\r\n\r\n",
    );
    const absDouble = await rawRequest(
      proxy.port,
      `GET http://127.0.0.1:${proxy.port}//evil HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n\r\n`,
    );
    const strictStats = proxy.stats();
    check(
      "gate：CONNECT 大小写不敏感 → 404、计数并记拒绝路径",
      connectLower.text.startsWith("HTTP/1.1 404") &&
        strictStats.gateRejected === gateBeforeStrict + 4 &&
        strictStats.gateRejectedPaths.includes("127.0.0.1:443"),
      { status: connectLower.text.slice(0, 24), rejected: strictStats.gateRejected - gateBeforeStrict, paths: strictStats.gateRejectedPaths },
    );
    check(
      "gate：非 chunked Transfer-Encoding → 400、计数并记路径（不含 query）",
      badTe.text.startsWith("HTTP/1.1 400") &&
        strictStats.gateRejectedPaths.includes(`/${proxy.prefix}/te-bad`) &&
        !JSON.stringify(strictStats).includes("TE_QUERY_SECRET"),
      { status: badTe.text.slice(0, 24), paths: strictStats.gateRejectedPaths },
    );
    check(
      "gate：畸形请求头 → 400、计数并记路径（不含 query）",
      badHead.text.startsWith("HTTP/1.1 400") &&
        strictStats.gateRejectedPaths.includes(`/${proxy.prefix}/bad-head`) &&
        !JSON.stringify(strictStats).includes("BAD_QUERY_SECRET"),
      { status: badHead.text.slice(0, 24), paths: strictStats.gateRejectedPaths },
    );
    check(
      "gate：绝对形式归一化后的 `//` 路径 → 404 并记路径",
      absDouble.text.startsWith("HTTP/1.1 404") && strictStats.gateRejectedPaths.includes("//evil"),
      { status: absDouble.text.slice(0, 24), paths: strictStats.gateRejectedPaths },
    );
    check("gate：新状态码拒绝均零转发", host.web.received.length === receivedBeforeStrictGate, host.web.received.length - receivedBeforeStrictGate);
  }

  // ---- ② 全链路：index → 相对资源 → combo → POST /api RPC → WS 回声 -----------------------
  {
    const proxy = cur.proxy;
    const index = await httpRequest(proxy.url);
    const indexText = index.body.toString("utf8");
    check("全链路：index 200 且含 <base href=\"./\">", index.status === 200 && indexText.includes('<base href="./">'), index.status);
    check("全链路：index 引用相对 ./assets/app.js 与 ./plugins/??combo", indexText.includes("./assets/app.js") && indexText.includes("./plugins/??combo"));

    const assetUrl = new URL("./assets/app.js", proxy.url).href;
    const asset = await httpRequest(assetUrl);
    check("全链路：相对资源 ./assets/app.js → 200 JS", asset.status === 200 && asset.body.toString("utf8").includes("__HARNESS_ASSET__"), `${asset.status} ${asset.body.length}`);

    // HTTP/1.1 keep-alive：同一条浏览器连接上复用两次请求（每个请求各一条独立隧道流）。
    {
      const ka = net.connect(proxy.port, "127.0.0.1");
      let kaBuf = Buffer.alloc(0);
      let kaClosed = false;
      ka.on("data", (d) => {
        kaBuf = Buffer.concat([kaBuf, d]);
      });
      ka.on("close", () => {
        kaClosed = true;
      });
      await new Promise((r) => ka.on("connect", r));
      const kaReq = (connValue) =>
        `GET /${proxy.prefix}/assets/app.js HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: ${connValue}\r\n\r\n`;
      ka.write(kaReq("keep-alive"));
      await waitFor(() => kaBuf.toString("latin1").includes("__HARNESS_ASSET__"), 4000, "keep-alive first response");
      const firstLen = kaBuf.length;
      ka.write(kaReq("close"));
      await waitFor(() => kaClosed === true, 4000, "keep-alive second response close");
      const kaText = kaBuf.toString("latin1");
      check(
        "全链路：浏览器侧 HTTP/1.1 keep-alive 复用（同连接两个请求均 200）",
        firstLen > 0 && (kaText.match(/HTTP\/1\.1 200/g) ?? []).length === 2 && (kaText.match(/__HARNESS_ASSET__/g) ?? []).length === 2,
        { firstLen, total: kaBuf.length, responses: (kaText.match(/HTTP\/1\.1 200/g) ?? []).length },
      );
    }

    // chunked 请求体：原始 chunk 扩展/CRLF/trailer 逐字节保留（不重新分帧）。
    {
      const chunkReqBody = "chunked-request-body-PRESERVE-RAW-FRAMES";
      const firstPart = chunkReqBody.slice(0, 5);
      const restPart = chunkReqBody.slice(5);
      const rawChunkedRequest =
        `POST /${proxy.prefix}/echo HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${proxy.port}\r\n` +
        "Transfer-Encoding: chunked\r\n" +
        "Content-Type: text/plain\r\n" +
        "Connection: close\r\n\r\n" +
        `5;ext=1\r\n${firstPart}\r\n` +
        `${restPart.length.toString(16)}\r\n${restPart}\r\n` +
        "0\r\nX-Trailer: yes\r\n\r\n";
      const chunkReqRaw = await rawRequest(proxy.port, rawChunkedRequest);
      let chunkEcho = null;
      let echoJson = null;
      try {
        chunkEcho = parseHttpResponse(chunkReqRaw.raw);
        echoJson = JSON.parse(chunkEcho.body.toString("utf8"));
      } catch {
        /* ignore */
      }
      check(
        "全链路：chunked 请求体原样流式转发（含扩展/trailer），上游收到完整字节",
        chunkEcho?.status === 200 &&
          echoJson?.headers["transfer-encoding"] === "chunked" &&
          echoJson?.bodySha256 === sha256(Buffer.from(chunkReqBody)) &&
          echoJson?.method === "POST" &&
          echoJson?.url === "/echo",
        echoJson ? { te: echoJson.headers["transfer-encoding"], sha: echoJson.bodySha256, bytes: echoJson.bodyBytes } : chunkReqRaw.text.slice(0, 120),
      );
    }

    const comboUrl = new URL("./plugins/??combo", proxy.url).href;
    const combo = await httpRequest(comboUrl, { timeoutMs: 20000 });
    check(
      "全链路：combo 载荷完整（chunked 大响应）",
      combo.status === 200 && combo.body.length > 150000 && combo.body.toString("utf8").includes("__HARNESS_COMBO_CHUNK__"),
      `${combo.status} ${combo.body.length} ${combo.headers["transfer-encoding"]}`,
    );
    check("全链路：combo 保留 Transfer-Encoding: chunked", /chunked/i.test(combo.headers["transfer-encoding"] ?? ""), combo.headers["transfer-encoding"]);

    const rpcPayload = {
      type: "client-request",
      rpcId: "proxy-rpc-1",
      method: "session/list",
      payload: { args: { _request: {} } },
    };
    const rpc = await httpRequest(new URL("./api/session/list", proxy.url).href, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(rpcPayload),
    });
    let rpcJson = null;
    try {
      rpcJson = JSON.parse(rpc.body.toString("utf8"));
    } catch {
      /* ignore */
    }
    check(
      "全链路：POST /api/session/list → server-response rpcId 对齐/result.ok",
      rpc.status === 200 && rpcJson?.type === "server-response" && rpcJson?.rpcId === "proxy-rpc-1" && rpcJson?.result?.ok === true,
      rpc.body.subarray(0, 200).toString(),
    );
    const apiEntry = [...host.web.received].reverse().find((e) => e.url === "/api/session/list");
    check(
      "全链路：RPC 请求体完整、Host 被插件改写、bearer 由插件注入",
      apiEntry?.headers.host === `127.0.0.1:${host.web.port}` &&
        apiEntry?.headers["x-dsh-pocket-auth"] !== undefined &&
        apiEntry?.body.equals(Buffer.from(JSON.stringify(rpcPayload))),
      apiEntry?.headers,
    );

    check(
      "http 流：正常 HTTP 请求路径从不发 tunnel.eof（§5.15.2 补订）",
      cur.sent.filter((e) => e.type === "tunnel.eof").length === 0,
      cur.sent.filter((e) => e.type === "tunnel.eof"),
    );

    const wsBefore = host.web.received.length;
    const ws = await upgradeViaProxy(proxy, "/ws");
    check("全链路：WS Upgrade → 101", ws.head.startsWith("HTTP/1.1 101"), ws.head.slice(0, 60));
    const wsBytes = randomBytes(4096);
    ws.socket.write(Buffer.concat([Buffer.from("ws-hello-through-proxy"), wsBytes]));
    const expectedWs = Buffer.concat([Buffer.from("ws-hello-through-proxy"), wsBytes]);
    await waitFor(() => ws.buf.length >= expectedWs.length, 8000, "ws echo through proxy");
    check("全链路：WS 双向原始字节直穿（含二进制）", ws.buf.subarray(0, expectedWs.length).equals(expectedWs), ws.buf.length);
    const wsEntry = host.web.received.slice(wsBefore).find((e) => e.upgraded === true);
    check(
      "全链路：WS 上游保留升级头并被鉴权放行",
      wsEntry?.headers.upgrade === "websocket" && /upgrade/i.test(wsEntry?.headers.connection ?? "") && wsEntry?.principal?.kind === "owner",
      wsEntry?.headers,
    );
    const wsNoHeaders = ws.head;
    ws.socket.destroy();
    await waitFor(() => proxy.stats().activeStreams === 0, 5000, "ws released");
    await waitFor(() => host.tunnel.status().streams === 0, 5000, "host ws released");
    check("全链路：WS 关闭后代理与宿主都回收流", proxy.stats().activeStreams === 0 && host.tunnel.status().streams === 0);
    check("全链路：101 响应头按原样直穿", !/set-cookie/i.test(wsNoHeaders), wsNoHeaders.slice(0, 200));
    check(
      "ws 流：浏览器关闭 → 客户端发 tunnel.eof 半关闭（§5.15.2 补订）",
      cur.sent.filter((e) => e.type === "tunnel.eof").length === 1 &&
        !cur.sent.some((e) => e.type === "tunnel.abort" && e.reason === "client-abort"),
      cur.sent.filter((e) => e.type === "tunnel.eof" || e.type === "tunnel.abort"),
    );

    // §5.15.2 补订：http 流在浏览器连接关闭时只能 abort(client-abort)，绝不能发 tunnel.eof。
    {
      const holdSock = net.connect(proxy.port, "127.0.0.1");
      holdSock.on("error", () => {});
      await new Promise((r) => holdSock.on("connect", r));
      holdSock.write(
        `GET /${proxy.prefix}/hold HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: keep-alive\r\n\r\n`,
      );
      await waitFor(() => proxy.stats().activeStreams === 1, 3000, "http hold active before browser close");
      const sentBeforeClose = cur.sent.length;
      holdSock.destroy();
      await waitFor(() => proxy.stats().activeStreams === 0, 4000, "http hold released after browser close");
      const afterClose = cur.sent.slice(sentBeforeClose);
      check(
        "http 流：浏览器连接关闭 → tunnel.abort(client-abort)，绝不发 tunnel.eof",
        afterClose.some((e) => e.type === "tunnel.abort" && e.reason === "client-abort") &&
          !afterClose.some((e) => e.type === "tunnel.eof"),
        afterClose,
      );
      await waitFor(() => host.tunnel.status().streams === 0, 4000, "host hold released");
    }

    const reqs = await control(host, "/requests");
    const bearer = proxy._test.client.session.auth;
    check(
      "控制面：/requests 是列表且 bearer 脱敏为 authPresent/[redacted]",
      Array.isArray(reqs) &&
        reqs.some((e) => e.target === "/api/session/list" && e.authPresent === true) &&
        reqs.every((e) => e.headers["x-dsh-pocket-auth"] === undefined || e.headers["x-dsh-pocket-auth"] === "[redacted]") &&
        !JSON.stringify(reqs).includes(bearer),
      reqs[reqs.length - 1],
    );
    const stats = await control(host, "/stats");
    check("控制面：/stats 安全可用且 relayCaps 含 volatile", stats.relayCaps.includes("volatile") && stats.requests === host.web.received.length && !JSON.stringify(stats).includes(bearer));
  }

  // ---- ③ 响应头三处改动：删 Set-Cookie / 改 Location / 保留 CL·TE·CE -------------------------
  {
    const proxy = cur.proxy;
    await addRoute({
      method: "GET",
      path: "/hdr/cookies",
      status: 200,
      headers: {
        "Content-Type": "text/plain",
        "Set-Cookie": ["a=1; Path=/; HttpOnly", "b=2; Path=/"],
        "Set-Cookie2": "c=3; Path=/",
        "X-Mixed-Case": "KeEp-VaLue",
      },
      body: "cookie-body",
    });
    const rawCookies = await rawRequest(proxy.port, rawHead(proxy, "GET", "hdr/cookies"));
    check("响应头：Set-Cookie / Set-Cookie2 全部被剥离", !/set-cookie2?:/i.test(rawCookies.text) && rawCookies.text.includes("cookie-body"), rawCookies.text.slice(0, 250));
    check("响应头：其余头逐字保留（含大小写）", rawCookies.text.includes("X-Mixed-Case: KeEp-VaLue"), rawCookies.text.slice(0, 400));

    const landingTarget = `${host.origin}/landing?x=1`;
    await addRoute({ method: "GET", path: "/redir", status: 302, headers: { Location: landingTarget }, body: "" });
    await addRoute({ method: "GET", path: "/landing", status: 200, headers: { "Content-Type": "text/plain" }, body: "landed" });
    const redir = await httpRequest(urlOf(proxy, "/redir"));
    const expectedLocation = `http://127.0.0.1:${proxy.port}/${proxy.prefix}/landing?x=1`;
    check("Location：指向 session.origin 的绝对地址改写成代理前缀 URL", redir.status === 302 && redir.headers.location === expectedLocation, `${redir.status} ${redir.headers.location}`);
    const followed = await httpRequest(redir.headers.location);
    check("Location：浏览器跟随后拿到目标页", followed.status === 200 && followed.body.toString("utf8") === "landed", `${followed.status} ${followed.body.toString()}`);
    await addRoute({ method: "GET", path: "/redir-out", status: 302, headers: { Location: "https://example.invalid/elsewhere" }, body: "" });
    const redirOut = await httpRequest(urlOf(proxy, "/redir-out"));
    check("Location：非 session.origin 的绝对地址保持不变", redirOut.headers.location === "https://example.invalid/elsewhere", redirOut.headers.location);

    const plainGzip = "gzip-preserved-body-".repeat(2000);
    const gz = zlib.gzipSync(Buffer.from(plainGzip, "utf8"));
    await addRoute({
      method: "GET",
      path: "/gzip",
      status: 200,
      headers: { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip", "Content-Length": String(gz.length) },
      bodyBase64: gz.toString("base64"),
    });
    const gzipRes = await httpRequest(urlOf(proxy, "/gzip"));
    check(
      "响应头：gzip 的 Content-Encoding / Content-Length 与 gzip 字节原样保留",
      gzipRes.status === 200 &&
        gzipRes.headers["content-encoding"] === "gzip" &&
        gzipRes.headers["content-length"] === String(gz.length) &&
        gzipRes.body.equals(gz),
      `${gzipRes.headers["content-encoding"]} ${gzipRes.headers["content-length"]} ${gzipRes.body.length} vs ${gz.length}`,
    );
    const gzipRaw = await rawRequest(proxy.port, rawHead(proxy, "GET", "gzip"));
    const gzHead = gzipRaw.raw.subarray(0, gzipRaw.raw.indexOf("\r\n\r\n"));
    const gzHeadText = gzHead.toString("latin1");
    check(
      "响应头：gzip 响应头逐字（Content-Encoding: gzip / Content-Length: N）",
      gzHeadText.includes("Content-Encoding: gzip") && gzHeadText.includes(`Content-Length: ${gz.length}`),
      gzHeadText.slice(0, 300),
    );

    const chunkBody = Buffer.from(("chunk-segment-" + "C".repeat(1000) + "\n").repeat(180), "utf8");
    await addRoute({
      method: "GET",
      path: "/chunked",
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      bodyBase64: chunkBody.toString("base64"),
      chunked: true,
      chunkSize: 4096,
    });
    const chunkRes = await httpRequest(urlOf(proxy, "/chunked"));
    check(
      "响应头：chunked 响应体完整且 Transfer-Encoding 原样保留",
      chunkRes.status === 200 &&
        /chunked/i.test(chunkRes.headers["transfer-encoding"] ?? "") &&
        chunkRes.headers["content-length"] === undefined &&
        chunkRes.body.equals(chunkBody),
      `${chunkRes.status} ${chunkRes.headers["transfer-encoding"]} ${chunkRes.body.length} vs ${chunkBody.length}`,
    );
    const chunkRaw = await rawRequest(proxy.port, rawHead(proxy, "GET", "chunked"));
    const sep = chunkRaw.raw.indexOf("\r\n\r\n");
    const rawHeadText = chunkRaw.raw.subarray(0, sep + 4).toString("latin1");
    const rawBody = chunkRaw.raw.subarray(sep + 4);
    check(
      "响应体：chunked 分帧未被代理重写（原始 chunk 帧可正确解码）",
      /Transfer-Encoding:\s*chunked/i.test(rawHeadText) &&
        rawBody.length > chunkBody.length &&
        decodeChunked(rawBody).equals(chunkBody),
      `${rawBody.length} vs ${chunkBody.length}`,
    );
    await addRoute({
      method: "GET",
      path: "/unframed",
      rawResponse: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Raw: yes\r\n\r\nunframed-body",
    });
    const unframed = await httpRequest(urlOf(proxy, "/unframed"));
    check(
      "响应头兜底：无 CL 无 TE 且非 HEAD → 补 Connection: close 并在 eof 后关闭",
      unframed.status === 200 && unframed.headers.connection === "close" && unframed.body.toString("utf8") === "unframed-body",
      `${unframed.status} ${unframed.headers.connection} ${unframed.body.toString()}`,
    );
    const unframedRaw = await rawRequest(proxy.port, rawHead(proxy, "GET", "unframed"));
    check("响应头兜底：原始响应头含 Connection: close", /Connection:\s*close/i.test(unframedRaw.text.split("\r\n\r\n")[0]), unframedRaw.text.slice(0, 200));

    await addRoute({ method: "HEAD", path: "/head-unframed", rawResponse: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Head: yes\r\n\r\n" });
    const headSock = net.connect(proxy.port, "127.0.0.1");
    let headBuf = Buffer.alloc(0);
    headSock.on("data", (d) => {
      headBuf = Buffer.concat([headBuf, d]);
    });
    await new Promise((r) => headSock.on("connect", r));
    headSock.write(
      `HEAD /${proxy.prefix}/head-unframed HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: keep-alive\r\n\r\n`,
    );
    await waitFor(() => headBuf.includes("\r\n\r\n"), 4000, "HEAD response");
    const headText = headBuf.subarray(0, headBuf.indexOf("\r\n\r\n") + 4).toString("latin1");
    check("响应头兜底：HEAD 响应不补 Connection: close", headText.startsWith("HTTP/1.1 200") && !/connection:\s*close/i.test(headText), headText);
    headSock.destroy();
    await sleep(50);

    // §5.15.6 补订：1xx interim 同样剥 Set-Cookie/Set-Cookie2、改写同 origin 绝对 Location。
    const origin103 = `${host.origin}/landing?from=103`;
    await addRoute({
      method: "GET",
      path: "/interim",
      rawResponse:
        "HTTP/1.1 103 Early Hints\r\n" +
        "Link: </assets/app.js>; rel=preload\r\n" +
        "Set-Cookie: a=1\r\n" +
        "Set-Cookie2: b=2\r\n" +
        `Location: ${origin103}\r\n` +
        "X-Interim-Keep: yes\r\n\r\n" +
        "HTTP/1.1 200 OK\r\n" +
        "Content-Type: text/plain\r\n" +
        "Content-Length: 2\r\n" +
        "Set-Cookie: final=1\r\n\r\n" +
        "ok",
    });
    const interimRaw = await rawRequest(proxy.port, rawHead(proxy, "GET", "interim"));
    const sep103 = interimRaw.raw.indexOf("\r\n\r\n");
    const head103 = interimRaw.raw.subarray(0, sep103 + 4).toString("latin1");
    const tail103 = interimRaw.raw.subarray(sep103 + 4).toString("latin1");
    const expected103Loc = `Location: http://127.0.0.1:${proxy.port}/${proxy.prefix}/landing?from=103`;
    check(
      "1xx interim：也剥 Set-Cookie/Set-Cookie2 并改写 Location（其余原样、不补 Connection: close）",
      head103.startsWith("HTTP/1.1 103") &&
        !/set-cookie2?:/i.test(head103) &&
        head103.includes(expected103Loc) &&
        head103.includes("Link: </assets/app.js>; rel=preload") &&
        head103.includes("X-Interim-Keep: yes") &&
        !/connection:/i.test(head103),
      head103,
    );
    check(
      "1xx interim：随后终态响应仍正常送达（终态 Set-Cookie 也剥、body 完整）",
      tail103.startsWith("HTTP/1.1 200 OK") &&
        !/set-cookie2?:/i.test(tail103.split("\r\n\r\n")[0]) &&
        tail103.endsWith("ok"),
      tail103,
    );
  }

  // ---- ④ 401 重放 / rotate-auth / 连续 401 --------------------------------------------------
  {
    const proxy = cur.proxy;
    await addRoute({ method: "GET", path: "/auth-ok", status: 200, headers: { "Content-Type": "text/plain" }, body: "auth-ok" });
    await addRoute({ method: "GET", path: "/after-rotate", status: 200, headers: { "Content-Type": "text/plain" }, body: "rotate-ok" });
    await addRoute({ method: "GET", path: "/always401", status: 200, headers: { "Content-Type": "text/plain" }, body: "never" });

    const before = proxy.stats();
    await control(host, "/fail-next", { status: 401, count: 1, pathPrefix: "/auth-ok" });
    const authOk = await httpRequest(urlOf(proxy, "/auth-ok"));
    const after = proxy.stats();
    check("401：fail-next 一次 401 → 重开会话重放 → 最终 200", authOk.status === 200 && authOk.body.toString("utf8") === "auth-ok", `${authOk.status} ${authOk.body.toString()}`);
    check("401：重新 web.session 恰一次", after.reauth === before.reauth + 1 && after.reauthOk === before.reauthOk + 1, JSON.stringify({ before, after }));
    const authEntries = host.web.received.filter((e) => e.url === "/auth-ok");
    check("401：宿主看到 401 注入与重放后的真实请求", authEntries.length === 2 && authEntries[0].failedNext === 401 && authEntries[1].principal?.kind === "owner", authEntries.map((e) => ({ f: e.failedNext, p: e.principal?.kind })));
    const again = await httpRequest(urlOf(proxy, "/auth-ok"));
    check("401：重放成功后代理保持可用", again.status === 200 && proxy.stats().reauth === after.reauth, again.status);

    const replayRpc = {
      type: "client-request",
      rpcId: "proxy-rpc-replay-1",
      method: "session/list",
      payload: { args: { _request: {}, marker: "replay-body-marker" } },
    };
    const replayRpcBody = JSON.stringify(replayRpc);
    const beforePostReplay = proxy.stats();
    await control(host, "/fail-next", { status: 401, count: 1, pathPrefix: "/api/session/list" });
    const postReplayRes = await httpRequest(urlOf(proxy, "api/session/list"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: replayRpcBody,
    });
    let postReplayJson = null;
    try {
      postReplayJson = JSON.parse(postReplayRes.body.toString("utf8"));
    } catch {
      /* ignore */
    }
    check(
      "401：POST 重放保持请求体/rpcId/args 完整",
      postReplayRes.status === 200 &&
        postReplayJson?.rpcId === "proxy-rpc-replay-1" &&
        postReplayJson?.result?.value?.args?.marker === "replay-body-marker" &&
        proxy.stats().reauth === beforePostReplay.reauth + 1,
      postReplayRes.body.subarray(0, 200).toString(),
    );

    const beforeWsReauth = proxy.stats();
    await control(host, "/fail-next", { status: 401, count: 1, pathPrefix: "/ws" });
    const wsReauth = await upgradeViaProxy(proxy, "/ws");
    wsReauth.socket.write("ws-after-401-replay");
    await waitFor(() => wsReauth.buf.toString("utf8").includes("ws-after-401-replay"), 5000, "ws replay echo");
    check(
      "401：WS 升级请求也重开会话一次并重放成功（101 + 回声）",
      wsReauth.head.startsWith("HTTP/1.1 101") &&
        wsReauth.buf.toString("utf8").includes("ws-after-401-replay") &&
        proxy.stats().reauth === beforeWsReauth.reauth + 1 &&
        proxy.stats().reauthOk === beforeWsReauth.reauthOk + 1,
      `${wsReauth.head.slice(0, 40)} reauth=${proxy.stats().reauth - beforeWsReauth.reauth}`,
    );
    wsReauth.socket.destroy();
    await waitFor(() => proxy.stats().activeWs === 0, 4000, "ws replay released");

    const oldAuth = proxy._test.client.session.auth;
    const beforeRotate = proxy.stats();
    await control(host, "/rotate-auth", {});
    const oldBearerDirect = await httpRequest(host.origin + "/assets/app.js", { headers: { "X-DSH-Pocket-Auth": oldAuth } });
    check("rotate-auth：旧 bearer 被插件 provider 拒为 401", oldBearerDirect.status === 401, oldBearerDirect.status);
    const afterRotate = await httpRequest(urlOf(proxy, "/after-rotate"));
    const afterRotateStats = proxy.stats();
    check("rotate-auth：代理重开会话并重放 → 200", afterRotate.status === 200 && afterRotate.body.toString("utf8") === "rotate-ok", `${afterRotate.status} ${afterRotate.body.toString()}`);
    check(
      "rotate-auth：重新 web.session 恰一次且 bearer 已轮换",
      afterRotateStats.reauth === beforeRotate.reauth + 1 &&
        afterRotateStats.reauthOk === beforeRotate.reauthOk + 1 &&
        proxy._test.client.session?.auth !== oldAuth,
      `${afterRotateStats.reauth} ${proxy._test.client.session?.auth === oldAuth}`,
    );

    // 连续 401：同时扣着一条 hold 流，验证全部流被拆、代理停用并回落。
    const holdP = httpRequest(urlOf(proxy, "/hold"), { timeoutMs: 8000 });
    holdP.catch(() => {});
    await waitFor(() => proxy.stats().activeStreams >= 1, 3000, "hold active before unauthorized");
    await control(host, "/fail-next", { status: 401, count: 2, pathPrefix: "/always401" });
    const alwaysP = httpRequest(urlOf(proxy, "/always401"), { timeoutMs: 8000 });
    const [alwaysRes, holdRes] = await Promise.allSettled([alwaysP, holdP]);
    await waitFor(() => cur.events.unavailable.length >= 1, 4000, "unavailable unauthorized");
    await waitFor(() => proxy.stopped === true, 3000, "proxy stopped after unauthorized");
    check("连续 401：unavailable{reason:'unauthorized'}", cur.events.unavailable.some((e) => e.reason === "unauthorized"), cur.events.unavailable);
    check("连续 401：代理停用且全部流被拆", proxy.stopped === true && proxy.stats().activeStreams === 0, proxy.stats());
    check(
      "连续 401：触发请求收到失败（非 200），并存的 hold 请求被断开",
      (alwaysRes.status === "fulfilled" ? alwaysRes.value.status === 502 : true) && holdRes.status === "rejected",
      { always: alwaysRes.status === "fulfilled" ? alwaysRes.value.status : String(alwaysRes.reason), hold: holdRes.status },
    );
    let afterStopFailed = false;
    try {
      await httpRequest(proxy.url, { timeoutMs: 1200 });
    } catch {
      afterStopFailed = true;
    }
    check("连续 401：停代理后后续请求连接失败", afterStopFailed);
    await waitFor(() => host.tunnel.status().streams === 0, 4000, "host streams cleared after unauthorized");
  }

  // ---- ④b 401/unknown-stream 中途到达（请求体未收完）+ 256KiB 重放上限 + 重认证排队 ----------
  {
    cur = await freshProxy({ stallMs: 5000 });
    const proxy = cur.proxy;
    const client = proxy._test.client;

    // ① 401 在 chunked 请求体未发完时到达：先停止转发，继续读完并捕获原始分帧字节，再重放。
    {
      let enteredResolve;
      const enteredP = new Promise((r) => {
        enteredResolve = r;
      });
      let release;
      const gate = new Promise((r) => {
        release = r;
      });
      client.testHooks.beforeOpenSession = async () => {
        enteredResolve();
        await gate;
      };
      const rc = await rawClient(proxy);
      rc.write(
        `POST /${proxy.prefix}/echo HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n` +
          "Transfer-Encoding: chunked\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n" +
          "5\r\nhello\r\n",
      );
      await waitFor(() => proxy.stats().activeStreams === 1, 3000, "401 mid-body: active stream");
      const active = proxy._test.activeStreams()[0];
      const head401 = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
      client.handle(msg("tunnel.data", { id: active.id, seq: 1, data: Buffer.from(head401, "latin1").toString("base64") }));
      await enteredP;
      client.testHooks.beforeOpenSession = null;
      const rest = "world-chunked-tail";
      rc.write(`${rest.length.toString(16)};x=1\r\n${rest}\r\n0\r\nX-Trailer: yes\r\n\r\n`);
      await sleep(80);
      release();
      await rc.waitClosed(10000);
      const parsed = parseHttpResponse(rc.raw());
      let echo = null;
      try {
        echo = JSON.parse(parsed.body.toString("utf8"));
      } catch {
        /* ignore */
      }
      const fullBody = "hello" + rest;
      check(
        "401 中途到达：停止旧流转发，读完并捕获原始 chunked 分帧后重放成功（200/完整字节/TE 保留）",
        parsed.status === 200 &&
          echo?.method === "POST" &&
          echo?.url === "/echo" &&
          echo?.bodyBytes === Buffer.byteLength(fullBody) &&
          echo?.bodySha256 === sha256(Buffer.from(fullBody)) &&
          echo?.headers?.["transfer-encoding"] === "chunked",
        echo ? { status: parsed.status, bytes: echo.bodyBytes, sha: echo.bodySha256, te: echo.headers["transfer-encoding"] } : parsed.body.toString("utf8").slice(0, 200),
      );
      await waitFor(() => proxy.stats().activeStreams === 0, 4000, "401 mid-body active 0");
    }

    // ② unknown-stream 在 Content-Length 请求体未发完时到达：同口径捕获剩余字节并重放。
    {
      let enteredResolve;
      const enteredP = new Promise((r) => {
        enteredResolve = r;
      });
      let release;
      const gate = new Promise((r) => {
        release = r;
      });
      client.testHooks.beforeOpenSession = async () => {
        enteredResolve();
        await gate;
      };
      const rc = await rawClient(proxy);
      const fullBody = "partial-body-unknown-stream-replay-1234567890";
      const cut = 11;
      rc.write(
        `POST /${proxy.prefix}/echo HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n` +
          `Content-Type: text/plain\r\nContent-Length: ${fullBody.length}\r\nConnection: close\r\n\r\n` +
          fullBody.slice(0, cut),
      );
      await waitFor(() => proxy.stats().activeStreams === 1, 3000, "unknown-stream mid-body: active stream");
      const active = proxy._test.activeStreams()[0];
      client.handle(msg("tunnel.abort", { id: active.id, reason: "unknown-stream" }));
      await enteredP;
      client.testHooks.beforeOpenSession = null;
      rc.write(fullBody.slice(cut));
      await sleep(80);
      release();
      await rc.waitClosed(10000);
      const parsed = parseHttpResponse(rc.raw());
      let echo = null;
      try {
        echo = JSON.parse(parsed.body.toString("utf8"));
      } catch {
        /* ignore */
      }
      check(
        "unknown-stream 中途到达：捕获剩余请求体并重放成功（200/完整字节）",
        parsed.status === 200 && echo?.bodyBytes === fullBody.length && echo?.bodySha256 === sha256(Buffer.from(fullBody)),
        echo ? { status: parsed.status, bytes: echo.bodyBytes, sha: echo.bodySha256 } : parsed.body.toString("utf8").slice(0, 200),
      );
      await waitFor(() => proxy.stats().activeStreams === 0, 4000, "unknown mid-body active 0");
    }

    // ③ 重放缓冲上限 256KiB：超过上限的请求体无法重放 → 502（不二次转发）。
    {
      await addRoute({
        method: "POST",
        path: "/large401",
        status: 200,
        headers: { "Content-Type": "text/plain" },
        body: "should-not-replay",
      });
      const beforeLarge = proxy.stats();
      await control(host, "/fail-next", { status: 401, count: 1, pathPrefix: "/large401" });
      const largeBody = Buffer.alloc(300 * 1024, 0x6c);
      const largeRes = await httpRequest(urlOf(proxy, "/large401"), {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: largeBody,
        timeoutMs: 15000,
      });
      await waitFor(() => proxy.stats().reauthOk >= beforeLarge.reauthOk + 1, 5000, "large401 session recovery");
      check(
        "401 重放上限：请求体 >256KiB → 502（旧会话已拆、不会二次转发）",
        largeRes.status === 502 && host.web.received.filter((e) => e.url === "/large401").length === 1,
        { status: largeRes.status, upstream: host.web.received.filter((e) => e.url === "/large401").length },
      );
      const afterLarge = await httpRequest(urlOf(proxy, "/assets/app.js"));
      check(
        "401 重放上限：超限请求 502 后新会话恢复、代理继续可用",
        afterLarge.status === 200 && proxy.stats().reauth === beforeLarge.reauth + 1,
        { status: afterLarge.status, reauth: proxy.stats().reauth - beforeLarge.reauth },
      );
    }
  }

  // ---- ④c 重认证期间保留队列（等待新会话；上限 503；重开失败 502 + 停代理）-------------------
  {
    cur = await freshProxy({ maxQueue: 1 });
    const proxy = cur.proxy;
    const client = proxy._test.client;
    await addRoute({ method: "GET", path: "/queue-a", status: 200, headers: { "Content-Type": "text/plain" }, body: "A-ok" });
    await addRoute({ method: "GET", path: "/queue-b", status: 200, headers: { "Content-Type": "text/plain" }, body: "B-ok" });
    await control(host, "/fail-next", { status: 401, count: 1, pathPrefix: "/queue-a" });
    let enteredResolve;
    const enteredP = new Promise((r) => {
      enteredResolve = r;
    });
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    client.testHooks.beforeOpenSession = async () => {
      enteredResolve();
      await gate;
    };
    const beforeQueue = proxy.stats();
    const pA = httpRequest(urlOf(proxy, "/queue-a"), { timeoutMs: 10000 });
    await enteredP;
    const pB = httpRequest(urlOf(proxy, "/queue-b"), { timeoutMs: 10000 });
    await waitFor(() => proxy.stats().queueLength === 1, 3000, "B queued during auth recovery");
    const bHostBeforeRelease = host.web.received.filter((e) => e.url === "/queue-b").length;
    const cRes = await httpRequest(urlOf(proxy, "/queue-c"), { timeoutMs: 4000 });
    check(
      "重认证期间排队保留（不立即 502/不开流），排队上限满 → 503",
      cRes.status === 503 && bHostBeforeRelease === 0 && proxy.stats().queueLength === 1,
      { c: cRes.status, bHost: bHostBeforeRelease, queue: proxy.stats().queueLength },
    );
    client.testHooks.beforeOpenSession = null;
    release();
    const [aRes, bRes] = await Promise.all([pA, pB]);
    const afterQueue = proxy.stats();
    const bEntries = host.web.received.filter((e) => e.url === "/queue-b");
    check(
      "重认证成功后先重放触发者再放行排队请求（A/B 均 200，队列清空）",
      aRes.status === 200 &&
        aRes.body.toString("utf8") === "A-ok" &&
        bRes.status === 200 &&
        bRes.body.toString("utf8") === "B-ok" &&
        afterQueue.queueLength === 0 &&
        afterQueue.reauth === beforeQueue.reauth + 1 &&
        afterQueue.reauthOk === beforeQueue.reauthOk + 1 &&
        bEntries.length === 1 &&
        bEntries[0]?.principal?.kind === "owner",
      { a: aRes.status, b: bRes.status, queue: afterQueue.queueLength, bEntries: bEntries.length },
    );
  }

  {
    cur = await freshProxy({ maxQueue: 2 });
    const proxy = cur.proxy;
    const client = proxy._test.client;
    await control(host, "/fail-next", { status: 401, count: 1, pathPrefix: "/reauth-fail-a" });
    let enteredResolve;
    const enteredP = new Promise((r) => {
      enteredResolve = r;
    });
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    client.testHooks.beforeOpenSession = async () => {
      enteredResolve();
      await gate;
      throw new Error("boom");
    };
    const pA = httpRequest(urlOf(proxy, "/reauth-fail-a"), { timeoutMs: 8000 });
    await enteredP;
    const pB = httpRequest(urlOf(proxy, "/reauth-fail-b"), { timeoutMs: 8000 });
    await waitFor(() => proxy.stats().queueLength === 1, 3000, "B queued during failing reauth");
    client.testHooks.beforeOpenSession = null;
    release();
    const [aRes, bRes] = await Promise.all([pA, pB]);
    await waitFor(() => proxy.stopped === true, 4000, "stopped after reauth failure");
    check(
      "重开失败：触发请求 502、排队请求也 502、代理停用",
      aRes.status === 502 && bRes.status === 502 && proxy.stopped === true,
      { a: aRes.status, b: bRes.status, stopped: proxy.stopped },
    );
    check(
      "重开失败：unavailable{reason:'reauth-failed'} 且 reauthFail 计数",
      cur.events.unavailable.some((e) => e.reason === "reauth-failed") && proxy.stats().reauthFail === 1,
      { unavailable: cur.events.unavailable, reauthFail: proxy.stats().reauthFail },
    );
  }

  // ---- ⑤ seq-gap：丢弃一条入站 tunnel.data → http 502，其它流不受影响 ------------------------
  {
    cur = await freshProxy({ stallMs: 1000 });
    check("新代理 prefix 每次随机不同", cur.proxy.prefix !== [...seenPrefixes][0] || seenPrefixes.size >= 2, [...seenPrefixes]);
    const proxy = cur.proxy;
    const gapBody = Buffer.from("G".repeat(220000), "utf8");
    await addRoute({
      method: "GET",
      path: "/gap",
      status: 200,
      headers: { "X-Gap-Marker": "dropme", "Content-Type": "application/octet-stream" },
      bodyBase64: gapBody.toString("base64"),
    });
    let dropped = false;
    proxy._test.client.testHooks.dropInbound = (m, _stream) => {
      if (dropped || m.type !== "tunnel.data") return false;
      const buf = Buffer.from(m.payload?.data ?? "", "base64");
      if (buf.toString("latin1").toLowerCase().includes("x-gap-marker: dropme")) {
        dropped = true;
        return true;
      }
      return false;
    };
    const gapP = httpRequest(urlOf(proxy, "/gap"), { timeoutMs: 15000 });
    const bigP = httpRequest(urlOf(proxy, "/big?bytes=200000"), { timeoutMs: 15000 });
    const [gapRes, bigRes] = await Promise.all([gapP, bigP]);
    check("seq-gap：目标 http 流回 502", gapRes.status === 502, `${gapRes.status} ${gapRes.body.toString().slice(0, 80)}`);
    check("seq-gap：并发其它流不受影响（/big 200 内容完整）", bigRes.status === 200 && bigRes.body.length === 200000, `${bigRes.status} ${bigRes.body.length}`);
    check("seq-gap：产生 stream-abort{reason:'seq-gap'} 事件", cur.events.streamAbort.some((e) => e.reason === "seq-gap"), cur.events.streamAbort);
    check("seq-gap：stats.seqGap 计数", proxy.stats().seqGap >= 1, proxy.stats());
    proxy._test.client.testHooks.dropInbound = null;
    await waitFor(() => proxy.stats().activeStreams === 0, 5000, "gap proxy active 0");
    await waitFor(() => host.tunnel.status().streams === 0, 5000, "gap host streams 0");
  }

  // ---- ⑥ 停滞：扣住入站 credit → stallMs 后 client-stall -------------------------------------
  {
    cur = await freshProxy({ stallMs: 300 });
    const proxy = cur.proxy;
    await addRoute({ method: "POST", path: "/upload", status: 200, headers: { "Content-Type": "text/plain" }, body: "uploaded-ok" });
    proxy._test.client.testHooks.holdCredit = true;
    const uploadBody = Buffer.alloc(96 * 1024, 0x61);
    const started = Date.now();
    let stallResponse = null;
    let stallError = null;
    try {
      stallResponse = await httpRequest(urlOf(proxy, "/upload"), {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "Content-Length": String(uploadBody.length) },
        body: uploadBody,
        timeoutMs: 10000,
      });
    } catch (e) {
      stallError = e;
    }
    const elapsed = Date.now() - started;
    proxy._test.client.testHooks.holdCredit = false;
    check("停滞：stallMs 后以 client-stall 中止（http 502）", (stallResponse !== null && stallResponse.status === 502) || stallError !== null, stallError ? String(stallError.message) : stallResponse?.status);
    check("停滞：确实等待了 stallMs 量级再中止", elapsed >= 250, String(elapsed));
    check("停滞：产生 stream-abort{reason:'client-stall'}", cur.events.streamAbort.some((e) => e.reason === "client-stall"), cur.events.streamAbort);
    check("停滞：stats.stall 计数", proxy.stats().stall >= 1, proxy.stats());
    await waitFor(() => host.tunnel.status().streams === 0, 5000, "stall host streams 0");
    await waitFor(() => proxy.stats().activeStreams === 0, 5000, "stall proxy active 0");
    const afterStall = await httpRequest(urlOf(proxy, "/assets/app.js"), { timeoutMs: 5000 });
    check("停滞：其它请求在释放 credit 后恢复可用", afterStall.status === 200, afterStall.status);
  }

  // ---- ⑦ maxStreams 排队 / maxQueue 503 -----------------------------------------------------
  {
    cur = await freshProxy({ maxStreams: 2, maxQueue: 3 });
    const proxy = cur.proxy;
    await addRoute({ method: "GET", path: "/delay", status: 200, headers: { "Content-Type": "text/plain" }, body: "delayed", delayMs: 250 });
    let maxHostStreams = 0;
    const sampler = setInterval(() => {
      maxHostStreams = Math.max(maxHostStreams, host.tunnel.status().streams);
    }, 10);
    const results = await Promise.all(Array.from({ length: 5 }, () => httpRequest(urlOf(proxy, "/delay"), { timeoutMs: 8000 })));
    clearInterval(sampler);
    check("排队：并发 5 > maxStreams=2 的请求全部最终成功", results.every((r) => r.status === 200 && r.body.toString("utf8") === "delayed"), results.map((r) => r.status));
    check("排队：活流峰值不超过 maxStreams（代理与宿主两侧）", proxy.stats().peakActiveStreams <= 2 && maxHostStreams <= 2, { peak: proxy.stats().peakActiveStreams, maxHostStreams });
    check("排队：确实发生过排队（queuedTotal ≥ 3）", proxy.stats().queuedTotal >= 3, proxy.stats().queuedTotal);
    await waitFor(() => proxy.stats().activeStreams === 0, 5000, "queue test active 0");

    cur = await freshProxy({ maxStreams: 2, maxQueue: 1 });
    const p2 = cur.proxy;
    await addRoute({ method: "GET", path: "/delay2", status: 200, headers: { "Content-Type": "text/plain" }, body: "ok2", delayMs: 350 });
    const r1p = httpRequest(urlOf(p2, "/delay2"), { timeoutMs: 8000 });
    const r2p = httpRequest(urlOf(p2, "/delay2"), { timeoutMs: 8000 });
    await waitFor(() => p2.stats().activeStreams === 2, 3000, "two active streams");
    const r3p = httpRequest(urlOf(p2, "/delay2"), { timeoutMs: 8000 });
    await waitFor(() => p2.stats().queueLength === 1, 3000, "one queued request");
    const r4 = await httpRequest(urlOf(p2, "/delay3"), { timeoutMs: 4000 });
    check("排队上限：超出 maxQueue → 503", r4.status === 503, r4.status);
    const settled = await Promise.all([r1p, r2p, r3p]);
    check("排队上限：未超限的 3 个请求最终全部成功", settled.every((r) => r.status === 200 && r.body.toString("utf8") === "ok2"), settled.map((r) => r.status));
    check("排队上限：stats.rejected503 = 1 且峰值 ≤ maxStreams", p2.stats().rejected503 === 1 && p2.stats().peakActiveStreams <= 2, p2.stats());
    await waitFor(() => p2.stats().activeStreams === 0, 5000, "queue overflow active 0");
  }

  // ---- ⑧ stop()：拆全部流、发 web.close（volatile）、关服务端与浏览器连接 ----------------------
  {
    cur = await freshProxy({ maxStreams: 2, maxQueue: 2 });
    const proxy = cur.proxy;
    clientSends.length = 0;
    const holdP = httpRequest(urlOf(proxy, "/hold"), { timeoutMs: 6000 });
    holdP.catch(() => {});
    await waitFor(() => proxy.stats().activeStreams === 1, 3000, "stop: hold active");
    const ws = await upgradeViaProxy(proxy, "/ws");
    await waitFor(() => proxy.stats().activeWs === 1, 3000, "stop: ws active");
    const queuedP = httpRequest(urlOf(proxy, "/assets/app.js"), { timeoutMs: 6000 });
    queuedP.catch(() => {});
    await waitFor(() => proxy.stats().queueLength === 1, 3000, "stop: one queued");
    await proxy.stop();
    const [holdRes, queuedRes] = await Promise.allSettled([holdP, queuedP]);
    await waitFor(() => ws.closed === true, 3000, "stop: ws socket closed");
    await waitFor(() => proxy.stats().activeStreams === 0 && proxy.stats().queueLength === 0, 3000, "stop: streams cleared");
    check("stop()：stats.stopped=true，流/队列全部清空", proxy.stopped === true && proxy.stats().activeStreams === 0 && proxy.stats().queueLength === 0, proxy.stats());
    check("stop()：浏览器侧 hold / queued / ws 全部被断开", holdRes.status === "rejected" && queuedRes.status === "rejected" && ws.closed === true, { hold: holdRes.status, queued: queuedRes.status, ws: ws.closed });
    check(
      "stop()：发送 web.close（volatile）",
      clientSends.some((s) => s.type === "web.close" && s.volatile === true),
      clientSends.filter((s) => s.type === "web.close"),
    );
    let stoppedReqFailed = false;
    try {
      await httpRequest(proxy.url, { timeoutMs: 1200 });
    } catch {
      stoppedReqFailed = true;
    }
    check("stop()：服务端已关闭，后续请求失败", stoppedReqFailed);
    await waitFor(() => host.tunnel.status().active === false && host.tunnel.status().streams === 0, 5000, "stop: host session closed");
    check("stop()：宿主会话与流已回收", host.tunnel.status().active === false && host.tunnel.status().streams === 0, host.tunnel.status());
    await proxy.stop();
    check("stop()：幂等（再次调用不抛错）", true);
  }

  // ---- ⑨ 日志扫描：不得出现 bearer / 请求头原文 / 请求体 / 响应体 ---------------------------
  {
    cur = await freshProxy();
    const proxy = cur.proxy;
    const bearer = proxy._test.client.session.auth;
    await addRoute({
      method: "POST",
      path: "/secret-response",
      status: 200,
      headers: { "Content-Type": "text/plain" },
      body: "RESPONSE_SECRET_FRAGMENT_ABC123",
    });
    const reqBody = "REQUEST_BODY_SECRET_FRAGMENT_QWE456";
    const headerSecret = "HEADER_SECRET_FRAGMENT_XYZ789";
    const secretRes = await httpRequest(urlOf(proxy, "/secret-response"), {
      method: "POST",
      headers: { "X-Test-Secret": headerSecret, "Content-Type": "text/plain" },
      body: reqBody,
    });
    check("日志：测试请求成功（响应体确实含敏感片段）", secretRes.status === 200 && secretRes.body.toString().includes("RESPONSE_SECRET_FRAGMENT_ABC123"));
    // 再请求 /echo：响应 JSON 会回显请求头和 bodySha，但代理日志仍不得记录任何原文。
    const echoRes = await httpRequest(urlOf(proxy, "/echo"), {
      method: "POST",
      headers: { "X-Test-Secret": headerSecret, "Content-Type": "text/plain" },
      body: reqBody,
    });
    check("日志：/echo 响应成功且含上游回显（供扫描对照）", echoRes.status === 200 && echoRes.body.toString().includes(headerSecret), echoRes.status);
    const allLogs = JSON.stringify(proxy.logs) + "\n" + JSON.stringify(cur.logs);
    check("日志：不含 bearer", !allLogs.includes(bearer), bearer.slice(0, 6) + "…");
    check("日志：不含请求头原文/值", !allLogs.includes(headerSecret) && !allLogs.includes("X-Test-Secret"));
    check("日志：不含请求体片段", !allLogs.includes("REQUEST_BODY_SECRET_FRAGMENT_QWE456"));
    check("日志：不含响应体片段", !allLogs.includes("RESPONSE_SECRET_FRAGMENT_ABC123"));
    check("日志：stats 也不含 bearer/敏感片段", !JSON.stringify(proxy.stats()).includes(bearer) && !JSON.stringify(proxy.stats()).includes(headerSecret));
  }

  // ---- ⑩ 旧中继无 volatile：不开隧道、unavailable{relay-no-volatile} -------------------------
  {
    legacy = await startLegacyRelay();
    const legacyChannel = randomChannel();
    const legacySecret = randomBytes(24).toString("base64url");
    legacyLink = new RelayLink({
      relayUrl: legacy.url,
      channel: legacyChannel,
      secret: legacySecret,
      role: "client",
      epochStore: new EpochStore(null),
      onMessage: () => {},
      onStatus: () => {},
      onPeer: () => {},
    });
    const legacySends = [];
    const lorig = legacyLink.send.bind(legacyLink);
    legacyLink.send = (m, urgent, volatile) => {
      legacySends.push({ type: m.type, volatile: volatile === true });
      return lorig(m, urgent, volatile);
    };
    const p = await startLoopbackProxy({ link: legacyLink, stallMs: 500 });
    const unav = [];
    p.on("unavailable", (e) => unav.push(e));
    await waitFor(() => unav.length === 1, 3000, "legacy unavailable event");
    check("旧中继：caps 不含 volatile → unavailable{relay-no-volatile}", unav[0]?.reason === "relay-no-volatile", unav);
    check("旧中继：不开隧道（无 web.session、无监听 URL）", p.url === null && legacySends.filter((s) => s.type === "web.session").length === 0, { url: p.url, sends: legacySends });
    check("旧中继：stats.stopped=true", p.stats().stopped === true, p.stats());
    await p.stop();
    legacyLink.close();
    legacyLink = null;
    await legacy.close();
    legacy = null;
  }

  // ---- ⑪ 自建链路模式（relayUrl/channel/secret，不传 link）----------------------------------
  {
    let host2 = null;
    let p2 = null;
    try {
      host2 = await startTunnelHost({ requireAuth: true });
      p2 = await startLoopbackProxy({
        relayUrl: host2.relayUrl,
        channel: host2.channel,
        secret: host2.secret,
        relayToken: host2.relayToken,
        stallMs: 500,
      });
      const index2 = await httpRequest(p2.url);
      check(
        "自建链路：传入 relayUrl/channel/secret 时自动连中继并取到 index",
        p2.url !== null && index2.status === 200 && index2.body.toString("utf8").includes('id="root"'),
        `${p2.url} ${index2.status}`,
      );
      await p2.stop();
      let closed2 = false;
      try {
        await httpRequest(p2.url, { timeoutMs: 800 });
      } catch {
        closed2 = true;
      }
      check("自建链路：stop() 关闭代理并停止自建链路", p2.stopped === true && closed2);
    } finally {
      if (p2 !== null && p2.stopped !== true) {
        try {
          await p2.stop();
        } catch {
          /* ignore */
        }
      }
      try {
        await host2?.stop();
      } catch {
        /* ignore */
      }
    }
  }

  // ---- ⑫ client-idle（§5.15.4/§5.15.6）：http 无进展兜底；慢响应不误杀；ws 不设 ----------------
  {
    let idleHost = null;
    let idleLink = null;
    let idleProxy = null;
    const idleHttpIdleMs = 700;
    try {
      idleHost = await startTunnelHost({
        requireAuth: true,
        limits: { httpIdleMs: idleHttpIdleMs },
      });
      idleLink = new RelayLink({
        relayUrl: idleHost.relayUrl,
        channel: idleHost.channel,
        secret: idleHost.secret,
        token: idleHost.relayToken,
        role: "client",
        epochStore: new EpochStore(null),
        onMessage: () => {},
        onStatus: () => {},
        onPeer: () => {},
      });
      idleProxy = await startLoopbackProxy({ link: idleLink, stallMs: 3000, log: () => {} });
      const iEvents = { streamAbort: [], unavailable: [], reset: [] };
      idleProxy.on("stream-abort", (e) => iEvents.streamAbort.push(e));
      idleProxy.on("unavailable", (e) => iEvents.unavailable.push(e));
      idleProxy.on("reset", (e) => iEvents.reset.push(e));
      check(
        "client-idle：httpIdleMs 取自会话 limits（非写死）",
        idleProxy._test.client.session?.limits?.httpIdleMs === idleHttpIdleMs,
        idleProxy._test.client.session?.limits,
      );

      // ① 双向之「只有出站进展」：扣住所有入站 credit（期间无任何入站帧），
      //    慢速上传每 200ms 发一块 < httpIdleMs，靠出站数据进展续期 → 不得被误杀。
      idleProxy._test.client.testHooks.holdCredit = true;
      const slowUploadBody = Buffer.alloc(40 * 1024, 0x62);
      const slowClient = await rawClient(idleProxy);
      slowClient.write(
        `POST /${idleProxy.prefix}/echo HTTP/1.1\r\nHost: 127.0.0.1:${idleProxy.port}\r\n` +
          `Content-Type: application/octet-stream\r\nContent-Length: ${slowUploadBody.length}\r\nConnection: close\r\n\r\n`,
      );
      const slowUploadStart = Date.now();
      const uploadPiece = 8 * 1024;
      for (let off = 0; off < slowUploadBody.length; off += uploadPiece) {
        slowClient.write(slowUploadBody.subarray(off, Math.min(off + uploadPiece, slowUploadBody.length)));
        if (off + uploadPiece < slowUploadBody.length) await sleep(200);
      }
      await slowClient.waitClosed(10000);
      const slowUploadElapsed = Date.now() - slowUploadStart;
      const slowUploadParsed = parseHttpResponse(slowClient.raw());
      let slowUploadJson = null;
      try {
        slowUploadJson = JSON.parse(slowUploadParsed.body.toString("utf8"));
      } catch {
        /* ignore */
      }
      idleProxy._test.client.testHooks.holdCredit = false;
      check(
        "client-idle：只有出站进展（无入站帧）的慢速上传不被误杀",
        slowUploadParsed.status === 200 &&
          slowUploadJson?.bodyBytes === slowUploadBody.length &&
          slowUploadJson?.bodySha256 === sha256(slowUploadBody) &&
          slowUploadElapsed >= idleHttpIdleMs &&
          idleProxy.stats().clientIdle === 0 &&
          !iEvents.streamAbort.some((e) => e.reason === "client-idle"),
        slowUploadJson
          ? { status: slowUploadParsed.status, elapsed: slowUploadElapsed, bytes: slowUploadJson.bodyBytes, clientIdle: idleProxy.stats().clientIdle }
          : slowUploadParsed.body.toString("utf8").slice(0, 160),
      );
      await waitFor(() => idleProxy.stats().activeStreams === 0, 3000, "slow upload active 0");

      // ② 正常慢响应（delayMs < httpIdleMs）不得被 client-idle 误杀。
      await control(idleHost, "/route", {
        method: "GET",
        path: "/slow-ok",
        status: 200,
        headers: { "Content-Type": "text/plain" },
        body: "slow-ok",
        delayMs: 250,
      });
      const slowStart = Date.now();
      const slow = await httpRequest(urlOf(idleProxy, "/slow-ok"), { timeoutMs: 5000 });
      const slowElapsed = Date.now() - slowStart;
      check(
        "client-idle：delayMs < httpIdleMs 的正常慢响应不被误杀",
        slow.status === 200 && slow.body.toString("utf8") === "slow-ok" && slowElapsed >= 200,
        `${slow.status} ${slowElapsed}ms`,
      );
      check(
        "client-idle：慢响应后 clientIdle=0",
        idleProxy.stats().clientIdle === 0 && !iEvents.streamAbort.some((e) => e.reason === "client-idle"),
        idleProxy.stats().clientIdle,
      );

      // ③ ws 长静默超过 httpIdleMs 不触发 client-idle。
      const silentWs = await upgradeViaProxy(idleProxy, "/ws");
      await sleep(idleHttpIdleMs + 250);
      const wsStillOpen = silentWs.closed !== true && idleProxy.stats().activeWs === 1;
      silentWs.socket.write("ws-after-idle-window");
      await waitFor(() => silentWs.buf.toString("utf8").includes("ws-after-idle-window"), 4000, "ws alive after idle window");
      check(
        "client-idle：ws 长静默超过 httpIdleMs 不被误杀（仍可回声）",
        wsStillOpen && silentWs.closed !== true && silentWs.buf.toString("utf8").includes("ws-after-idle-window"),
        { closed: silentWs.closed, activeWs: idleProxy.stats().activeWs },
      );
      check("client-idle：ws 静默后 clientIdle=0", idleProxy.stats().clientIdle === 0, idleProxy.stats().clientIdle);
      silentWs.socket.destroy();
      await waitFor(() => idleProxy.stats().activeStreams === 0, 4000, "idle ws released");

      // ① 宿主 reset（/rotate-auth）后，在途 http 流在 httpIdleMs 后以 client-idle 中止并回 502。
      let holdSettled = false;
      const holdP = httpRequest(urlOf(idleProxy, "/hold"), { timeoutMs: 6000 });
      holdP.then(
        () => {
          holdSettled = true;
        },
        () => {
          holdSettled = true;
        },
      );
      await waitFor(() => idleProxy.stats().activeStreams === 1, 3000, "idle hold active");
      check("client-idle：在途 /hold 在阈值前尚未结束", holdSettled === false);
      const rotateAt = Date.now();
      await control(idleHost, "/rotate-auth", {});
      check("client-idle：rotate-auth 后宿主侧会话立即失效", idleHost.tunnel.status().active === false, idleHost.tunnel.status());
      const holdRes = await holdP;
      const idleAfterRotate = Date.now() - rotateAt;
      check("client-idle：在途 http 流以 502 结束", holdRes.status === 502, `${holdRes.status} ${idleAfterRotate}ms`);
      check(
        "client-idle：在 httpIdleMs 量级后中止（未提前误杀/未一直挂起）",
        idleAfterRotate >= 300 && idleAfterRotate <= 3000,
        `${idleAfterRotate}ms (httpIdleMs=${idleHttpIdleMs})`,
      );
      await waitFor(() => iEvents.streamAbort.some((e) => e.reason === "client-idle"), 2000, "client-idle event");
      check(
        "client-idle：产生 stream-abort{reason:'client-idle'} 且 clientIdle 计数",
        iEvents.streamAbort.some((e) => e.reason === "client-idle") && idleProxy.stats().clientIdle >= 1,
        { events: iEvents.streamAbort, clientIdle: idleProxy.stats().clientIdle },
      );
      await waitFor(() => idleProxy.stats().activeStreams === 0, 3000, "idle active 0");
      check("client-idle：中止单流后代理仍保持运行", idleProxy.stopped === false, idleProxy.stopped);
    } finally {
      try {
        await idleProxy?.stop();
      } catch {
        /* ignore */
      }
      try {
        idleLink?.close();
      } catch {
        /* ignore */
      }
      try {
        await idleHost?.stop();
      } catch {
        /* ignore */
      }
    }
  }

  // ---- ⑬ 链路断开 → 立即拆全部流、停代理并派发 reset 事件 ------------------------------------
  {
    const proxy = cur.proxy;
    const holdP = httpRequest(urlOf(proxy, "/hold"), { timeoutMs: 4000 });
    holdP.catch(() => {});
    await waitFor(() => proxy.stats().activeStreams === 1, 3000, "reset test hold active");
    link.close();
    await waitFor(() => cur.events.reset.length >= 1, 4000, "reset event");
    await waitFor(() => proxy.stopped === true && proxy.stats().activeStreams === 0, 3000, "reset stopped");
    const holdSettled = await Promise.allSettled([holdP]);
    check("链路断开：派发 reset{reason} 事件", cur.events.reset.some((e) => typeof e.reason === "string" && e.reason !== ""), cur.events.reset);
    check(
      "链路断开：立即拆全部流并停代理（hold 请求被断开）",
      proxy.stopped === true && proxy.stats().activeStreams === 0 && holdSettled[0].status === "rejected",
      { stopped: proxy.stopped, active: proxy.stats().activeStreams, hold: holdSettled[0].status },
    );
  }
} catch (e) {
  fail++;
  console.log("FAIL: 联调异常 — " + (e && e.stack ? e.stack : String(e)));
} finally {
  try {
    if (current !== null && current.proxy.stopped !== true) await current.proxy.stop();
  } catch {
    /* ignore */
  }
  try {
    link?.close();
  } catch {
    /* ignore */
  }
  try {
    legacyLink?.close();
  } catch {
    /* ignore */
  }
  try {
    if (legacy !== null) await legacy.close();
  } catch {
    /* ignore */
  }
  try {
    await host?.stop();
  } catch {
    /* ignore */
  }
  await sleep(100);
}

console.log(`proxy-test: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
