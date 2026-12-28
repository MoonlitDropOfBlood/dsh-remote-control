// e2e/web-tunnel-test.mjs — v1.4.0 Web 隧道端到端联调（契约 §5.15）
//
// 拓扑（全部在本进程内，**不读真实配置、不占真实 channel、不碰运行中的 DSH**）：
//
//   参考手机端（TunnelClient + RelayLink）
//        │  E2E 密文帧（全部 volatile）
//        ▼
//   真中继（relay/server.js createRelay，端口 0）
//        │
//        ▼
//   插件 RelayClient（host 角色）+ WebTunnel（仓库 plugin/lib/web-tunnel.mjs）
//        │  TCP
//        ▼
//   假 DSH Web 监听器（node:http；按注册进来的 authentication provider 鉴权，仿宿主 webserver/authorize）
//
// 另起一个「旧中继」替身（welcome 不带 caps）验证 web-unavailable:relay-no-volatile。
//
// 用法：node e2e/web-tunnel-test.mjs
import { randomBytes } from "node:crypto";
import { WEB_TUNNEL_LIMITS } from "../plugin/lib/web-tunnel.mjs";
import { msg } from "./protocol.mjs";
import {
  startFakeDsh,
  startTempRelay,
  makeHost,
  makeClient,
  startLegacyRelay,
  randomChannel,
  sha256,
  sleep,
  waitFor,
} from "./tunnel-host-harness.mjs";

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond === true) {
    pass++;
    console.log("ok: " + label);
  } else {
    fail++;
    console.log("FAIL: " + label + (detail === undefined ? "" : " — " + (typeof detail === "string" ? detail : JSON.stringify(detail))));
  }
};

// ---- 主流程 -------------------------------------------------------------------

const tempRelay = await startTempRelay({ logLevel: "warn" });
const relay = tempRelay.relay;
const relayUrl = tempRelay.url;
const channel = randomChannel();
const secret = randomBytes(24).toString("base64url");

let legacy = null;
let dsh = null;
let host = null;
let client = null;
let legacyHost = null;
let legacyClient = null;
let noAuthHost = null;
let noAuthClient = null;

try {
  // 先建宿主（它持有 authRegistry），再建假监听器（按注册表鉴权）。
  // webServer 用一个可变引用：WebTunnel 每次开流/判可用性都现读 host/port/getOrigin，
  // 所以监听器起来后把真端口填进去即可（宿主服务「热替换」用例另走 swapConnection）。
  const webServerRef = { host: "127.0.0.1", port: 1, protocol: "http:", getOrigin: () => "" };
  host = makeHost({ relayUrl, channel, secret, webServer: webServerRef });
  dsh = await startFakeDsh(() => [host.registry]);
  webServerRef.port = dsh.port;
  webServerRef.getOrigin = () => `http://127.0.0.1:${dsh.port}`;

  client = makeClient({ relayUrl, channel, secret });
  await waitFor(() => host.relay.ready === true && client.isReady() && host.relay.peers.client === true, 8000, "host+client ready");

  check("中继 welcome.caps 含 volatile（宿主侧）", host.relay.relayCaps.includes("volatile"), host.relay.relayCaps);
  check("中继 welcome.caps 含 volatile（手机侧）", client.link.relayCaps.includes("volatile"), client.link.relayCaps);

  // ---- ① 会话前：隧道消息按未知流处理 -----------------------------------------
  client.link.send(msg("tunnel.open", { id: "pre", kind: "http" }), false, true);
  await waitFor(() => client.tunnel.unhandled.some((m) => m.type === "tunnel.abort" && m.payload?.id === "pre"), 3000, "pre-session unknown-stream");
  const preAbort = client.tunnel.unhandled.find((m) => m.type === "tunnel.abort" && m.payload?.id === "pre");
  check("无会话时 tunnel.open → unknown-stream", preAbort?.payload?.reason === "unknown-stream", preAbort?.payload);

  // ---- ② web.session -----------------------------------------------------------
  const session = await client.tunnel.openSession(8000);
  check("web.session.origin = 监听器 origin", session.origin === `http://127.0.0.1:${dsh.port}`, session.origin);
  check("web.session.auth = 43 字符 base64url", /^[A-Za-z0-9_-]{43}$/.test(session.auth), session.auth);
  check("web.session.limits 与契约一致", JSON.stringify(session.limits) === JSON.stringify(WEB_TUNNEL_LIMITS), session.limits);
  check("宿主 status：active 且无流", host.tunnel.status().active === true && host.tunnel.status().streams === 0, host.tunnel.status());
  check("onSessionChange(true) 已触发（→ bridge.setWebMode）", host.sessionChanges.at(-1) === true, host.sessionChanges);

  // ---- ③ GET /（index）：头改写 + 鉴权注入 --------------------------------------
  const before = dsh.received.length;
  const index = await client.tunnel.request({
    target: "/",
    headers: {
      Host: "evil.example",
      Origin: "http://evil.example",
      Cookie: "sid=abc",
      Authorization: "Bearer stolen",
      "X-Forwarded-For": "1.2.3.4",
      Forwarded: "for=1.2.3.4",
      "X-DSH-Pocket-Auth": "bogus",
      "User-Agent": "e2e-tunnel",
    },
  });
  const indexEntry = dsh.received[before];
  check("GET / → 200 text/html", index.status === 200 && /text\/html/.test(index.headers["content-type"] ?? ""), `${index.status} ${index.headers["content-type"]}`);
  check("index 正文原样送达", index.body.toString("utf8").includes('id="root"'));
  check("Host 改写成监听器 authority", indexEntry?.headers.host === `127.0.0.1:${dsh.port}`, indexEntry?.headers.host);
  check("Origin 改写成监听器 origin", indexEntry?.headers.origin === `http://127.0.0.1:${dsh.port}`, indexEntry?.headers.origin);
  check("Cookie / Authorization 被删", indexEntry?.headers.cookie === undefined && indexEntry?.headers.authorization === undefined, indexEntry?.headers);
  check("X-Forwarded-* / Forwarded 被删", indexEntry?.headers["x-forwarded-for"] === undefined && indexEntry?.headers.forwarded === undefined);
  check("客户端伪造的 X-DSH-Pocket-Auth 被换成真 bearer", indexEntry?.headers["x-dsh-pocket-auth"] === session.auth, indexEntry?.headers["x-dsh-pocket-auth"]);
  check("http 流强制 Connection: close", indexEntry?.headers.connection === "close", indexEntry?.headers.connection);
  check("其余头原样保留（User-Agent）", indexEntry?.headers["user-agent"] === "e2e-tunnel");
  check("鉴权放行的 Peer = owner/answer", indexEntry?.principal?.kind === "owner" && indexEntry?.interactions === "answer", indexEntry?.principal);

  // ---- ④ POST /echo（1.5MiB 请求体 → 入站分块 + 窗口 credit）--------------------
  const body = randomBytes(1536 * 1024);
  const echo = await client.tunnel.request({
    method: "POST",
    target: "/echo?x=1",
    headers: { "Content-Type": "application/octet-stream" },
    body,
    timeoutMs: 30_000,
  });
  const echoJson = JSON.parse(echo.body.toString("utf8"));
  check("POST /echo → 200", echo.status === 200, echo.status);
  check("请求体完整送达（sha256 一致）", echoJson.bodyBytes === body.length && echoJson.bodySha256 === sha256(body), `${echoJson.bodyBytes} ${echoJson.bodySha256}`);
  check("Content-Length 由客户端声明并原样保留", echoJson.headers["content-length"] === String(body.length), echoJson.headers["content-length"]);
  check("方法与 target 原样", echoJson.method === "POST" && echoJson.url === "/echo?x=1", `${echoJson.method} ${echoJson.url}`);
  // 入站方向（手机→宿主）的窗口由**宿主**归还 credit；出站方向（宿主→手机）由手机归还。
  await waitFor(() => host.hostSends.filter((s) => s.type === "tunnel.credit").length >= 2, 3000, "inbound credits");
  check("入站方向按窗口归还 credit（宿主回 ≥2 次）", host.hostSends.filter((s) => s.type === "tunnel.credit").length >= 2);

  // ---- ⑤ 大响应（3MiB）：出站分块 + 流控 -----------------------------------------
  const bigStreamMax = { chunk: 0, chunks: 0 };
  const big = await client.tunnel.request({ target: "/big?bytes=3145728", headers: { "Accept-Encoding": "identity" }, timeoutMs: 60_000 });
  for (const c of big.stream.chunks) {
    bigStreamMax.chunks += 1;
    bigStreamMax.chunk = Math.max(bigStreamMax.chunk, c.length);
  }
  check("GET /big → 200 且长度 3MiB", big.status === 200 && big.body.length === 3145728, `${big.status} ${big.body.length}`);
  check("大响应 sha256 一致", sha256(big.body) === dsh.received.at(-1)?.expectedSha256, dsh.received.at(-1)?.expectedSha256);
  check("单块 ≤ chunkBytes", bigStreamMax.chunk <= WEB_TUNNEL_LIMITS.chunkBytes && bigStreamMax.chunks >= 12, bigStreamMax);
  check("出站方向收到 credit（流控生效）", client.clientSends.filter((s) => s.type === "tunnel.credit").length >= 4);

  // ---- ⑥ WebSocket 升级 + 双向直穿 ----------------------------------------------
  const wsBefore = dsh.received.length;
  const ws = await client.tunnel.openWebSocket({
    target: "/ws",
    headers: { Origin: "http://evil.example", Cookie: "sid=abc", "Sec-WebSocket-Protocol": "dsh" },
    timeoutMs: 10_000,
  });
  const wsEntry = dsh.received[wsBefore];
  check("升级请求带 bearer 并被放行", wsEntry?.upgraded === true && wsEntry?.headers["x-dsh-pocket-auth"] === session.auth, wsEntry?.headers);
  check("ws 流保留 Connection: Upgrade / Upgrade: websocket", wsEntry?.headers.connection === "Upgrade" && wsEntry?.headers.upgrade === "websocket", `${wsEntry?.headers.connection} ${wsEntry?.headers.upgrade}`);
  check("ws 流保留 Sec-WebSocket-* 与子协议", typeof wsEntry?.headers["sec-websocket-key"] === "string" && wsEntry?.headers["sec-websocket-protocol"] === "dsh");
  check("ws 流同样删 Cookie、改写 Host/Origin", wsEntry?.headers.cookie === undefined && wsEntry?.headers.host === `127.0.0.1:${dsh.port}` && wsEntry?.headers.origin === `http://127.0.0.1:${dsh.port}`);
  let wsTail = Buffer.alloc(0);
  ws.on("data", () => {
    wsTail = Buffer.concat(ws.chunks).subarray(ws.headLength);
  });
  await ws.send(Buffer.from("hello-ws"));
  await waitFor(() => wsTail.toString("utf8") === "hello-ws", 5000, "ws small echo");
  check("WebSocket 小包双向直穿", wsTail.toString("utf8") === "hello-ws");
  const helloLen = Buffer.byteLength("hello-ws");
  const bigWs = randomBytes(300_000);
  await ws.send(bigWs);
  await waitFor(() => wsTail.length === helloLen + bigWs.length, 10_000, "ws big echo");
  check("WebSocket 300KB 双向直穿", wsTail.subarray(helloLen).equals(bigWs));
  ws.abort("client-abort");
  await waitFor(() => wsEntry?.closed === true, 5000, "ws upstream socket torn down");
  check("客户端 abort 后宿主立即拆上游 socket", wsEntry?.closed === true);
  await waitFor(() => host.tunnel.status().streams === 0, 3000, "ws stream released");
  check("客户端 abort 后宿主流回收", host.tunnel.status().streams === 0, host.tunnel.status());

  // ---- ⑦ seq 缺口 → seq-gap ------------------------------------------------------
  const gap = client.tunnel.openStream("http");
  gap.sendHead("GET /hold HTTP/1.1\r\nHost: x\r\n\r\n");
  client.link.send(msg("tunnel.data", { id: gap.id, seq: 5, data: "" }), false, true);
  await waitFor(() => gap.state === "aborted", 3000, "seq-gap abort");
  check("seq 缺口 → tunnel.abort(seq-gap)", gap.abortReason === "seq-gap", gap.abortReason);

  // ---- ⑧ 未知流：只回一次 unknown-stream ----------------------------------------
  client.link.send(msg("tunnel.data", { id: "ghost", seq: 1, data: "" }), false, true);
  await waitFor(() => client.tunnel.unhandled.some((m) => m.type === "tunnel.abort" && m.payload?.id === "ghost"), 3000, "ghost abort");
  client.link.send(msg("tunnel.data", { id: "ghost", seq: 1, data: "" }), false, true);
  await sleep(300);
  const ghostAborts = client.tunnel.unhandled.filter((m) => m.type === "tunnel.abort" && m.payload?.id === "ghost");
  check("未知流只回一次 unknown-stream", ghostAborts.length === 1 && ghostAborts[0].payload?.reason === "unknown-stream", ghostAborts.map((m) => m.payload));

  // ---- ⑨ 非法请求头：一律拒绝，上游一个字节都收不到 ------------------------------
  const badHeads = [
    ["绝对 URI", "GET http://evil.example/ HTTP/1.1\r\nHost: x\r\n\r\n", "bad-head"],
    ["CONNECT", "CONNECT evil.example:443 HTTP/1.1\r\nHost: x\r\n\r\n", "bad-head"],
    ["// 开头", "GET //evil.example/ HTTP/1.1\r\nHost: x\r\n\r\n", "bad-head"],
    ["方法不在白名单", "BREW / HTTP/1.1\r\nHost: x\r\n\r\n", "bad-head"],
    ["HTTP/1.0", "GET / HTTP/1.0\r\nHost: x\r\n\r\n", "bad-head"],
    ["缺末尾空行", "GET / HTTP/1.1\r\nHost: x\r\n", "bad-head"],
    ["头行缺冒号", "GET / HTTP/1.1\r\nBadHeaderLine\r\n\r\n", "bad-head"],
    ["头名含空格", "GET / HTTP/1.1\r\nBad Name: v\r\n\r\n", "bad-head"],
    ["头值含 CR", "GET / HTTP/1.1\r\nX-A: a\rb\r\n\r\n", "bad-head"],
    ["整段超长", "GET / HTTP/1.1\r\nX-Big: " + "a".repeat(70_000) + "\r\n\r\n", "head-too-large"],
  ];
  const receivedBeforeBad = dsh.received.length;
  for (const [label, head, reason] of badHeads) {
    const s = client.tunnel.openStream("http");
    s.sendHead(head);
    try {
      await waitFor(() => s.state === "aborted", 3000, "bad head abort: " + label);
      check(`非法请求头被拒：${label} → ${reason}`, s.abortReason === reason, s.abortReason);
    } catch (e) {
      check(`非法请求头被拒：${label} → ${reason}`, false, String(e && e.message));
    }
  }
  check("非法请求头一个字节都没到上游（不是开放代理）", dsh.received.length === receivedBeforeBad, dsh.received.length - receivedBeforeBad);

  // ---- ⑨b kind:"ws" 的 head 必须真的是升级请求（§5.15.3）-------------------------
  const receivedBeforeWsBad = dsh.received.length;
  const wsBad = client.tunnel.openStream("ws");
  wsBad.sendHead("GET /hold HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
  try {
    await waitFor(() => wsBad.state === "aborted", 3000, "ws bad-head abort");
    check("ws 流发 Connection: keep-alive 的 head → bad-head", wsBad.abortReason === "bad-head", wsBad.abortReason);
  } catch (e) {
    check("ws 流发 Connection: keep-alive 的 head → bad-head", false, String(e && e.message));
  }
  check("ws 非法升级头：上游零字节", dsh.received.length === receivedBeforeWsBad, dsh.received.length - receivedBeforeWsBad);

  // ---- ⑩ 并发上限 ---------------------------------------------------------------
  const held = [];
  for (let i = 0; i < WEB_TUNNEL_LIMITS.maxStreams; i++) {
    const s = client.tunnel.openStream("http");
    s.sendHead("GET /hold HTTP/1.1\r\nHost: x\r\n\r\n");
    held.push(s);
  }
  await waitFor(() => host.tunnel.status().streams === WEB_TUNNEL_LIMITS.maxStreams, 5000, "max streams reached");
  const extra = client.tunnel.openStream("http");
  await waitFor(() => extra.state === "aborted", 3000, "too-many-streams");
  check("活流数超限 → too-many-streams", extra.abortReason === "too-many-streams", extra.abortReason);
  for (const s of held) {
    s.abort("client-abort");
    client.tunnel.forget(s.id);
  }
  await waitFor(() => host.tunnel.status().streams === 0, 5000, "streams drained");
  check("客户端 abort 后宿主流全部回收", host.tunnel.status().streams === 0, host.tunnel.status());

  // ---- ⑪ 全部隧道帧 volatile -----------------------------------------------------
  const hostTunnelSends = host.hostSends.filter((s) => s.type === "result" || s.type.startsWith("tunnel."));
  check("宿主侧 web.session 回包与全部隧道帧都标 volatile", hostTunnelSends.length > 10 && hostTunnelSends.every((s) => s.volatile === true), hostTunnelSends.filter((s) => !s.volatile).slice(0, 3));
  const clientTunnelSends = client.clientSends.filter((s) => s.type === "web.session" || s.type === "web.close" || s.type.startsWith("tunnel."));
  check("手机侧 web.session / 隧道帧都标 volatile", clientTunnelSends.length > 10 && clientTunnelSends.every((s) => s.volatile === true), clientTunnelSends.filter((s) => !s.volatile).slice(0, 3));

  // ---- ⑫ provider 鉴权细节（Headers / Record 两种形态）---------------------------
  const provider = [...host.registry.providers][0];
  check("provider：无鉴权头 → 放行给下一个 provider（undefined）", provider?.authenticate({ headers: {} }) === undefined);
  check("provider：错误 bearer → undefined", provider?.authenticate({ headers: { "x-dsh-pocket-auth": "wrong" } }) === undefined);
  const peer1 = provider?.authenticate({ headers: { "X-DSH-Pocket-Auth": session.auth } });
  check("provider：Record 形态命中 → owner Peer", peer1?.principal?.kind === "owner" && peer1?.interactions === "answer", peer1?.principal);
  const peer2 = provider?.authenticate({ headers: new Headers({ "X-DSH-Pocket-Auth": session.auth }) });
  check("provider：Headers 形态命中且复用同一个 Peer", peer2 === peer1);
  check("provider：重复头（多值）→ undefined", provider?.authenticate({ headers: { "x-dsh-pocket-auth": [session.auth, session.auth] } }) === undefined);

  // ---- ⑬ web.close：会话关闭、bearer 失效、Peer dispose ---------------------------
  client.tunnel.closeSession();
  await waitFor(() => host.tunnel.status().active === false, 3000, "session closed");
  check("web.close → 会话关闭且 onSessionChange(false)", host.tunnel.status().active === false && host.sessionChanges.at(-1) === false, host.sessionChanges);
  check("web.close → 旧 bearer 立即失效", provider?.authenticate({ headers: { "x-dsh-pocket-auth": session.auth } }) === undefined);
  check("web.close → 旧 Peer 已 dispose", peer1?.signal?.aborted === true);

  const session2 = await client.tunnel.openSession(8000);
  check("重新 web.session → bearer 轮换", session2.auth !== session.auth);
  const peer3 = provider?.authenticate({ headers: { "x-dsh-pocket-auth": session2.auth } });
  check("新 bearer → 新 Peer；旧 bearer 仍失效", peer3 !== undefined && peer3 !== peer1 && provider?.authenticate({ headers: { "x-dsh-pocket-auth": session.auth } }) === undefined);
  const index2 = await client.tunnel.request({ target: "/" });
  check("新会话照常取 index", index2.status === 200);

  // ---- ⑬b 宿主 scope 处置了 Peer（不 reset 隧道）→ 视作不存在重建 ----------------
  const peersBeforeDispose = host.peers.length;
  const livePeer = host.peers.at(-1);
  check("⑬b 前置：会话活跃且当前 Peer 活着", host.tunnel.status().active === true && livePeer !== undefined && livePeer.signal.aborted === false, host.peers.length);
  livePeer.dispose();
  check("宿主处置 Peer 后隧道会话仍在（未 reset）", host.tunnel.status().active === true, host.tunnel.status());
  const receivedBeforeRebuild = dsh.received.length;
  const index2b = await client.tunnel.request({ target: "/" });
  const rebuildEntry = dsh.received[receivedBeforeRebuild];
  check(
    "已 abort 的 Peer 视作不存在：请求被放行且用新的活 Peer",
    index2b.status === 200 && host.peers.length === peersBeforeDispose + 1 && host.peers.at(-1).signal.aborted === false,
    `${index2b.status} peers=${host.peers.length}`,
  );
  check("重建后上游 entry 的 principal = owner", rebuildEntry?.principal?.kind === "owner", rebuildEntry?.principal);

  // ---- ⑭ 宿主 connection 服务热替换（旧 provider 摘除 + 会话重置 + bearer 轮换）----
  const holdStream = client.tunnel.openStream("http");
  holdStream.sendHead("GET /hold HTTP/1.1\r\nHost: x\r\n\r\n");
  await waitFor(() => host.tunnel.status().streams === 1, 3000, "hold stream up");
  const authBeforeSwap = session2.auth;
  const oldConn = await host.swapConnection();
  check("热替换：旧 authRegistry 里的 provider 已摘除", oldConn.registry.providers.size === 0, oldConn.registry.providers.size);
  check("热替换：会话重置、流清空", host.tunnel.status().active === false && host.tunnel.status().streams === 0, host.tunnel.status());
  const newProvider = [...host.registry.providers][0];
  check("热替换：新 provider 已注册且旧 bearer 失效", newProvider !== undefined && newProvider !== provider && newProvider.authenticate({ headers: { "x-dsh-pocket-auth": authBeforeSwap } }) === undefined);
  check("热替换：旧 connection 的 Peer 全部 dispose", oldConn.peers.length >= 1 && oldConn.peers.every((p) => p.signal.aborted === true), oldConn.peers.map((p) => p.signal.aborted));
  client.tunnel.reset("host-swap");
  const session3 = await client.tunnel.openSession(8000);
  const index3 = await client.tunnel.request({ target: "/" });
  check("热替换后新会话可用（新 connection 的 Peer）", session3.auth !== authBeforeSwap && index3.status === 200 && host.peers.length === 1, host.peers.length);

  // ---- ⑭b 旧 scope 的 cleanup 迟到（先新 inject 再旧 cleanup）：不得误杀新会话 ----
  let lateSession = null;
  const oldConn2 = await host.swapConnection({
    cleanupFirst: false,
    between: async () => {
      lateSession = await client.tunnel.openSession(8000);
    },
  });
  check(
    "迟到的旧 cleanup：新 mount 之后立刻开的会话仍活着",
    lateSession !== null && host.tunnel.status().active === true && host.tunnel.status().streams === 0,
    host.tunnel.status(),
  );
  check("迟到的旧 cleanup：旧 authRegistry 里的 provider 已摘除", oldConn2.registry.providers.size === 0, oldConn2.registry.providers.size);
  check("迟到的旧 cleanup：新 provider 仍在注册表里", host.registry.providers.size === 1, host.registry.providers.size);
  const lateProvider = [...host.registry.providers][0];
  check(
    "迟到的旧 cleanup：bearer 未被轮换（仍可鉴权）",
    lateSession !== null && lateProvider?.authenticate({ headers: { "x-dsh-pocket-auth": lateSession.auth } }) !== undefined,
  );
  const index4 = await client.tunnel.request({ target: "/" });
  check("迟到的旧 cleanup 之后新会话仍能取 index", index4.status === 200, index4.status);

  // ---- ⑮ 对端离线（peer-left）→ 会话重置 ------------------------------------------
  client.link.close();
  await waitFor(() => host.tunnel.status().active === false, 5000, "peer-left reset");
  check("手机离线 → 会话立即重置", host.tunnel.status().active === false && host.sessionChanges.at(-1) === false, host.sessionChanges);
  check("隧道不接管非隧道消息（other 为空）", host.other.length === 0, host.other.map((m) => m.type));

  // ---- ⑯ 旧中继（无 caps）→ web-unavailable:relay-no-volatile ---------------------
  legacy = await startLegacyRelay();
  const legacyChannel = randomChannel();
  const legacySecret = randomBytes(24).toString("base64url");
  const legacyWebServer = { host: "127.0.0.1", port: dsh.port, protocol: "http:", getOrigin: () => `http://127.0.0.1:${dsh.port}` };
  legacyHost = makeHost({ relayUrl: legacy.url, channel: legacyChannel, secret: legacySecret, webServer: legacyWebServer });
  legacyClient = makeClient({ relayUrl: legacy.url, channel: legacyChannel, secret: legacySecret });
  await waitFor(() => legacyHost.relay.ready === true && legacyClient.isReady() && legacyHost.relay.peers.client === true, 8000, "legacy ready");
  check("旧中继：宿主侧 relayCaps 为空", legacyHost.relay.relayCaps.length === 0, legacyHost.relay.relayCaps);
  const receivedBeforeLegacy = dsh.received.length;
  let legacyError = "";
  try {
    await legacyClient.tunnel.openSession(5000);
  } catch (e) {
    legacyError = String(e && e.message);
  }
  check("旧中继：web.session → web-unavailable: relay-no-volatile", legacyError === "web-unavailable: relay-no-volatile", legacyError);
  check("旧中继：status 报 relay-no-volatile", legacyHost.tunnel.status().available === false && legacyHost.tunnel.status().reason === "relay-no-volatile", legacyHost.tunnel.status());
  check("旧中继：宿主不发任何隧道帧、上游零请求", legacyHost.hostSends.filter((s) => s.type.startsWith("tunnel.")).length === 0 && dsh.received.length === receivedBeforeLegacy);
  check(
    "旧中继：宿主侧失败回包按普通帧发（volatile=false）",
    legacyHost.hostSends.filter((s) => s.type === "result").length >= 1 && legacyHost.hostSends.filter((s) => s.type === "result").every((s) => s.volatile === false),
    JSON.stringify(legacyHost.hostSends),
  );
  check(
    "旧中继：手机侧 web.session 请求也不标 volatile",
    legacyClient.clientSends.filter((s) => s.type === "web.session").length >= 1 && legacyClient.clientSends.filter((s) => s.type === "web.session").every((s) => s.volatile === false),
    JSON.stringify(legacyClient.clientSends),
  );

  // ---- ⑰ 宿主没有 connection.authentication → web-unavailable:no-auth-provider ----
  const noAuthChannel = randomChannel();
  const noAuthSecret = randomBytes(24).toString("base64url");
  noAuthHost = makeHost({ relayUrl, channel: noAuthChannel, secret: noAuthSecret, webServer: legacyWebServer, noAuth: true });
  noAuthClient = makeClient({ relayUrl, channel: noAuthChannel, secret: noAuthSecret });
  await waitFor(() => noAuthHost.relay.ready === true && noAuthClient.isReady() && noAuthHost.relay.peers.client === true, 8000, "no-auth ready");
  let noAuthError = "";
  try {
    await noAuthClient.tunnel.openSession(5000);
  } catch (e) {
    noAuthError = String(e && e.message);
  }
  check("无 connection.authentication：web.session → web-unavailable: no-auth-provider", noAuthError === "web-unavailable: no-auth-provider", noAuthError);
  check(
    "无 connection.authentication：status 报 no-auth-provider",
    noAuthHost.tunnel.status().available === false && noAuthHost.tunnel.status().reason === "no-auth-provider",
    noAuthHost.tunnel.status(),
  );
  check(
    "无 connection.authentication：不建立会话（手机拿不到 bearer）",
    noAuthClient.tunnel.session === null && noAuthHost.tunnel.status().active === false,
    noAuthHost.tunnel.status(),
  );
} catch (e) {
  fail++;
  console.log("FAIL: 联调异常 — " + (e && e.stack ? e.stack : String(e)));
} finally {
  try {
    client?.link.close();
  } catch {
    /* ignore */
  }
  try {
    legacyClient?.link.close();
  } catch {
    /* ignore */
  }
  try {
    noAuthClient?.link.close();
  } catch {
    /* ignore */
  }
  try {
    noAuthHost?.relay.close();
  } catch {
    /* ignore */
  }
  try {
    host?.relay.close();
  } catch {
    /* ignore */
  }
  try {
    legacyHost?.relay.close();
  } catch {
    /* ignore */
  }
  await sleep(200);
  try {
    await dsh?.close();
  } catch {
    /* ignore */
  }
  try {
    await legacy?.close();
  } catch {
    /* ignore */
  }
  try {
    await relay.stop();
  } catch {
    /* ignore */
  }
}

console.log(`web-tunnel-test: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
