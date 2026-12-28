// e2e/live-tunnel-smoke.mjs — 真实宿主冒烟（契约 §5.15，v1.4.0）
//
// 在**完全隔离**的一套环境里验证「手机 → 中继 → 插件 Web 隧道 → 真实 DSH Web 监听器」全链路：
//   - 临时 DSH_HOME（自己的 profiles/web + 自己的 remote-control/config.json）
//   - 临时中继（PORT=0，随机端口，随机 channel/secret）
//   - 第二个 DSH 进程（`--profile web --port 0 --no-open`），插件从**仓库 plugin/ 目录**联接挂载
//   - 参考手机端（e2e/link.mjs + e2e/tunnel-client.mjs）走真实中继
//
// **不碰**用户正在运行的 DSH、不读写真实 `~/.dsh/remote-control/config.json`、不占真实 channel，
// 因此手机在线也安全。所有子进程由本脚本起、也由本脚本收（只 kill 自己 spawn 的 child handle）。
//
// 用法：
//   node e2e/live-tunnel-smoke.mjs
//   DSH_INSTALL_DIR="<...>/dsh/node_modules/@deepseek-ai/dsh" node e2e/live-tunnel-smoke.mjs
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RelayLink } from "./link.mjs";
import { TunnelClient } from "./tunnel-client.mjs";
import { msg } from "./protocol.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const PLUGIN_DIR = join(REPO, "plugin");

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond) {
    pass++;
    console.log("ok: " + label);
  } else {
    fail++;
    console.log("FAIL: " + label + (detail ? " — " + detail : ""));
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findDshInstall() {
  const candidates = [];
  if (process.env.DSH_INSTALL_DIR) candidates.push(process.env.DSH_INSTALL_DIR);
  const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  candidates.push(join(appData, "DeepSeek Harness Desktop", "dsh", "node_modules", "@deepseek-ai", "dsh"));
  candidates.push(join(appData, "DeepSeek Harness", "dsh", "node_modules", "@deepseek-ai", "dsh"));
  for (const c of candidates) if (existsSync(join(c, "lib", "bin.js"))) return c;
  return null;
}

function randomChannel() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const buf = randomBytes(16);
  let out = "";
  for (const b of buf) out += alphabet[b % alphabet.length];
  return out;
}

/** 起临时中继，返回 { url, child, kill }。 */
async function startRelay() {
  const child = spawn(process.execPath, [join(REPO, "relay", "server.js")], {
    cwd: join(REPO, "relay"),
    env: { ...process.env, PORT: "0", LOG_LEVEL: "warn" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d.toString()));
  child.stderr.on("data", (d) => (out += d.toString()));
  const port = await new Promise((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new Error("relay start timeout\n" + out)), 10_000);
    child.stdout.on("data", () => {
      const m = out.match(/relay listening port=(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePort(Number(m[1]));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`relay exited early (code ${code})\n${out}`));
    });
  });
  return {
    url: `ws://127.0.0.1:${port}`,
    output: () => out,
    kill() {
      if (child.exitCode === null) child.kill();
    },
  };
}

/** 搭临时 DSH_HOME：profile 只挂 base + web-app + 仓库插件；写一份独立的插件配置。 */
function makeTempHome(relayUrl, channel, secret) {
  const home = mkdtempSync(join(tmpdir(), "dshrc-live-"));
  const profile = join(home, "profiles", "web");
  mkdirSync(join(profile, "node_modules", "@duke-dsh-plugins"), { recursive: true });
  writeFileSync(
    join(profile, "package.json"),
    JSON.stringify(
      {
        name: "dsh-profile-web",
        private: true,
        dependencies: { "@duke-dsh-plugins/dsh-remote-control": "link:local" },
        dsh: {
          profile: {
            bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@duke-dsh-plugins/dsh-remote-control"],
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(profile, "cordis.yml"), "[]\n");
  writeFileSync(join(profile, "pnpm-workspace.yaml"), "packages:\n  - .\nnodeLinker: hoisted\n");
  // 插件目录联接（Windows 用 junction；Node 在 POSIX 上按目录符号链接处理）
  const linkPath = join(profile, "node_modules", "@duke-dsh-plugins", "dsh-remote-control");
  symlinkSync(PLUGIN_DIR, linkPath, process.platform === "win32" ? "junction" : "dir");
  // 插件自己的配置（DSH_HOME 下）：指向临时中继、关闭「随插件起中继」
  mkdirSync(join(home, "remote-control"), { recursive: true });
  writeFileSync(
    join(home, "remote-control", "config.json"),
    JSON.stringify(
      {
        enabled: true,
        relayUrl,
        autoStartRelay: false,
        relayToken: "",
        relayTlsCert: "",
        relayTlsKey: "",
        channel,
        secret,
        hidden: false,
        epoch: { self: 0, peer: 0, peerSid: "" },
        interceptApprovals: true,
        interceptQuestions: true,
        approvalTimeoutMs: 120_000,
        webTunnel: true,
      },
      null,
      2,
    ),
  );
  return {
    home,
    cleanup() {
      // 先摘联接（只删链接本身，绝不递归进仓库 plugin/）
      try {
        rmdirSync(linkPath);
      } catch {
        try {
          rmSync(linkPath, { recursive: false, force: true });
        } catch {
          /* 交给下面的整目录清理 */
        }
      }
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        /* 临时目录残留不影响结论 */
      }
    },
  };
}

/** 起第二个 DSH（web profile），等它打印带 token 的入口行；只回 origin（不回 token）。 */
async function startDsh(install, home) {
  const child = spawn(process.execPath, [join(install, "lib", "bin.js"), "--profile", "web", "--port", "0", "--no-open"], {
    cwd: home,
    env: { ...process.env, DSH_HOME: home, DSH_PROFILE: "web" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const onData = (d) => (out += d.toString());
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const origin = await new Promise((resolveOrigin, reject) => {
    const timer = setTimeout(() => reject(new Error("dsh start timeout (120s)\n" + tail(out))), 120_000);
    const scan = () => {
      const m = out.match(/dsh web:\s*(https?:\/\/[^\s/?#]+)/);
      if (m) {
        clearTimeout(timer);
        resolveOrigin(m[1]);
      }
    };
    child.stdout.on("data", scan);
    child.stderr.on("data", scan);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`dsh exited early (code ${code})\n${tail(out)}`));
    });
    scan();
  });
  return {
    origin,
    output: () => out,
    kill() {
      if (child.exitCode === null) child.kill();
    },
  };
}

/** 脱敏的日志尾部：去掉可能带 token 的 URL query。 */
function tail(text, n = 40) {
  return text
    .split("\n")
    .map((l) => l.replace(/([?&]token=)[^\s&"']+/g, "$1<redacted>"))
    .slice(-n)
    .join("\n");
}

// ---- 最小 WebSocket 帧编解码（测试用；隧道本身对字节不敏感） --------------------

function wsFrameText(text) {
  const payload = Buffer.from(text, "utf8");
  const mask = randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x81, 0x80 | len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/** 从累计字节里解出完整的 WebSocket 帧；返回 { frames:[{opcode,payload}], rest }。 */
function wsDecode(buf) {
  const frames = [];
  let off = 0;
  for (;;) {
    if (off + 2 > buf.length) break;
    const b0 = buf[off];
    const b1 = buf[off + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = off + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    let payload = buf.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4];
      payload = out;
    }
    frames.push({ fin, opcode, payload });
    off = pos + maskLen + len;
  }
  return { frames, rest: buf.subarray(off) };
}

// ---- 主流程 -------------------------------------------------------------------

const install = findDshInstall();
if (install === null) {
  console.log("SKIP: 未找到本机 DSH 安装（设置 DSH_INSTALL_DIR 指向 …/dsh/node_modules/@deepseek-ai/dsh）");
  process.exit(0);
}

const channel = randomChannel();
const secret = randomBytes(24).toString("base64url");
let relay = null;
let dsh = null;
let home = null;
let link = null;

try {
  relay = await startRelay();
  home = makeTempHome(relay.url, channel, secret);
  console.log(`relay=${relay.url} home=${home.home}`);
  dsh = await startDsh(install, home.home);
  console.log(`dsh origin=${dsh.origin}`);

  // 参考手机端
  let hostOnline = false;
  let tunnel = null;
  link = new RelayLink({
    relayUrl: relay.url,
    channel,
    secret,
    role: "client",
    onMessage: (m) => tunnel?.handle(m),
    onStatus: (s) => {
      if (s.startsWith("fatal")) console.log("link: " + s);
    },
    onPeer: (joined, role) => {
      if (role === "host" && joined) hostOnline = true;
    },
  });
  tunnel = new TunnelClient(link);
  // 宿主先上线时，中继只在 welcome.peers 快照里告诉我们（不会补发 peer-joined）
  for (let i = 0; i < 300 && !hostOnline && link.peers.host !== true; i++) await sleep(100);
  hostOnline = hostOnline || link.peers.host === true;
  check("插件以 host 角色连上临时中继", hostOnline, tail(dsh.output(), 20));

  const session = await tunnel.openSession(20_000);
  check("web.session 成功", typeof session.auth === "string" && session.auth.length >= 32);
  check("web.session.origin = 临时 DSH 监听器 origin", session.origin === dsh.origin, `${session.origin} vs ${dsh.origin}`);
  check("limits 形状", session.limits?.chunkBytes === 262144 && session.limits?.windowBytes === 1048576, JSON.stringify(session.limits));

  // ① 取 index
  const index = await tunnel.request({ target: "/" });
  const indexText = index.body.toString("utf8");
  check("GET / → 200 text/html", index.status === 200 && /text\/html/.test(index.headers["content-type"] ?? ""), `${index.status} ${index.headers["content-type"]}`);
  check("index 含挂载点与 boot 图", indexText.includes('id="root"') && indexText.includes("__DSH_BOOT__"));
  check("index 自带 <base href=\"./\">（前缀代理可用）", /<base href="\.\/">/.test(indexText));
  // Set-Cookie 不是隧道契约的一部分（§5.15.6：回环代理负责剥掉），这里只记录事实
  console.log("info: index Set-Cookie = " + (index.headers["set-cookie"] === undefined ? "无" : "有（Phase 2 代理需剥掉）"));

  // ② 取一个插件 combo（gzip 长缓存资源），验证大响应分块 + 流控
  const comboMatch = indexText.match(/(?:href|src)="\.?\/?(plugins\/[^"]+)"/);
  check("index 里有 plugins combo 链接", comboMatch !== null);
  if (comboMatch !== null) {
    const target = comboMatch[1].replaceAll("&amp;", "&");
    const combo = await tunnel.request({ target: "/" + target, headers: { "Accept-Encoding": "gzip" }, timeoutMs: 60_000 });
    check("GET combo → 200 javascript", combo.status === 200 && /javascript/.test(combo.headers["content-type"] ?? ""), `${combo.status} ${combo.headers["content-type"]}`);
    check("combo 体积 > 100KB（分块 + credit 往返）", combo.body.length > 100_000, String(combo.body.length));
    check("combo 是 gzip 流", combo.body.length > 2 && combo.body[0] === 0x1f && combo.body[1] === 0x8b);
    check("combo 声明 immutable 长缓存", /immutable/.test(combo.headers["cache-control"] ?? ""), combo.headers["cache-control"]);
  }

  // ③ POST /api（只读 RPC）：证明鉴权 + 请求体 + 响应全链路
  // 参数名按宿主 manifest（session/list 用 `_request`；个别版本是 `request`）→ 两种都试
  const callRpc = async (args) => {
    const res = await tunnel.request({
      method: "POST",
      target: "/api/session/list",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ type: "client-request", rpcId: "smoke1", method: "session/list", payload: { args } }),
    });
    let json = null;
    try {
      json = JSON.parse(res.body.toString("utf8"));
    } catch {
      /* 留 null */
    }
    return { res, json };
  };
  let { res: rpc, json: rpcJson } = await callRpc({ _request: {} });
  if (rpcJson?.result?.ok !== true) ({ res: rpc, json: rpcJson } = await callRpc({ request: {} }));
  check("POST /api/session/list → 200", rpc.status === 200, `${rpc.status} ${rpc.body.subarray(0, 200).toString("utf8")}`);
  check("RPC 回了 server-response（rpcId 对上）", rpcJson?.type === "server-response" && rpcJson?.rpcId === "smoke1", JSON.stringify(rpcJson)?.slice(0, 300));
  check("RPC result.ok === true（owner Peer 生效）", rpcJson?.result?.ok === true, JSON.stringify(rpcJson?.result?.error ?? rpcJson?.result)?.slice(0, 300));

  // ④ 升级 /api/remote.mux 并开 $events 流，收到 ready
  const ws = await tunnel.openWebSocket({ target: "/api/remote.mux", headers: { Host: "127.0.0.1" }, timeoutMs: 20_000 });
  // openWebSocket 收不到 101 会直接抛错（走到这里即已升级成功）
  const messages = [];
  let decoded = ws.headLength;
  ws.on("data", () => {
    const all = Buffer.concat(ws.chunks).subarray(decoded);
    const { frames, rest } = wsDecode(all);
    decoded += all.length - rest.length;
    for (const f of frames) if (f.opcode === 1) messages.push(f.payload.toString("utf8"));
  });
  await ws.send(wsFrameText(JSON.stringify({ type: "open", streamId: "s1", endpoint: "$events", payload: { args: {} } })));
  let ready = null;
  for (let i = 0; i < 150 && ready === null; i++) {
    await sleep(100);
    for (const text of messages.splice(0)) {
      let m = null;
      try {
        m = JSON.parse(text);
      } catch {
        /* ignore */
      }
      if (m?.type === "item" && m.streamId === "s1" && m.value?.type === "ready") ready = m.value;
      else if (m?.type === "error") console.log("mux error: " + text.slice(0, 300));
    }
  }
  check("$events 流收到 ready 帧（WebSocket 双向直穿）", ready !== null, `text frames seen=${messages.length}`);
  check("ready 帧带 clientId/host.home", typeof ready?.clientId === "string" && typeof ready?.host?.home === "string");
  await ws.send(wsFrameText(JSON.stringify({ type: "cancel", streamId: "s1" })));
  ws.abort("client-abort");

  // ⑤ 重开会话：bearer 轮换
  const auth1 = session.auth;
  const session2 = await tunnel.openSession(20_000);
  check("重新 web.session → bearer 轮换", session2.auth !== auth1);
  const index2 = await tunnel.request({ target: "/" });
  check("新会话仍能取 index", index2.status === 200);

  tunnel.closeSession();
  // 宿主侧确认：web.close 之后旧会话已销毁 → 未知流只回一次 unknown-stream
  link.send(msg("tunnel.open", { id: "ghost", kind: "http" }), false, true);
  let ghostAbort = null;
  for (let i = 0; i < 30 && ghostAbort === null; i++) {
    await sleep(100);
    for (const m of tunnel.unhandled.splice(0)) {
      if (m.type === "tunnel.abort" && m.payload?.id === "ghost") ghostAbort = m.payload.reason;
    }
  }
  check("web.close 后宿主对未知流回 unknown-stream", ghostAbort === "unknown-stream", String(ghostAbort));
} catch (e) {
  fail++;
  console.log("FAIL: 冒烟异常 — " + (e && e.stack ? e.stack : String(e)));
  if (dsh) console.log("--- dsh 输出尾部 ---\n" + tail(dsh.output(), 40));
  if (relay) console.log("--- relay 输出尾部 ---\n" + tail(relay.output(), 20));
} finally {
  try {
    link?.close();
  } catch {
    /* ignore */
  }
  dsh?.kill();
  relay?.kill();
  await sleep(500);
  home?.cleanup();
}

console.log(`live-tunnel-smoke: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
