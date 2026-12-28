// e2e/device-live-host.mjs — 设备端到端验证用的**常驻**宿主（契约 §5.15，v1.4.0 Phase 2）
//
// Copyright (c) 2026 dukedsh.
//
// 与 live-tunnel-smoke.mjs 的区别：那个脚本自己当「手机」跑完就收；本脚本**只当宿主**，
// 起好之后打印一行配对 JSON 并**一直挂着**，等真机 / 模拟器上的 App 连进来（Lead 手工或脚本驱动 UI）。
//
// 完全隔离：
//   - 临时 DSH_HOME（自己的 profiles/web + 自己的 remote-control/config.json）
//   - 临时中继（PORT=0，随机端口）
//   - 第二个 DSH 进程（`--profile web --port 0 --no-open`），插件从**仓库 plugin/ 目录**联接挂载
// **不碰**用户正在运行的 DSH、不读写真实 `~/.dsh/remote-control/config.json`、不占真实 channel。
// 所有子进程由本脚本起、也由本脚本收（只 kill 自己 spawn 的 child handle）；stdin EOF / SIGTERM 即收。
//
// 用法：
//   node e2e/device-live-host.mjs --json        # 打印一行 JSON 后保持运行
//   node e2e/device-live-host.mjs --json --relay-port 18788   # 固定中继端口（方便提前做端口转发）
//   DSH_INSTALL_DIR="<...>/dsh/node_modules/@deepseek-ai/dsh" node e2e/device-live-host.mjs --json
//
// 设备侧连通性：中继只听宿主回环，设备用端口转发接进来——
//   Android：  adb reverse tcp:<relayPort> tcp:<relayPort>
//   HarmonyOS：hdc fport tcp:<relayPort> tcp:<relayPort>
// 之后 App 里把中继地址填成 ws://127.0.0.1:<relayPort>（会显示回环警告，属预期）。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const PLUGIN_DIR = join(REPO, "plugin");

const argv = process.argv.slice(2);
const wantJson = argv.includes("--json");
const verbose = argv.includes("--verbose");
const relayPortArg = argv.includes("--relay-port") ? Number(argv[argv.indexOf("--relay-port") + 1]) : 0;
if (!Number.isInteger(relayPortArg) || relayPortArg < 0 || relayPortArg > 65535) {
  console.error("bad --relay-port");
  process.exit(2);
}

/** channel：合法 RFC4648 base32（`^[A-Z2-7]{16,64}$`），随机 16 位。 */
function randomChannel() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const buf = randomBytes(16);
  let out = "";
  for (const b of buf) out += alphabet[b % alphabet.length];
  return out;
}

/**
 * secret：只要求 ≥32 字符（两端 `validatePairing` 的口径）。
 * 这里用**小写字母 + 数字 2-7**，免得设备端 UI 自动化要处理 Shift / 符号。
 */
function randomSecret() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const buf = randomBytes(32);
  let out = "";
  for (const b of buf) out += alphabet[b % alphabet.length];
  return out;
}

const tail = (text, n = 40) =>
  text
    .split("\n")
    .map((l) => l.replace(/([?&]token=)[^\s&"']+/g, "$1<redacted>"))
    .slice(-n)
    .join("\n");

function findDshInstall() {
  const candidates = [];
  if (process.env.DSH_INSTALL_DIR) candidates.push(process.env.DSH_INSTALL_DIR);
  const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  candidates.push(join(appData, "DeepSeek Harness Desktop", "dsh", "node_modules", "@deepseek-ai", "dsh"));
  candidates.push(join(appData, "DeepSeek Harness", "dsh", "node_modules", "@deepseek-ai", "dsh"));
  for (const c of candidates) if (existsSync(join(c, "lib", "bin.js"))) return c;
  return null;
}

/** 起临时中继；`relay listening port=N` 出现在 stdout。 */
async function startRelay(port) {
  const child = spawn(process.execPath, [join(REPO, "relay", "server.js")], {
    cwd: join(REPO, "relay"),
    // 父进程死了就让中继自己退（中继自带的父进程看门狗：监听 stdin EOF）
    env: { ...process.env, PORT: String(port), LOG_LEVEL: "warn", DSHRC_RELAY_PARENT_WATCHDOG: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  console.error(`[device-live-host] relay pid=${child.pid}`);
  let out = "";
  const onData = (d) => {
    out += d.toString();
    if (verbose) process.stderr.write("[relay] " + d.toString().replace(/([?&]token=)[^\s&"']+/g, "$1<redacted>"));
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const listening = await new Promise((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new Error("relay start timeout\n" + tail(out))), 15_000);
    const scan = () => {
      const m = out.match(/relay listening port=(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePort(Number(m[1]));
      }
    };
    child.stdout.on("data", scan);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`relay exited early (code ${code})\n${tail(out)}`));
    });
    scan();
  });
  return {
    port: listening,
    url: `ws://127.0.0.1:${listening}`,
    output: () => out,
    kill() {
      if (child.exitCode === null) child.kill();
    },
  };
}

/** 临时 DSH_HOME：profile 只挂 base + web-app + 仓库插件；写一份独立的插件配置。 */
function makeTempHome(relayUrl, channel, secret) {
  const home = mkdtempSync(join(tmpdir(), "dshrc-device-"));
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
  const linkPath = join(profile, "node_modules", "@duke-dsh-plugins", "dsh-remote-control");
  symlinkSync(PLUGIN_DIR, linkPath, process.platform === "win32" ? "junction" : "dir");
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

/** 起第二个 DSH（web profile），等它打印入口行；只回 origin（**绝不回 token**）。 */
async function startDsh(install, home) {
  const child = spawn(process.execPath, [join(install, "lib", "bin.js"), "--profile", "web", "--port", "0", "--no-open"], {
    cwd: home,
    env: { ...process.env, DSH_HOME: home, DSH_PROFILE: "web" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  console.error(`[device-live-host] dsh pid=${child.pid}`);
  let out = "";
  const onData = (d) => {
    out += d.toString();
    // 入口行带启动 token：回显前一律脱敏
    if (verbose) process.stderr.write("[dsh] " + d.toString().replace(/([?&]token=)[^\s&"']+/g, "$1<redacted>"));
  };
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

const install = findDshInstall();
if (install === null) {
  console.error("SKIP: 找不到本机 DSH 安装（设 DSH_INSTALL_DIR 指向 <...>/dsh/node_modules/@deepseek-ai/dsh）");
  process.exit(0);
}

const channel = randomChannel();
const secret = randomSecret();
let relay = null;
let dsh = null;
let temp = null;
let stopping = false;

function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  console.error(`[device-live-host] shutting down (${reason})`);
  try {
    dsh?.kill();
  } catch {
    /* ignore */
  }
  try {
    relay?.kill();
  } catch {
    /* ignore */
  }
  try {
    temp?.cleanup();
  } catch {
    /* ignore */
  }
  // 给子进程一点时间自己退；本脚本只 kill 自己 spawn 的 child handle
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
// 正常退出路径兜底：把自己 spawn 的 child 收掉（只按 handle，绝不按端口/进程名）
process.on("exit", () => {
  try {
    dsh?.kill();
  } catch {
    /* ignore */
  }
  try {
    relay?.kill();
  } catch {
    /* ignore */
  }
});
// stdin EOF 只在显式要求时才算退出信号：受管后台作业的 stdin 往往是关着的，
// 默认监听会让脚本刚起好就自杀（2026-12-25 实测）。
if (argv.includes("--watch-stdin")) {
  process.stdin.on("end", () => shutdown("stdin-eof"));
  process.stdin.resume();
}

try {
  relay = await startRelay(relayPortArg);
  temp = makeTempHome(relay.url, channel, secret);
  dsh = await startDsh(install, temp.home);
  const info = {
    relayUrl: relay.url,
    relayPort: relay.port,
    channel,
    secret,
    relayToken: "",
    dshOrigin: dsh.origin,
    dshHome: temp.home,
  };
  if (wantJson) {
    // stdout 只允许这一行（调用方按行解析）；其余日志一律 stderr
    process.stdout.write(JSON.stringify(info) + "\n");
  } else {
    console.log("relayUrl   = " + info.relayUrl);
    console.log("channel    = " + info.channel);
    console.log("secret     = " + info.secret);
    console.log("dshOrigin  = " + info.dshOrigin);
    console.log("dshHome    = " + info.dshHome);
  }
  console.error("[device-live-host] ready — 保持运行中（stdin EOF / SIGTERM 退出）");
} catch (error) {
  console.error("[device-live-host] 启动失败：" + (error instanceof Error ? error.message : String(error)));
  shutdown("start-failed");
  process.exit(1);
}
