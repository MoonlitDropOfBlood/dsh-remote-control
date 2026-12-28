// Web 隧道回环代理契约回归（契约 §5.15.6，v1.4.0；2026-12-25 设备验证补订）
//
// 三层：
//  1) 纯 TS 差分对拍：webtunnel-plan.ts ↔ e2e/loopback-proxy.mjs 导出的纯函数
//     （gateHttpRequest / rewriteProxyResponseHead / stepChunkedBody），同一输入矩阵；
//  2) 源码防回退断言：B0(http 不发 eof)、B1(peer-joined reset 先于 emitPeers)、
//     S5(onConsole true + onLoadIntercept 白名单 + setWebDebuggingAccess(false))、
//     V1 装饰器 0 命中、日志/统计不含敏感内容；
//  3) 可用 DSH_WEB_TUNNEL_APP_ROOT 指向临时变异副本（由 web-tunnel-mutation-test.mjs 驱动）。
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  TunnelChunkedParser,
  gateHttpRequest,
  rewriteResponseHead,
} from "./entry/src/main/ets/model/webtunnel-plan.ts";
import * as webAssetCachePlan from "./entry/src/main/ets/model/webassetcache-plan.ts";
import {
  gateHttpRequest as refGateHttpRequest,
  initialChunkedBodyState,
  rewriteProxyResponseHead as refRewriteResponseHead,
  stepChunkedBody as refStepChunkedBody,
} from "../e2e/loopback-proxy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ETS_ROOT = process.env.DSH_WEB_TUNNEL_APP_ROOT || join(HERE, "entry/src/main/ets");
const PORT = 45678;
const PREFIX = "Net_42-AbCdEf";
const ORIGIN = "http://127.0.0.1:3080";
const HOST = `Host: 127.0.0.1:${PORT}`;
const PREFIX_BASE = `/${PREFIX}`;

let checks = 0;
function ok(cond, message) {
  checks += 1;
  assert.ok(cond, message);
}

// ---------------------------------------------------------------------------
// 1) 纯函数差分对拍
// ---------------------------------------------------------------------------

function rawRequest(requestLine, headers = [], tail = "") {
  return requestLine + "\r\n" + (headers.length > 0 ? headers.join("\r\n") + "\r\n" : "") + "\r\n" + tail;
}

const gateCases = [
  ["no-prefix root", rawRequest("GET / HTTP/1.1", [HOST])],
  ["no-prefix api with secret query", rawRequest("GET /api/x?token=SECRET HTTP/1.1", [HOST])],
  ["prefix exact root", rawRequest(`GET ${PREFIX_BASE} HTTP/1.1`, [HOST])],
  ["prefix exact root with query", rawRequest(`GET ${PREFIX_BASE}?a=1 HTTP/1.1`, [HOST])],
  ["prefix slash root", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1`, [HOST])],
  ["prefix api", rawRequest(`GET ${PREFIX_BASE}/api/session/list?q=1 HTTP/1.1`, [HOST])],
  ["wrong prefix", rawRequest("GET /OtherPrefix/api HTTP/1.1", [HOST])],
  ["prefix as interior segment", rawRequest(`GET /x${PREFIX_BASE}/ HTTP/1.1`, [HOST])],
  ["prefix // after strip", rawRequest(`GET ${PREFIX_BASE}//evil HTTP/1.1`, [HOST])],
  ["raw // target", rawRequest("GET //evil HTTP/1.1", [HOST])],
  ["absolute http", rawRequest(`GET http://127.0.0.1:3080${PREFIX_BASE}/a?b=1#frag HTTP/1.1`, [HOST])],
  ["absolute https", rawRequest(`GET https://example.com${PREFIX_BASE}/a?b=1 HTTP/1.1`, [HOST])],
  ["absolute double slash after strip", rawRequest(`GET http://example.com${PREFIX_BASE}//x HTTP/1.1`, [HOST])],
  ["absolute missing path", rawRequest(`GET http://example.com${PREFIX_BASE} HTTP/1.1`, [HOST])],
  ["CONNECT upper", rawRequest("CONNECT example.com:443 HTTP/1.1", [HOST])],
  ["connect lower", rawRequest("connect example.com:443 HTTP/1.1", [HOST])],
  ["CoNnEcT mixed", rawRequest("CoNnEcT example.com:443 HTTP/1.1", [HOST])],
  ["host mismatch", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1`, ["Host: 127.0.0.1:9999"])],
  ["host missing", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1`)],
  ["host duplicate", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1`, [HOST, HOST])],
  ["bad version", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.0`, [HOST])],
  ["malformed request line", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1 extra`, [HOST])],
  ["malformed header obs-fold", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1`, [HOST, "X-A: b", " cont"])],
  ["malformed header space before colon", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1`, [HOST, "X-A : b"])],
  ["malformed header missing colon", rawRequest(`GET ${PREFIX_BASE}/ HTTP/1.1`, [HOST, "NoColon"])],
  ["malformed head no CRLFCRLF", `GET ${PREFIX_BASE}/ HTTP/1.1\r\n${HOST}\r\n`],
  ["malformed head no target", "BAD\r\n\r\n"],
  ["content-length valid", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Content-Length: 5"])],
  ["content-length zero", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Content-Length: 0"])],
  ["content-length duplicate same", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Content-Length: 4", "Content-Length: 4"])],
  ["content-length duplicate conflict", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Content-Length: 4", "Content-Length: 5"])],
  ["content-length non-numeric", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Content-Length: 4x"])],
  ["transfer-encoding gzip", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Transfer-Encoding: gzip"])],
  ["transfer-encoding gzip chunked", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Transfer-Encoding: gzip, chunked"])],
  ["transfer-encoding chunked", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Transfer-Encoding: chunked"])],
  ["transfer-encoding chunked gzip", rawRequest(`POST ${PREFIX_BASE}/api HTTP/1.1`, [HOST, "Transfer-Encoding: chunked, gzip"])],
  ["websocket upgrade", rawRequest(`GET ${PREFIX_BASE}/api/mux HTTP/1.1`, [HOST, "Connection: keep-alive", "Upgrade: websocket"])],
  ["websocket with chunked TE", rawRequest(`GET ${PREFIX_BASE}/api/mux HTTP/1.1`, [HOST, "Upgrade: WebSocket", "Transfer-Encoding: chunked"])],
  ["options asterisk", rawRequest("OPTIONS * HTTP/1.1", [HOST])],
  ["header case order preserved", rawRequest(`GET ${PREFIX_BASE}/x HTTP/1.1`, [HOST, "x-custom-A:  v ", "Accept: */*"])],
];

for (const [name, raw] of gateCases) {
  const mine = gateHttpRequest(raw, PORT, PREFIX);
  const ref = refGateHttpRequest(raw, { port: PORT, prefix: PREFIX });
  ok(mine.ok === ref.ok, `gate ok mismatch: ${name}`);
  if (!ref.ok) {
    ok(mine.status === ref.status, `gate status mismatch: ${name}`);
    ok(mine.reason === ref.reason, `gate reason mismatch: ${name}`);
    ok(mine.path === ref.path, `gate reject path mismatch: ${name}: mine=${mine.path} ref=${ref.path}`);
  } else {
    for (const k of ["method", "target", "path", "strippedTarget", "tunnelHead", "isWs", "connClose", "bodyMode", "bodyRemaining", "bodyComplete"]) {
      ok(mine[k] === ref[k], `gate ${k} mismatch: ${name}: mine=${JSON.stringify(mine[k])} ref=${JSON.stringify(ref[k])}`);
    }
  }
}
// 明确断言补订口径
{
  const noPrefix = gateHttpRequest(rawRequest("GET /?secret=1 HTTP/1.1", [HOST]), PORT, PREFIX);
  ok(noPrefix.ok === false && noPrefix.status === 404 && noPrefix.reason === "no-prefix", "无前缀必须 404");
  ok(noPrefix.path === "/", "被拒 path 不得含 query");
  const connect = gateHttpRequest(rawRequest("CoNnEcT 127.0.0.1:1 HTTP/1.1", [HOST]), PORT, PREFIX);
  ok(connect.status === 404 && connect.reason === "connect", "CONNECT 大小写不敏感 → 404");
  const te = gateHttpRequest(rawRequest(`POST ${PREFIX_BASE}/a HTTP/1.1`, [HOST, "Transfer-Encoding: gzip"]), PORT, PREFIX);
  ok(te.status === 400 && te.reason === "bad-transfer-encoding", "非 chunked TE → 400");
  const dbl = gateHttpRequest(rawRequest(`GET ${PREFIX_BASE}//x HTTP/1.1`, [HOST]), PORT, PREFIX);
  ok(dbl.status === 404 && dbl.reason === "double-slash", "剥前缀后 // → 404");
  const head = gateHttpRequest(rawRequest(`GET ${PREFIX_BASE} HTTP/1.1`, [HOST]), PORT, PREFIX);
  ok(head.ok && head.path === "/" && head.strippedTarget === "/", "/<prefix> 视为 /");
}

function refRewriterText(ref, options) {
  const r = refRewriteResponseHead(ref.rawHead, options);
  return r;
}

const responseCases = [
  ["set-cookie + set-cookie2 removed, order/case kept", "HTTP/1.1 200 OK\r\nX-MiXeD: Keep\r\nSet-Cookie: a=1\r\nSet-Cookie2: b=2\r\nContent-Length: 5\r\nX-Last: z\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["set-cookie obs-fold continuation dropped with parent", "HTTP/1.1 200 OK\r\nSet-Cookie: a=1;\r\n  Path=/x\r\nX-Keep: yes\r\nContent-Length: 1\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["normal header obs-fold preserved", "HTTP/1.1 200 OK\r\nX-Long: a\r\n  b\r\nContent-Length: 1\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["absolute same-origin Location rewritten", `HTTP/1.1 302 Found\r\nLocation: ${ORIGIN}/foo?x=1#h\r\nContent-Length: 0\r\n\r\n`, { method: "GET", wantsClose: false, interim: false }],
  ["absolute same-origin Location root", `HTTP/1.1 302 Found\r\nLocation: ${ORIGIN}\r\nContent-Length: 0\r\n\r\n`, { method: "GET", wantsClose: false, interim: false }],
  ["absolute other-origin Location untouched", "HTTP/1.1 302 Found\r\nLocation: https://example.com/foo\r\nContent-Length: 0\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["relative Location untouched", "HTTP/1.1 302 Found\r\nLocation: /relative?x=1\r\nContent-Length: 0\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["fallback close added when no CL/TE", "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["fallback replaces keep-alive connection", "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nX-A: b\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["existing Connection close kept without duplicate", "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["HEAD without CL/TE no fallback", "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n", { method: "HEAD", wantsClose: false, interim: false }],
  ["request wantsClose with CL keeps headers", "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n", { method: "GET", wantsClose: true, interim: false }],
  ["transfer-encoding preserved, no fallback", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["content-length preserved exactly", "HTTP/1.1 200 OK\r\nContent-Length:   42  \r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["interim 103 skips fallback", "HTTP/1.1 103 Early Hints\r\nLink: </a.js>\r\nSet-Cookie: a=1\r\n\r\n", { method: "GET", wantsClose: false, interim: true }],
  ["304 no CL/TE fallback per contract", "HTTP/1.1 304 Not Modified\r\nETag: x\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["101 would not go through fallback in production", "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n", { method: "GET", wantsClose: false, interim: true }],
  ["bad status line", "HTTX/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["bad header missing colon", "HTTP/1.1 200 OK\r\nBadHeader\r\n\r\n", { method: "GET", wantsClose: false, interim: false }],
  ["missing terminator", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n", { method: "GET", wantsClose: false, interim: false }],
];

for (const [name, rawHead, opts] of responseCases) {
  const mine = rewriteResponseHead(rawHead, ORIGIN, PORT, PREFIX, opts.method, opts.wantsClose, opts.interim);
  const ref = refRewriteResponseHead(rawHead, {
    sessionOrigin: ORIGIN,
    proxyPort: PORT,
    prefix: PREFIX,
    method: opts.method,
    wantsClose: opts.wantsClose,
    interim: opts.interim,
  });
  ok((mine !== null) === (ref.ok === true), `response ok mismatch: ${name}`);
  if (mine !== null && ref.ok === true) {
    ok(mine.status === ref.status, `response status mismatch: ${name}`);
    ok(mine.text === ref.text, `response text mismatch: ${name}\nmine=${JSON.stringify(mine.text)}\nref =${JSON.stringify(ref.text)}`);
    ok(mine.mustClose === ref.mustClose, `response mustClose mismatch: ${name}`);
  }
}

// chunked：同一输入/同一切片策略下，消费输出字节、invalid 状态与参考实现一致。
const chunkMatrix = [
  ["simple", Buffer.from("5\r\nhello\r\n0\r\n\r\n")],
  ["extensions", Buffer.from("5;foo=bar\r\nhello\r\n0\r\n\r\n")],
  ["multiple+trailers", Buffer.from("3\r\nabc\r\n2\r\nde\r\n0\r\nX-T: 1\r\nY-T: 2\r\n\r\n")],
  ["empty trailers", Buffer.from("1\r\nx\r\n0\r\n\r\n")],
  ["trailing pipelined bytes", Buffer.from("5\r\nhello\r\n0\r\n\r\nGET / HTTP/1.1\r\n\r\n")],
  ["invalid size", Buffer.from("Z\r\nhello\r\n0\r\n\r\n")],
  ["invalid data crlf", Buffer.from("5\r\nhelloXX0\r\n\r\n")],
  ["truncated", Buffer.from("5\r\nhel")],
];

function feedMine(input, chunkSize) {
  const parser = new TunnelChunkedParser();
  const out = [];
  let invalid = false;
  let complete = false;
  for (let off = 0; off < input.length; off += chunkSize) {
    const chunk = input.subarray(off, Math.min(off + chunkSize, input.length));
    const r = parser.feed(chunk);
    if (r.consumed > 0) out.push(chunk.subarray(0, r.consumed));
    invalid = invalid || r.invalid;
    complete = complete || r.complete;
  }
  return { out: Buffer.concat(out), complete, invalid };
}

function feedRef(input, chunkSize) {
  let state = initialChunkedBodyState();
  let pending = Buffer.alloc(0);
  const out = [];
  let invalid = false;
  let complete = false;
  for (let off = 0; off < input.length; off += chunkSize) {
    const chunk = input.subarray(off, Math.min(off + chunkSize, input.length));
    pending = Buffer.concat([pending, Buffer.from(chunk)]);
    for (;;) {
      const r = refStepChunkedBody(state, pending);
      if (r.consumed > 0) {
        out.push(Buffer.from(pending.subarray(0, r.consumed)));
        pending = pending.subarray(r.consumed);
      }
      state = r.state;
      if (r.error !== null) invalid = true;
      if (r.error !== null) complete = true;
      if (r.consumed === 0 || r.complete) break;
    }
  }
  return { out: Buffer.concat(out), complete: complete || state.state === "done", invalid };
}

for (const [name, input] of chunkMatrix) {
  for (const chunkSize of [1, 3, 7, input.length || 1]) {
    const mine = feedMine(input, chunkSize);
    const ref = feedRef(input, chunkSize);
    ok(mine.out.equals(ref.out), `chunk output mismatch: ${name} chunk=${chunkSize}`);
    ok(mine.invalid === ref.invalid, `chunk invalid mismatch: ${name} chunk=${chunkSize}`);
    if (!ref.invalid) {
      ok(mine.complete === ref.complete, `chunk complete mismatch: ${name} chunk=${chunkSize}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2) 源码防回退断言
// ---------------------------------------------------------------------------

function readApp(rel) {
  return readFileSync(join(APP_ETS_ROOT, rel), "utf8");
}
function between(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `source marker not found: ${startMarker}`);
  const e = src.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, `end marker not found: ${endMarker}`);
  return src.slice(s, e);
}
function walkEts(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkEts(full));
    else if (name.endsWith(".ets")) out.push(full);
  }
  return out;
}

const loopback = readApp("model/loopbackproxy.ets");
const link = readApp("model/link.ets");
const page = readApp("pages/WebRemotePage.ets");
const plan = readApp("model/webtunnel-plan.ts");
const webtunnel = readApp("model/webtunnel.ets");
const webremote = readApp("model/webremote.ets");
const protocol = readApp("model/protocol.ets");

// B0：http 流一律不发 tunnel.eof；仅 ws 浏览器关闭时调用一次 s.eof()。
const markBlock = between(loopback, "markBodyComplete(): void {", "waitBodyDrained(): Promise<void>");
ok(!markBlock.includes(".eof("), "B0: markBodyComplete 不得调用 stream.eof()");
const attachBlock = between(loopback, "attachStream(stream: WebTunnelStream): void {", "canReplayForReauth(): boolean");
ok(!attachBlock.includes(".eof("), "B0: attachStream 不得调用 stream.eof()");
const eofMatches = [...loopback.matchAll(/\.eof\(\)/g)];
ok(eofMatches.length === 1, `B0: loopbackproxy.ets 只允许 ws 关闭时调用一次 .eof()，实际 ${eofMatches.length}`);
{
  const idx = eofMatches[0].index;
  const context = loopback.slice(Math.max(0, idx - 300), idx + 15);
  ok(context.includes("exchange.kind === 'ws'") && loopback.slice(idx - 1, idx + 6) === "s.eof()", "B0: 唯一 eof() 必须在 ws 分支 (s.eof)");
}

// B1：handlePeerJoined 中 notifyResetListeners('peer-joined') 必须先于 emitPeers()；
// FRAME_PEER_JOINED 不得提前 emitPeers()。
const peerJoinedBlock = between(link, "private async handlePeerJoined(frame: DshrcRelayFrame): Promise<void> {", "private async acceptPeerProof(");
const resetIdx = peerJoinedBlock.indexOf("this.notifyResetListeners('peer-joined');");
const emitIdx = peerJoinedBlock.indexOf("this.emitPeers();");
ok(resetIdx >= 0, "B1: handlePeerJoined 必须调用 notifyResetListeners('peer-joined')");
ok(emitIdx >= 0, "B1: handlePeerJoined 必须调用 emitPeers()");
ok(resetIdx < emitIdx, "B1: handlePeerJoined 必须先 reset 再 emitPeers()");
const peerJoinedCase = between(link, "case FRAME_PEER_JOINED:", "case FRAME_PEER_LEFT:");
ok(!peerJoinedCase.includes("this.emitPeers()"), "B1: FRAME_PEER_JOINED 不得提前 emitPeers()");

// S5：onConsole 必须返回 true；onLoadIntercept 存在且只放行代理前缀；关闭远程调试。
const consoleBlock = between(page, ".onConsole((event: OnConsoleEvent): boolean => {", "})\n        }");
ok(consoleBlock.includes("this.onConsoleMessage(event.message);"), "S5: onConsole 必须保留脱敏日志");
ok(/return\s+true\s*;/.test(consoleBlock), "S5: onConsole 必须返回 true 抑制系统默认 console 输出");
ok(!/return\s+false\s*;/.test(consoleBlock), "S5: onConsole 不得返回 false");
ok(page.includes(".onLoadIntercept((event: OnLoadInterceptEvent): boolean => {"), "S5: Web 必须挂 onLoadIntercept");
ok(page.includes("private onLoadIntercept(url: string): boolean"), "S5: 缺少 onLoadIntercept 白名单处理函数");
ok(page.includes("url.startsWith(base + '/')") && page.includes("return false; // 放行") && page.includes("return true; // 拦截/阻止加载"), "S5: onLoadIntercept 必须只放行代理前缀 URL");
ok(page.includes("webview.WebviewController.setWebDebuggingAccess(false)"), "安全: 必须 setWebDebuggingAccess(false)");
ok(page.includes(".fileAccess(false)"), "安全: 必须 fileAccess(false)");
ok(!page.includes("javaScriptProxy") && !page.includes("registerJavaScriptProxy"), "安全: 不得注入 JS 桥");

// 外观：Web 必须跟随系统深浅色（ArkWeb 默认 Off → prefers-color-scheme 恒 light，
// DSH 壳「外观 → 跟随系统」在手机上永远不生效）；不得开强制深色（DSH 壳自带深色主题）。
// 只认**代码行**（注释里出现同名字符串不算，否则去掉属性也测不出来——变异测试已踩过）。
ok(/^\s*\.darkMode\(WebDarkMode\.Auto\)\s*$/m.test(page), "外观: Web 必须 darkMode(WebDarkMode.Auto) 跟随系统");
ok(!/forceDarkAccess\(\s*true\s*\)/.test(page), "外观: 不得开启强制深色 forceDarkAccess(true)");

// 顶栏：DSH Web 壳自带头部，原生页不得再画一条标题栏（双标题栏）。
ok(!/this\.topBar\(\)/.test(page) && !/private handleBack\(\)/.test(page), "顶栏: 网页遥控页不得渲染原生顶栏/顶栏返回");

// V1 装饰器 0 命中。
const V1_RE = /@State|@Prop|@Link|@ObjectLink|@Observed[^V]|@Provide|@Consume|@Watch|@StorageLink/;
const v1Hits = [];
for (const file of walkEts(APP_ETS_ROOT)) {
  const text = readFileSync(file, "utf8");
  if (V1_RE.test(text)) v1Hits.push(file);
}
ok(v1Hits.length === 0, `V1 状态装饰器必须 0 命中: ${v1Hits.join(", ")}`);

// 日志/统计字符串安全：不出现 bearer/请求头/请求体/响应体/query/代理 port/prefix。
const logFiles = [
  ["webtunnel.ets", webtunnel],
  ["loopbackproxy.ets", loopback],
  ["webremote.ets", webremote],
  ["WebRemotePage.ets", page],
];
const FORBIDDEN_LOG_RE = /bearer|\.auth\b|getRequestHeader|getResponseData|getResponseHeader|getRequestUrl\(|\.port\b|getPrefix\(|entryUrl\(|requestBody|responseBody|query=/i;
for (const [name, src] of logFiles) {
  const lines = src.split("\n").filter((l) => l.includes("logDshrc("));
  for (const line of lines) {
    ok(!FORBIDDEN_LOG_RE.test(line), `日志安全: ${name} 日志行含敏感/代理 port-prefix 模式: ${line.trim()}`);
  }
}
ok(!loopback.includes("loopback proxy started port="), "日志安全: 代理启动日志不得输出 port/prefix");
ok(webremote.includes("gateRejectedPaths=") && webremote.includes("bufferOverflows="), "可观测性: webstats 必须包含 gateRejectedPaths 与 bufferOverflows");

// 契约补订落点（轻量 source 断言）。
ok(plan.includes("export const MAX_BUFFERED_BYTES: number = 8 * 1024 * 1024;"), "S4: 8MiB 缓冲硬上限常量");
ok(plan.includes("export const REPLAY_BODY_LIMIT: number = 256 * 1024;"), "S2: 256KiB 重放捕获上限");
ok(webtunnel.includes("touchOutboundActivity") && webtunnel.includes("httpIdleMs"), "client-idle 必须双向（入站或出站进展）且用 limits.httpIdleMs");
ok(webtunnel.includes("this.sendHead") || webtunnel.includes("sendHead(head: string)"), "client-idle: sendHead 路径存在");
ok(webtunnel.includes("client-idle") && webtunnel.includes("client-abort") && webtunnel.includes("client-reset"), "abort reason 集齐 client-idle/client-abort/client-reset");
ok(protocol.includes("FEATURE_WEB_TUNNEL_V1: string = 'web-tunnel-v1'") && protocol.includes("FEATURE_SESSION_STATE_V1, FEATURE_WEB_TUNNEL_V1"), "CLIENT_FEATURES 含 web-tunnel-v1");
ok(loopback.includes("abortAllStreams('client-reset')"), "401/unknown-stream 拆流必须发 client-reset");
ok(loopback.includes("waitBodyDrained()") && loopback.includes("authPending = true"), "S2①: 401/unknown-stream 必须停止转发并等待/捕获请求体");
ok(loopback.includes("onRecoveryBodyTooLarge") && loopback.includes("REPLAY_BODY_LIMIT"), "S2①: 恢复期间超 256KiB 必须 502");
ok(loopback.includes("cancelled") && loopback.includes("prepareForReplay()"), "S2②: 取消标志不得被重放复位");
{
  const replayBlock = between(loopback, "prepareForReplay(): boolean {", "beginReauthHandoff(): void {");
  ok(!/this\.cancelled\s*=\s*false/.test(replayBlock), "S2②: prepareForReplay 不得复位 cancelled");
  ok(replayBlock.includes("if (this.cancelled || this.finished || this.conn.isClosed())"), "S2②: 重放前必须检查 cancelled/conn");
  const failAuth = between(loopback, "private failUnauthorized(exchange: ProxyExchange): void {", "private notifyFatal(reason: string): void {");
  ok(failAuth.includes("exchange.cancelled || exchange.conn.isClosed()"), "S2②: 浏览器已关不得判 unauthorized");
}
ok(webtunnel.includes("sendOrphanWebClose()") && webtunnel.includes("attempt === this.openAttempt"), "S2③: 停止后成功的 web.session 必须补 web.close");
ok(webtunnel.includes("throw new Error('host-offline')") && webtunnel.includes("raw.startsWith('peer mode unknown')"), "S1: host 未加入/未 online → host-offline");
ok(webremote.includes("if (isWebUnavailableMessage(msg))") && webremote.includes("hostOfflineRetry"), "S1: 仅六种 web-unavailable 标不可用；host-offline 可重试");
ok(webtunnel.includes("this.sendHead") || webtunnel.includes("sendHead(head: string)"), "client-idle: sendHead 路径存在");

// S3：合成 503 只通过 sendHttpError → noteErrorStatus 计一次（不得再手写 status503 += 1）。
{
  const idx = loopback.indexOf("sendHttpError(503)");
  ok(idx >= 0, "S3: 满队必须回 503");
  const near = loopback.slice(Math.max(0, idx - 220), idx);
  ok(!near.includes("status503 += 1"), "S3: 满队 503 不得重复自增 status503");
}

// S4：三类缓冲共享 8MiB 预算；超限计数落点存在。
ok(webtunnel.includes("private bufferBudgetValue: WebTunnelBufferBudget = new WebTunnelBufferBudget(MAX_BUFFERED_BYTES)"), "S4: WebTunnelClient 必须持有共享 8MiB 预算");
ok(loopback.includes("bufferBudget(): WebTunnelBufferBudget") && loopback.includes("this.proxy.bufferBudget()"), "S4: 连接/交换必须共享 tunnel 的缓冲预算");
ok(loopback.includes("onExchangeBufferOverflow") && loopback.includes("bufferOverflows += 1"), "S4: 超限必须 abort(client-abort)+502/断连并计数");

// S9：relayCaps 字段注释不得重复。
{
  const docs = (link.match(/\/\*\* 当前连接 `welcome\.caps`/g) || []).length;
  ok(docs === 1, `S9: relayCaps 文档注释只允许 1 份，实际 ${docs}`);
}
ok(page.includes("retryFailed()") && page.includes("Button('重试')"), "S6: failed 覆盖层必须提供重试");
ok(page.includes("code === -3") && page.includes("loadError = '';"), "S7: ERR_ABORTED 忽略 + loadUrl 前清 loadError");
{
  const loadBlock = between(page, "private loadWebUrl(url: string): void {", "private handleBackPress(): boolean {");
  ok(loadBlock.includes("this.loadError = '';"), "S7: loadWebUrl 必须先清 loadError");
}
{
  const seqGapAborts = [...webtunnel.matchAll(/localAbortStream\(stream, 'seq-gap'\)/g)];
  ok(seqGapAborts.length === 1, `S8: localAbortStream(seq-gap) 只允许出现在 seq 连续性检查一处，实际 ${seqGapAborts.length}`);
  const clientAbortAborts = [...webtunnel.matchAll(/localAbortStream\(stream, 'client-abort'\)/g)];
  ok(clientAbortAborts.length >= 2, "S8: 非 canonical/超 chunk/越窗等入站违例必须用 client-abort");
  const seqIdx = seqGapAborts[0].index;
  const near = webtunnel.slice(seqIdx - 260, seqIdx);
  ok(near.includes("stream.recvSeq + 1"), "S8: 唯一 seq-gap 必须紧跟 seq 连续性判断");
}

// ---------------------------------------------------------------------------
// 3) Web 不可变静态资源内存缓存（2026-12-28）
// ---------------------------------------------------------------------------
{
  const cachePlan = APP_ETS_ROOT === join(HERE, "entry/src/main/ets")
    ? webAssetCachePlan
    : await import(pathToFileURL(join(APP_ETS_ROOT, "model/webassetcache-plan.ts")).href);
  const cachePlanSrc = readApp("model/webassetcache-plan.ts");
  const cacheWrapperSrc = readApp("model/webassetcache.ets");

  // --- key 派生：host identity（channel）+ 上游 target（path+query）+ Accept-Encoding ---
  const k1 = cachePlan.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=1", "gzip, deflate, br");
  ok(typeof k1 === "string" && k1.length > 0, "cache key: 合法输入必须生成 key");
  ok(k1 === cachePlan.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=1", "gzip, deflate, br"),
    "cache key: 相同 channel/target/Accept-Encoding 必须稳定");
  ok(k1 !== cachePlan.deriveWebAssetCacheKey("chan-B", "/assets/index.js?v=1", "gzip, deflate, br"),
    "cache key: 不同 host identity（channel）必须不同 key");
  ok(k1 !== cachePlan.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=2", "gzip, deflate, br"),
    "cache key: 不同 query 必须不同 key");
  ok(k1 !== cachePlan.deriveWebAssetCacheKey("chan-A", "/assets/index.js?v=1", "br"),
    "cache key: 不同 Accept-Encoding 必须不同 key");
  ok(cachePlan.deriveWebAssetCacheKey("", "/assets/index.js", "gzip") === null,
    "cache key: 无 host identity 必须返回 null（禁用缓存，不得兜底）");
  ok(cachePlan.deriveWebAssetCacheKey("chan-A", "", "gzip") === null,
    "cache key: 空 target 必须返回 null");
  ok(cachePlan.deriveWebAssetCacheKey("chan-A", "assets/index.js", "gzip") === null,
    "cache key: 非 origin-form target 必须返回 null");

  // --- 请求侧可缓存性 ---
  const cacheReq = (method, target, headers = []) => method + " " + target + " HTTP/1.1\r\n" +
    (headers.length > 0 ? headers.join("\r\n") + "\r\n" : "") + "\r\n";
  const analyze = (method, target, headers = [], isWs = false, bodyMode = "none", bodyRemaining = 0) =>
    cachePlan.analyzeWebAssetRequest(cacheReq(method, target, headers), method, target, isWs, bodyMode, bodyRemaining);
  const riGet = analyze("GET", "/app.js", ["Host: 127.0.0.1:1", "Accept-Encoding: gzip, br"]);
  ok(riGet.eligible && riGet.target === "/app.js" && riGet.acceptEncoding === "gzip, br",
    "请求分析: 普通 GET 可缓存并提取 target/Accept-Encoding");
  ok(!riGet.hasRange && !riGet.noCache, "请求分析: 无 Range/无缓存禁用");
  ok(analyze("GET", "/app.js", ["Accept-Encoding: gzip", "Accept-Encoding: br"]).acceptEncoding === "gzip, br",
    "请求分析: 多行 Accept-Encoding 合并");
  ok(analyze("GET", "/app.js", []).acceptEncoding === "", "请求分析: 缺 Accept-Encoding 记空串");
  ok(!analyze("HEAD", "/app.js").eligible, "请求分析: HEAD 不可缓存");
  ok(!analyze("POST", "/app.js").eligible, "请求分析: POST 不可缓存");
  ok(!analyze("get", "/app.js").eligible, "请求分析: 非精确 GET 不可缓存");
  ok(!analyze("GET", "/app.js", [], true).eligible, "请求分析: ws 升级请求不可缓存");
  const riRange = analyze("GET", "/app.js", ["Range: bytes=0-1"]);
  ok(riRange.hasRange && !riRange.eligible, "请求分析: Range 请求不可缓存");
  const riNoCache = analyze("GET", "/app.js", ["Cache-Control: max-age=60, no-cache"]);
  ok(riNoCache.noCache && !riNoCache.eligible, "请求分析: Cache-Control no-cache 不可缓存");
  ok(!analyze("GET", "/app.js", ["Cache-Control: no-store"]).eligible,
    "请求分析: Cache-Control no-store 不可缓存");
  ok(!analyze("GET", "/app.js", ["Cache-Control: NO-CACHE"]).eligible,
    "请求分析: Cache-Control 大小写不敏感");
  ok(!analyze("GET", "/app.js", ["Pragma: no-cache"]).eligible, "请求分析: Pragma no-cache 不可缓存");
  ok(analyze("GET", "/app.js", ["Cache-Control: max-age=60"]).eligible,
    "请求分析: 普通 max-age 请求仍可缓存");
  ok(!analyze("GET", "/app.js", [], false, "chunked", 0).eligible,
    "请求分析: 带 chunked 请求体不可缓存");
  ok(!analyze("GET", "/app.js", [], false, "length", 5).eligible,
    "请求分析: 带非空请求体不可缓存");
  ok(analyze("GET", "/app.js", [], false, "length", 0).eligible,
    "请求分析: Content-Length 0 仍可缓存");

  // --- 响应侧可缓存性矩阵 ---
  const cacheResp = (status, headers) => "HTTP/1.1 " + status + " OK\r\n" +
    (headers.length > 0 ? headers.join("\r\n") + "\r\n" : "") + "\r\n";
  const decide = (method, status, headers) =>
    cachePlan.decideWebAssetResponseCacheability(method, status, cacheResp(status, headers));
  const jsHeaders = [
    "Content-Type: text/javascript; charset=utf-8",
    "Cache-Control: public, max-age=31536000, immutable",
    "Content-Length: 5",
  ];
  const dJs = decide("GET", 200, jsHeaders);
  ok(dJs.cacheable && dJs.immutable && dJs.maxAgeSeconds === 31536000,
    "响应判定: JS + immutable/max-age 可缓存");
  ok(decide("GET", 200, ["Content-Type: text/css", "Cache-Control: public, max-age=3600"]).cacheable,
    "响应判定: CSS + max-age=3600 可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css", "Cache-Control: public, max-age=3599"]).cacheable,
    "响应判定: max-age<3600 不可缓存");
  ok(decide("GET", 200, ["Content-Type: text/css", "Cache-Control: immutable"]).cacheable,
    "响应判定: 仅 immutable 可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css"]).cacheable,
    "响应判定: 无 Cache-Control 不可缓存");
  ok(!decide("GET", 404, jsHeaders).cacheable, "响应判定: 非 200 不可缓存");
  ok(!decide("GET", 206, jsHeaders).cacheable, "响应判定: 206 不可缓存");
  ok(!decide("GET", 304, jsHeaders).cacheable, "响应判定: 304 不可缓存");
  ok(!decide("HEAD", 200, jsHeaders).cacheable, "响应判定: HEAD 不可缓存");
  ok(!decide("POST", 200, jsHeaders).cacheable, "响应判定: POST 不可缓存");
  ok(!decide("GET", 200, [...jsHeaders, "Set-Cookie: sid=1"]).cacheable,
    "响应判定: 含 Set-Cookie 不可缓存");
  ok(!decide("GET", 200, [...jsHeaders, "Set-Cookie2: sid=1"]).cacheable,
    "响应判定: 含 Set-Cookie2 不可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css", "Cache-Control: public, max-age=3600, no-store"]).cacheable,
    "响应判定: no-store 不可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css", "Cache-Control: no-cache, immutable"]).cacheable,
    "响应判定: no-cache 不可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css", "Cache-Control: private, max-age=3600"]).cacheable,
    "响应判定: private 不可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css", "Cache-Control: public, max-age=0"]).cacheable,
    "响应判定: max-age=0 不可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css", "Cache-Control: max-age=0, immutable"]).cacheable,
    "响应判定: max-age=0 即使带 immutable 也不可缓存");
  ok(!decide("GET", 200, ["Content-Type: text/css", "Cache-Control: max-age=abc, immutable"]).cacheable,
    "响应判定: 非法 max-age 不可缓存");
  for (const [ct, expected] of [
    ["text/javascript", true],
    ["application/javascript", true],
    ["text/css; charset=UTF-8", true],
    ["font/woff2", true],
    ["image/png", true],
    ["image/svg+xml", true],
    ["application/wasm", true],
    ["text/html", false],
    ["application/json", false],
    ["text/plain", false],
    ["application/octet-stream", false],
  ]) {
    ok(cachePlan.isWebAssetCacheableContentType(ct) === expected,
      `响应判定: 内容类型 ${ct} 应为 ${expected ? "可缓存" : "不可缓存"}`);
  }
  ok(!decide("GET", 200, ["Content-Type: text/html", "Cache-Control: public, max-age=31536000"]).cacheable,
    "响应判定: HTML 不可缓存");
  ok(!decide("GET", 200, ["Cache-Control: public, max-age=31536000"]).cacheable,
    "响应判定: 缺 Content-Type 不可缓存");

  // --- 响应体长度约束 / 新鲜度 ---
  ok(cachePlan.responseBodyLengthConstraint(cacheResp(200, ["Content-Length: 5"])) === 5,
    "长度约束: 单个合法 CL");
  ok(cachePlan.responseBodyLengthConstraint(cacheResp(200, ["Content-Length: 5", "Content-Length: 5"])) === 5,
    "长度约束: 重复相同 CL");
  ok(cachePlan.responseBodyLengthConstraint(cacheResp(200, ["Content-Length: 5", "Content-Length: 6"])) === -2,
    "长度约束: 冲突 CL 不得缓存");
  ok(cachePlan.responseBodyLengthConstraint(cacheResp(200, ["Content-Length: 5x"])) === -2,
    "长度约束: 非法 CL 不得缓存");
  ok(cachePlan.responseBodyLengthConstraint(cacheResp(200, [])) === -1, "长度约束: 无 CL 返回 -1");
  ok(cachePlan.responseBodyLengthConstraint(cacheResp(200, ["Transfer-Encoding: chunked", "Content-Length: 5"])) === -1,
    "长度约束: TE 存在时不按 CL 校验");
  ok(cachePlan.isWebAssetCacheFresh(true, 0, 0, 999999999999) === true,
    "新鲜度: immutable 进程内一直新鲜");
  ok(cachePlan.isWebAssetCacheFresh(false, 3600, 1000, 1000 + 3599999) === true,
    "新鲜度: max-age 内新鲜");
  ok(cachePlan.isWebAssetCacheFresh(false, 3600, 1000, 1000 + 3600000) === false,
    "新鲜度: max-age 到期失效");
  ok(cachePlan.isWebAssetCacheFresh(false, 0, 1000, 1000) === false,
    "新鲜度: max-age=0 不新鲜");

  // --- LRU 淘汰规划 ---
  const meta = (key, bytes, lastUsed) => ({ key, bytes, lastUsed });
  const fitPlan = cachePlan.planWebAssetCacheEviction(
    [meta("a", 10, 1), meta("b", 20, 2)], "c", 30, 100, 50, 10);
  ok(fitPlan.allowed && fitPlan.evictKeys.length === 0, "LRU: 容量内不淘汰");
  const totalPlan = cachePlan.planWebAssetCacheEviction(
    [meta("a", 30, 1), meta("c", 20, 2), meta("b", 30, 3)], "new", 50, 100, 100, 10);
  ok(totalPlan.allowed && totalPlan.evictKeys.length === 1 && totalPlan.evictKeys[0] === "a",
    "LRU: 总字节超限淘汰最久未用");
  const countPlan = cachePlan.planWebAssetCacheEviction(
    [meta("a", 1, 5), meta("b", 1, 2), meta("c", 1, 9)], "new", 1, 1000, 100, 3);
  ok(countPlan.allowed && countPlan.evictKeys.length === 1 && countPlan.evictKeys[0] === "b",
    "LRU: 条目数超限淘汰最久未用");
  const multiPlan = cachePlan.planWebAssetCacheEviction(
    [meta("a", 40, 1), meta("b", 40, 2), meta("c", 40, 3)], "new", 60, 100, 100, 10);
  ok(multiPlan.allowed && multiPlan.evictKeys.length === 2 &&
    multiPlan.evictKeys[0] === "a" && multiPlan.evictKeys[1] === "b",
    "LRU: 需多淘汰时按 lastUsed 升序");
  const replacePlan = cachePlan.planWebAssetCacheEviction(
    [meta("same", 80, 1), meta("other", 10, 2)], "same", 80, 90, 100, 10);
  ok(replacePlan.allowed && replacePlan.evictKeys.length === 0,
    "LRU: 同 key 替换不重复计数、不淘汰自己");
  const tooBigPlan = cachePlan.planWebAssetCacheEviction([], "new", 101, 1000, 100, 10);
  ok(!tooBigPlan.allowed && tooBigPlan.evictKeys.length === 0, "LRU: 超单项上限拒绝且不淘汰");
  const exactPlan = cachePlan.planWebAssetCacheEviction(
    [meta("a", 40, 1), meta("b", 40, 2)], "c", 20, 100, 100, 3);
  ok(exactPlan.allowed && exactPlan.evictKeys.length === 0, "LRU: 恰好等于上限允许");
  ok(cachePlan.WEB_ASSET_CACHE_TOTAL_BYTES === 32 * 1024 * 1024 &&
    cachePlan.WEB_ASSET_CACHE_ENTRY_BYTES === 12 * 1024 * 1024 &&
    cachePlan.WEB_ASSET_CACHE_MAX_ENTRIES === 256,
    "缓存上限: 32MiB / 12MiB / 256 项");

  // --- 源码防回退：gate 先行、共享状态机回放、原始头保存、有界内存、统计与日志安全 ---
  const parseBlock = between(loopback, "parseRequestHead(headBytes: Uint8Array): ParsedRequest {",
    "private onAccept(conn: socket.TCPSocketConnection): void {");
  const gateIdx = parseBlock.indexOf("gateHttpRequest(");
  const analyzeIdx = parseBlock.indexOf("analyzeWebAssetRequest(");
  ok(gateIdx >= 0 && analyzeIdx > gateIdx, "缓存: 必须先通过 gate 才分析/派生缓存 key");
  ok(parseBlock.includes("if (!decision.ok)") && parseBlock.indexOf("if (!decision.ok)") < analyzeIdx,
    "缓存: gate 拒绝分支先于缓存分析返回");
  ok(loopback.includes("deriveWebAssetCacheKey(this.hostIdentity, requestInfo.target, requestInfo.acceptEncoding)"),
    "缓存: key 由 hostIdentity + 上游 target + Accept-Encoding 组成");
  ok(loopback.includes("this.hostIdentity = hostIdentity;"), "缓存: 代理保存传入的宿主身份");
  ok(webremote.includes("connectionStore.activeProfile()") && webremote.includes("profile.channel.trim()"),
    "缓存: 宿主身份取自当前远程档案的 channel");
  ok(webremote.includes("this.assetCache") && webremote.includes("new WebAssetCache()"),
    "缓存: 由 WebRemoteController 跨会话持有");
  ok(!loopback.includes("new WebAssetCache("), "缓存: 代理不得自行新建缓存");
  const enqueueBlock = between(loopback, "enqueueOrStart(exchange: ProxyExchange): void {",
    "private startExchangeStream(");
  const stopIdx = enqueueBlock.indexOf("if (this.stopping || this.closed) {");
  const lookupIdx = enqueueBlock.indexOf("this.assetCache.lookup(");
  const limitsIdx = enqueueBlock.indexOf("const limits = this.tunnel.getLimits();");
  const startIdx = enqueueBlock.indexOf("this.startExchangeStream(exchange);");
  ok(stopIdx >= 0 && lookupIdx > stopIdx && lookupIdx < limitsIdx && limitsIdx < startIdx,
    "缓存: 命中查找在停止检查之后、开流/排队之前");
  ok(enqueueBlock.includes("exchange.attachCachedResponse(cached);") &&
    enqueueBlock.indexOf("exchange.attachCachedResponse(cached);") < limitsIdx,
    "缓存: 命中后直接返回，不开隧道流/不占 stream id");
  const replayBlock = between(loopback, "replayCachedIfPending(): void {",
    "discardCacheCapture(): void {");
  ok(replayBlock.includes("this.handleData(entry.head);") &&
    replayBlock.includes("this.handleData(sliceCopy(body, off, end));") &&
    replayBlock.includes("this.handleEof();"),
    "缓存: 回放复用 handleData/handleEof 状态机（不手写第二套 writer）");
  const fwdBlock = between(loopback, "private forwardBytesToBrowser(data: Uint8Array, ackBytes: number): void {",
    "private handleData(data: Uint8Array): void {");
  ok(/if\s*\(!this\.cacheReplay\)\s*\{\s*\/\/[^\n]*\n\s*this\.proxy\.noteBytesDown\(ackBytes\);\s*\}/.test(fwdBlock),
    "缓存: 回放不得把缓存字节计入 bytesDown");
  const processBlock = between(loopback, "private processResponseBuffer(): void {",
    "private handleEof(): void {");
  ok(processBlock.includes("decideWebAssetResponseCacheability(this.method") &&
    processBlock.includes("this.beginCacheCapture(headBytes, cacheDecision, Date.now());"),
    "缓存: 响应判定用原始上游头并保存原始 headBytes");
  ok(!processBlock.includes("beginCacheCapture(bytesOfLatin1(rewritten.text)"),
    "缓存: 保存的是 Connection 调整前的原始响应头");
  ok(processBlock.includes("this.appendCacheBody(rest);"),
    "缓存: 响应头同包的 body 字节也进入捕获");
  const eofBlock = between(loopback, "private handleEof(): void {", "private handleAbort(reason: string, byHost: boolean): void {");
  ok(eofBlock.includes("if (this.cacheCaptureActive)") && eofBlock.includes("this.finishCacheCapture();"),
    "缓存: 仅在完整 eof 时落缓存");
  ok([...loopback.matchAll(/this\.finishCacheCapture\(\);/g)].length === 1,
    "缓存: finishCacheCapture 只能出现在 handleEof 一处");
  const appendBlock = between(loopback, "private appendCacheBody(data: Uint8Array): void {",
    "/** 仅在宿主→客户端 eof");
  ok(appendBlock.includes("WEB_ASSET_CACHE_ENTRY_BYTES") && appendBlock.includes("this.discardCacheCapture();"),
    "缓存: 响应体超单项上限时放弃缓存");
  ok(cacheWrapperSrc.includes("new Map<string, WebAssetCacheEntry>()") &&
    cacheWrapperSrc.includes("planWebAssetCacheEviction(metas, key, entryBytes") &&
    cacheWrapperSrc.includes("WEB_ASSET_CACHE_TOTAL_BYTES") &&
    cacheWrapperSrc.includes("WEB_ASSET_CACHE_ENTRY_BYTES") &&
    cacheWrapperSrc.includes("WEB_ASSET_CACHE_MAX_ENTRIES"),
    "缓存: 状态封装使用 Map + 字节记账 + 纯 LRU 规划 + 硬上限");
  ok(cacheWrapperSrc.includes("entryBytes > this.perEntryCapBytes || entryBytes > this.totalCapBytes") &&
    cacheWrapperSrc.includes("if (!plan.allowed)"), "缓存: 超上限拒绝且规划不通过不插入");
  ok(!cacheWrapperSrc.includes("logDshrc(") && !cachePlanSrc.includes("logDshrc("),
    "缓存: 缓存模块不得输出日志/key");
  ok(loopback.includes("cacheHits: number;") && loopback.includes("cacheStores: number;") &&
    loopback.includes("cacheBytes: number;") && loopback.includes("cacheStats.hits") &&
    loopback.includes("cacheStats.stores") && loopback.includes("cacheStats.bytes"),
    "缓存: 代理 stats 暴露 cacheHits/cacheStores/cacheBytes");
  ok(webremote.includes("cacheHits=") && webremote.includes("cacheStores=") && webremote.includes("cacheBytes=") &&
    [...webremote.matchAll(/cacheHits=/g)].length >= 2,
    "缓存: webstats 日志行（含无代理分支）包含 cacheHits/cacheStores/cacheBytes");
}

// 4) 网络状态以隧道为准（2026-12-28）：固定常量脚本；隧道就绪时把页面纠正回在线
//    （首次无条件一次 / 每出现新的 offline 事件 / 自报离线按窗口与安全网）。
{
  const probeDecl = page.match(/const JS_NET_PROBE: string =([\s\S]*?);\n/);
  ok(probeDecl !== null, "网络状态: 必须声明固定常量 JS_NET_PROBE");
  const probeSrc = probeDecl === null ? "" : probeDecl[1];
  ok(probeSrc.includes("navigator.onLine") && probeSrc.includes('addEventListener("offline"') &&
    probeSrc.includes('addEventListener("online"') && probeSrc.includes("String(navigator.onLine)"),
    "网络状态: JS_NET_PROBE 必须读 navigator.onLine 并计数 online/offline 事件");
  ok(!probeSrc.includes("${") && !probeSrc.includes("`"),
    "网络状态: JS_NET_PROBE 不得含模板插值（只允许编译期常量）");
  ok(page.includes(`const JS_DISPATCH_ONLINE: string = 'window.dispatchEvent(new Event("online"))';`),
    "网络状态: JS_DISPATCH_ONLINE 必须是固定常量（向页面派发 online 事件）");
  const runCalls = [...page.matchAll(/runJavaScript\(([^)]*)\)/g)].map((m) => m[1].trim());
  ok(runCalls.length === 2, `网络状态: runJavaScript 只能有两个调用点，实际 ${runCalls.length}`);
  ok(runCalls.every((arg) => arg === "JS_NET_PROBE" || arg === "JS_DISPATCH_ONLINE"),
    "网络状态: runJavaScript 只允许传固定常量脚本（不得拼接任何动态内容/用户数据）");
  const syncBlock = between(page, "private syncNavigatorOnline(): void {", "private dispatchOnline(reason: string): void {");
  ok(syncBlock.includes("this.remoteState !== 'ready'") &&
    syncBlock.includes("online = parts[0] === 'true'") &&
    syncBlock.includes("newOffline") &&
    syncBlock.includes("this.dispatchOnline(reason);"),
    "网络状态: 只有隧道就绪才纠正，且按首次/新 offline 事件/自报离线触发");
  ok(page.includes("this.stopOnlineWatch();") && page.includes("this.startOnlineWatch();"),
    "网络状态: 轮询必须在页面开始/隐藏时停、页面加载完成后启");
  ok(!page.includes("javaScriptProxy") && !page.includes("registerJavaScriptProxy"),
    "网络状态: 仍不得注入任何 JS 桥");
}

// 5) 根容器底色对齐 DSH 壳 body（2026-12-28）：有浮层回落 bg_base，否则 web_shell_bg；颜色只在 resources。
{
  ok(page.includes(".backgroundColor(this.rootBackground())"), "底色: 根容器必须用 rootBackground()");
  ok(page.includes("return $r('app.color.web_shell_bg');") && page.includes("return $r('app.color.bg_base');"),
    "底色: rootBackground() 必须在 web_shell_bg 与 bg_base 之间切换");
  const baseColors = readFileSync(join(HERE, "entry/src/main/resources/base/element/color.json"), "utf8");
  const darkColors = readFileSync(join(HERE, "entry/src/main/resources/dark/element/color.json"), "utf8");
  ok(/"name": "web_shell_bg", "value": "#FFFFFF"/.test(baseColors),
    "底色: 浅色 web_shell_bg 必须是 #FFFFFF（DSH 壳 body 底色）");
  ok(/"name": "web_shell_bg", "value": "#151517"/.test(darkColors),
    "底色: 深色 web_shell_bg 必须是 #151517（DSH 壳 body 底色）");
}

// ---------------------------------------------------------------------------
// 6) Web 静态资源缓存磁盘持久化（2026-12-28）
// ---------------------------------------------------------------------------
{
  const cachePlan = APP_ETS_ROOT === join(HERE, "entry/src/main/ets")
    ? webAssetCachePlan
    : await import(pathToFileURL(join(APP_ETS_ROOT, "model/webassetcache-plan.ts")).href);
  const cachePlanSrc = readApp("model/webassetcache-plan.ts");
  const cacheWrapperSrc = readApp("model/webassetcache.ets");
  const entryAbility = readApp("entryability/EntryAbility.ets");
  const bytesEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  // --- 记录 round-trip + 小端布局 ---
  const key = "chan-A|/assets/plugins/bundle.js?v=1|gzip, br 中文";
  const keyBytes = new TextEncoder().encode(key);
  const head = new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Type: text/javascript\r\nCache-Control: public, max-age=31536000, immutable\r\n\r\n");
  const body = new Uint8Array(257);
  for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;
  const storedAtMs = 1798400000123;
  const raw = cachePlan.encodeWebAssetCacheRecord(key, storedAtMs, true, 31536000, head, body);
  ok(raw instanceof Uint8Array, "持久化: encode 返回 Uint8Array");
  ok(raw.length === 44 + keyBytes.length + head.length + body.length,
    "持久化: 记录总长 = 44 + keyLen + headLen + bodyLen");
  ok(raw[0] === 0x44 && raw[1] === 0x41 && raw[2] === 0x43 && raw[3] === 0x31,
    "持久化: magic = DAC1");
  ok(raw[4] === 1 && raw[5] === 0 && raw[6] === 0 && raw[7] === 0, "持久化: version=1 小端 u32");
  ok(raw[8] === (keyBytes.length & 0xff) && raw[9] === ((keyBytes.length >>> 8) & 0xff),
    "持久化: keyLen 小端 u32");
  ok(raw[12] === (storedAtMs % 256) && raw[16] === (Math.floor(storedAtMs / 4294967296) % 256),
    "持久化: storedAtMs 小端 u64");
  ok(raw[20] === (31536000 % 256) && raw[28] === 1 && raw[29] === 0 && raw[30] === 0 && raw[31] === 0,
    "持久化: maxAgeSeconds u64 + immutable u32");
  ok(raw[32] === (head.length & 0xff) && raw[36] === (body.length & 0xff),
    "持久化: headLen/bodyLen 小端 u32");
  const hash = cachePlan.webAssetCacheKeyHash(key);
  ok(/^[0-9a-f]{16}$/.test(hash), "持久化: key hash 为 16 位小写 hex");
  ok(cachePlan.webAssetCacheFileName(key) === hash + ".bin", "持久化: 文件名 = hash.bin");
  const decoded = cachePlan.decodeWebAssetCacheRecord(raw, hash);
  ok(decoded !== null && decoded.key === key && decoded.storedAtMs === storedAtMs &&
    decoded.immutable === true && decoded.maxAgeSeconds === 31536000,
    "持久化: decode round-trip 字段一致");
  ok(decoded !== null && bytesEqual(decoded.head, head) && bytesEqual(decoded.body, body),
    "持久化: decode round-trip head/body 字节一致");
  ok(cachePlan.webAssetCacheKeyHash(key) === cachePlan.webAssetCacheKeyHash(key),
    "持久化: key hash 稳定");
  ok(cachePlan.webAssetCacheKeyHash(key) !== cachePlan.webAssetCacheKeyHash(key + "x"),
    "持久化: 不同 key 不同 hash");
  ok(cachePlan.webAssetCacheFileName("a/b?c=1") === cachePlan.webAssetCacheFileName("a/b?c=1") &&
    !cachePlan.webAssetCacheFileName("a/b?c=1").includes("/") &&
    !cachePlan.webAssetCacheFileName("a/b?c=1").includes("?"),
    "持久化: 文件名不含 key/path/query");
  const raw2 = cachePlan.encodeWebAssetCacheRecord("chan-B|/a.css|gzip", 123, false, 3600, head, new Uint8Array(0));
  const dec2 = raw2 === null ? null : cachePlan.decodeWebAssetCacheRecord(raw2, cachePlan.webAssetCacheKeyHash("chan-B|/a.css|gzip"));
  ok(dec2 !== null && dec2.immutable === false && dec2.maxAgeSeconds === 3600 && dec2.body.length === 0,
    "持久化: immutable=false / 空 body round-trip");
  ok(cachePlan.encodeWebAssetCacheRecord("", 0, true, 1, head, body) === null, "持久化: 空 key 拒绝编码");
  ok(cachePlan.encodeWebAssetCacheRecord("k", -1, true, 1, head, body) === null, "持久化: 负 storedAtMs 拒绝编码");
  ok(cachePlan.encodeWebAssetCacheRecord("k", 0, true, -1, head, body) === null, "持久化: 负 maxAge 拒绝编码");

  // --- 损坏/截断/尾随/校验/文件名 hash 不符矩阵 ---
  const badMagic = raw.slice(); badMagic[0] ^= 0xff;
  ok(cachePlan.decodeWebAssetCacheRecord(badMagic, hash) === null, "持久化: 坏 magic 返回 null");
  const badVersion = raw.slice(); badVersion[4] = 2;
  ok(cachePlan.decodeWebAssetCacheRecord(badVersion, hash) === null, "持久化: 坏 version 返回 null");
  ok(cachePlan.decodeWebAssetCacheRecord(raw.slice(0, raw.length - 1), hash) === null, "持久化: 截断 1 字节返回 null");
  ok(cachePlan.decodeWebAssetCacheRecord(raw.slice(0, 10), hash) === null, "持久化: 头部截断返回 null");
  ok(cachePlan.decodeWebAssetCacheRecord(new Uint8Array(0), hash) === null, "持久化: 空记录返回 null");
  const trailing = new Uint8Array(raw.length + 1); trailing.set(raw); trailing[raw.length] = 0;
  ok(cachePlan.decodeWebAssetCacheRecord(trailing, hash) === null, "持久化: 尾随垃圾字节返回 null");
  const badHeadLen = raw.slice(); badHeadLen[32] = (badHeadLen[32] + 1) & 0xff;
  ok(cachePlan.decodeWebAssetCacheRecord(badHeadLen, hash) === null, "持久化: 长度不匹配返回 null");
  const badPayload = raw.slice(); badPayload[raw.length - 5] ^= 0x01;
  ok(cachePlan.decodeWebAssetCacheRecord(badPayload, hash) === null, "持久化: payload 篡改 checksum 不符返回 null");
  const badChecksum = raw.slice(); badChecksum[raw.length - 1] ^= 0x01;
  ok(cachePlan.decodeWebAssetCacheRecord(badChecksum, hash) === null, "持久化: checksum 篡改返回 null");
  ok(cachePlan.decodeWebAssetCacheRecord(raw, cachePlan.webAssetCacheKeyHash("other-key")) === null,
    "持久化: key 与文件名 hash 不符返回 null");
  const badImmutable = raw.slice(); badImmutable[28] = 2;
  ok(cachePlan.decodeWebAssetCacheRecord(badImmutable, hash) === null, "持久化: 非法 immutable 标志返回 null");
  for (const n of [0, 1, 4, 43, 44, 100]) {
    ok(cachePlan.decodeWebAssetCacheRecord(new Uint8Array(n).fill(0xff), hash) === null,
      `持久化: 任意坏字节长度 ${n} 返回 null 不抛异常`);
  }

  // --- 源码不变量 ---
  ok(!/\bBuffer\b/.test(cachePlanSrc) && !/^\s*import\s/m.test(cachePlanSrc),
    "持久化: 记录编解码纯 TS（无 Node Buffer / 无任何 import 平台依赖）");
  ok(cachePlanSrc.includes("encodeWebAssetCacheRecord") && cachePlanSrc.includes("decodeWebAssetCacheRecord") &&
    cachePlanSrc.includes("webAssetCacheFileName") && cachePlanSrc.includes("webAssetCacheKeyHash"),
    "持久化: 纯函数导出 encode/decode/filename hash");
  ok(cacheWrapperSrc.includes("import { fileIo as fs } from '@kit.CoreFileKit';"),
    "持久化: .ets 从 @kit.CoreFileKit 引入 fs");
  ok(cacheWrapperSrc.includes("fs.openSync(tmpPath") && cacheWrapperSrc.includes("fs.writeSync") &&
    cacheWrapperSrc.includes("fs.closeSync") && cacheWrapperSrc.includes("fs.renameSync(tmpPath, finalPath)"),
    "持久化: 写入 temp 文件后 rename 原子替换");
  const writeBlock = between(cacheWrapperSrc, "function webAssetCacheWriteFileAtomic(", "export class WebAssetCache {");
  ok(writeBlock.indexOf("fs.openSync(tmpPath") >= 0 &&
    writeBlock.indexOf("fs.openSync(tmpPath") < writeBlock.indexOf("fs.closeSync") &&
    writeBlock.indexOf("fs.closeSync") < writeBlock.indexOf("fs.renameSync(tmpPath, finalPath)"),
    "持久化: 写入/关闭/rename 顺序正确");
  ok(!writeBlock.includes("fs.openSync(finalPath"), "持久化: 不得直接写最终文件（必须 temp+rename）");
  ok(cacheWrapperSrc.includes("const tmpPath: string = finalPath + '.tmp';"),
    "持久化: 临时文件名为最终文件 + .tmp");
  const attachBlock = between(cacheWrapperSrc, "attachStorage(dir: string): void {", "ensureLoaded(): void {");
  ok(!attachBlock.includes("fs.") && !attachBlock.includes("this.ensureLoaded("),
    "持久化: attachStorage 只记录目录，不读盘/不提前加载");
  const ctorBlock = between(cacheWrapperSrc, "constructor(totalCapBytes: number = WEB_ASSET_CACHE_TOTAL_BYTES,", "attachStorage(dir: string): void {");
  ok(!ctorBlock.includes("fs.") && !ctorBlock.includes("this.ensureLoaded("),
    "持久化: 构造缓存不触碰磁盘/不加载");
  const lookupBlock = between(cacheWrapperSrc, "lookup(key: string, nowMs: number): WebAssetCacheEntry | null {", "store(key: string, head: Uint8Array, body: Uint8Array");
  ok(lookupBlock.includes("this.ensureLoaded();") && lookupBlock.includes("this.deleteDiskEntry(key);"),
    "持久化: lookup 首次懒加载且过期条目删除磁盘文件");
  const storeBlock = between(cacheWrapperSrc, "store(key: string, head: Uint8Array, body: Uint8Array", "private removeMemoryEntry(");
  ok(storeBlock.includes("this.ensureLoaded();") && storeBlock.includes("this.deleteDiskEntry(victimKey);") &&
    storeBlock.includes("webAssetCacheWriteFileAtomic(finalPath, tmpPath, recordBytes)"),
    "持久化: store 首次懒加载、淘汰删除文件、成功后原子落盘");
  ok(storeBlock.indexOf("this.entries.set(key, entry);") < storeBlock.indexOf("webAssetCacheWriteFileAtomic("),
    "持久化: 内存成功后再落盘（磁盘失败不影响内存缓存）");
  const ensureBlock = between(cacheWrapperSrc, "ensureLoaded(): void {", "lookup(key: string, nowMs: number): WebAssetCacheEntry | null {");
  ok(ensureBlock.includes("if (this.loadAttempted) {") && ensureBlock.includes("if (this.storageDir.length === 0) {") &&
    ensureBlock.includes("this.loadAttempted = true;"),
    "持久化: 懒加载只尝试一次；无 context（storageDir 空）保持纯内存");
  ok(ensureBlock.includes("decodeWebAssetCacheRecord(raw, expectedHash)") &&
    ensureBlock.includes("this.perEntryCapBytes") && ensureBlock.includes("this.totalCapBytes") &&
    ensureBlock.includes("this.maxEntries") && ensureBlock.includes("this.unlinkPathBestEffort") &&
    ensureBlock.includes("a.record.storedAtMs") && ensureBlock.includes("b.record.storedAtMs"),
    "持久化: 加载校验记录/文件名 hash 并按同一 caps + storedAtMs LRU 删除超限文件");
  ok(ensureBlock.includes("this.unlinkPathBestEffort(fullPath)") && ensureBlock.includes("name.endsWith('.tmp')"),
    "持久化: 损坏/不可读/残留临时文件 best-effort 删除");
  const clearBlock = between(cacheWrapperSrc, "clear(): void {", "stats(): WebAssetCacheStats {");
  ok(clearBlock.includes("this.deleteDiskEntry(") && clearBlock.includes("fs.listFileSync(this.storageDir)"),
    "持久化: clear 删除内存与磁盘记录");
  ok(cacheWrapperSrc.includes("fs.unlinkSync(path)") && cacheWrapperSrc.includes("this.diskDisabled = true;"),
    "持久化: unlink 失败静默、fs 错误降级内存缓存");
  ok(cacheWrapperSrc.includes("catch (e)") && !cacheWrapperSrc.includes("throw "),
    "持久化: fs 路径不向代理抛异常");
  ok(!cacheWrapperSrc.includes("logDshrc(") && !cacheWrapperSrc.includes("hilog.") &&
    !cacheWrapperSrc.includes("console.") && !cachePlanSrc.includes("logDshrc(") &&
    !cachePlanSrc.includes("console."),
    "持久化: 缓存模块不输出日志/key/路径/内容");
  ok(entryAbility.includes("webRemote.attachContext(this.context);") &&
    entryAbility.indexOf("initLogger(this.context);") < entryAbility.indexOf("webRemote.attachContext(this.context);"),
    "持久化: EntryAbility.onCreate 在 initLogger 后绑定 context");
  ok(webremote.includes("attachContext(context: common.Context): void {") &&
    webremote.includes("context.filesDir") && webremote.includes("'/web-asset-cache'") &&
    webremote.includes("this.assetCache.attachStorage("),
    "持久化: WebRemoteController.attachContext 把 filesDir/web-asset-cache 交给缓存");
  ok(webremote.includes("this.assetCache.ensureLoaded();") &&
    webremote.indexOf("this.assetCache.ensureLoaded();") < webremote.indexOf("new LoopbackProxy(this.tunnel"),
    "持久化: 首次代理构造前懒加载（不在 app 启动加载）");
  const remoteLogLines = webremote.split("\n").filter((l) => l.includes("logDshrc("));
  for (const line of remoteLogLines) {
    ok(!/web-asset-cache|cacheDir|cacheKey|\.bin|webAssetCacheFileName|filesDir/.test(line),
      "持久化: webstats 日志不得输出缓存路径/key");
  }
}

console.log(`web-tunnel-contract-test: PASS (${checks} checks; gate=${gateCases.length} response=${responseCases.length} chunk=${chunkMatrix.length * 4})`);
