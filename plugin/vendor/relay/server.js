#!/usr/bin/env node
// ⚠️ 自动生成，请勿手改 —— 源文件：../relay/server.js
// 生成方式：node scripts/vendor-relay.mjs
// 改动源文件后必须重新生成（门禁 scripts/verify-relay-supervisor.mjs 会校验同步）。
// source-sha256:d656d102b058dc8d
/**
 * dsh-remote-control-relay —— 公网 WebSocket 中继服务器（哑管道）
 *
 * 严格实现协议契约 §4「传输层：中继帧协议」：
 *   docs/plans/2026-10-20-dsh-remote-control-protocol.md
 *
 * 中继只理解 hello / welcome / peer-joined / peer-left / frame / ping / pong / error；
 * frame.data 是端到端密文（base64），中继不解析、不理解、原样转发。
 *
 * 环境变量：
 *   PORT                    监听端口（默认 8787）
 *   RELAY_TOKEN             可选；配置后 hello 必须带匹配 token
 *   LOG_LEVEL               debug | info | warn | error | silent（默认 info）
 *   RELAY_HELLO_TIMEOUT_MS  hello 超时（默认 10000）
 *   RELAY_PING_INTERVAL_MS  无消息多久发一次心跳（默认 30000）
 *   RELAY_DEAD_TIMEOUT_MS   多久无任何消息判死（默认 90000）
 *   RELAY_HELLO_RATE_LIMIT  每 IP 每窗口最多 hello 数（默认 60）
 *   RELAY_HELLO_RATE_WINDOW_MS  限速窗口（默认 60000）
 *   RELAY_CACHE_LIMIT       离线缓存条数上限（默认 256，契约值）
 *   RELAY_CACHE_TTL_MS      离线缓存 TTL（默认 86400000 = 24h，契约值）
 *   RELAY_MAX_PAYLOAD       单帧最大字节（默认 1048576 = 1MiB）
 *   RELAY_MAX_BUFFERED_BYTES  目标连接 ws.bufferedAmount 软水位（默认 16777216 = 16MiB；
 *                           超水位丢 volatile 帧，超 4 倍以 error:backpressure + close 4003 断开）
 *   RELAY_TLS_CERT          可选；PEM 证书链**文件路径**（与 RELAY_TLS_KEY 同时设置才生效）
 *   RELAY_TLS_KEY           可选；PEM 私钥**文件路径**（与 RELAY_TLS_CERT 同时设置才生效）
 *
 * 监听地址：**IPv4/IPv6 双栈**（默认绑定 '::'，Node 默认 ipv6Only=false）——
 * 同一端口同时接受 ws://<IPv4>:port 与 ws://[<IPv6>]:port；
 * 系统禁用 IPv6 时自动回落到 '0.0.0.0'（仅 IPv4，旧版行为）。
 *
 * TLS（契约 §3.4.2）：两个 TLS 环境变量都配置 → 以 **wss://**（HTTPS）提供服务；
 * 都没配置 → 维持明文 ws://（默认行为不变）。
 * 证书/私钥**读不到或非法 → 启动即失败**（绝不静默降级成明文）。
 */

import { WebSocketServer, WebSocket } from 'ws';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';

// ---------------------------------------------------------------------------
// 常量（契约 §4）
// ---------------------------------------------------------------------------

/** ch 必须匹配 ^[A-Z2-7]{16,64}$ */
export const CHANNEL_RE = /^[A-Z2-7]{16,64}$/;
export const ROLES = /** @type {const} */ (['host', 'client']);
/** 中继能力声明（welcome.caps，契约 §4 v1.4.0） */
export const RELAY_CAPS = Object.freeze(['volatile']);

const DEFAULTS = {
  port: 8787,
  token: null,
  logLevel: 'info',
  helloTimeoutMs: 10_000, // 连接后 10s 内必须 hello，否则断开
  pingIntervalMs: 30_000, // 30s 无帧发 ping
  deadTimeoutMs: 90_000, // 90s 无任何消息判死
  helloRateLimit: 60, // 每 IP 每分钟 ≤60 个 hello
  helloRateWindowMs: 60_000,
  cacheLimit: 256, // 离线缓存 256 条
  cacheTtlMs: 24 * 3600 * 1000, // 24h
  maxPayload: 1024 * 1024, // 1MiB（密文帧一般很小；防御性上限）
  maxBufferedBytes: 16 * 1024 * 1024, // 16MiB：背压软水位（契约 §4 v1.4.0）
  /**
   * 监听地址候选（按顺序尝试）：'::' = IPv6/IPv4 双栈；'0.0.0.0' = 仅 IPv4 回落。
   * 仅 IPv6 不可用（EAFNOSUPPORT/EADDRNOTAVAIL/…）时才自动回落到下一个候选。
   */
  listenHosts: ['::', '0.0.0.0'],
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function makeLogger(levelName) {
  const level = LEVELS[String(levelName).toLowerCase()] ?? LEVELS.info;
  const fmt = (tag, args) => {
    const ts = new Date().toISOString();
    // eslint-disable-next-line no-console
    console.log(`${ts} ${tag} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
  };
  return {
    level,
    debug: (...a) => level <= LEVELS.debug && fmt('DEBUG', a),
    info: (...a) => level <= LEVELS.info && fmt('INFO ', a),
    warn: (...a) => level <= LEVELS.warn && fmt('WARN ', a),
    error: (...a) => level <= LEVELS.error && fmt('ERROR', a),
  };
}

function intFromEnv(env, name, def) {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

/** PORT 专用解析：允许 0（内核分配临时端口，测试用） */
function portFromEnv(env) {
  const v = env.PORT;
  if (v === undefined || v === '') return DEFAULTS.port;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULTS.port;
}

/**
 * TLS 配置（契约 §3.4.2）：RELAY_TLS_CERT / RELAY_TLS_KEY 是 **PEM 文件路径**。
 *
 * 返回 null = 不启用 TLS（默认，明文 ws://）。
 * 抛错 = 配置有问题（只配了一个 / 文件读不到）——**启动即失败，不静默降级**。
 */
export function loadTlsConfig(env = process.env) {
  const rawCert = typeof env.RELAY_TLS_CERT === 'string' ? env.RELAY_TLS_CERT.trim() : '';
  const rawKey = typeof env.RELAY_TLS_KEY === 'string' ? env.RELAY_TLS_KEY.trim() : '';
  if (rawCert === '' && rawKey === '') return null; // 默认：明文
  if (rawCert === '' || rawKey === '') {
    const missing = rawCert === '' ? 'RELAY_TLS_CERT' : 'RELAY_TLS_KEY';
    const present = rawCert === '' ? 'RELAY_TLS_KEY' : 'RELAY_TLS_CERT';
    throw new Error(
      `TLS 配置不完整：${present} 已设置但 ${missing} 缺失。` +
        '两个变量必须同时指向 PEM 文件（契约 §3.4.2）；如需明文 ws:// 请把两者都清空。',
    );
  }
  let cert;
  let key;
  try {
    cert = readFileSync(rawCert);
  } catch (err) {
    throw new Error(`读取 RELAY_TLS_CERT 失败（${rawCert}）：${err && err.message ? err.message : String(err)}`);
  }
  try {
    key = readFileSync(rawKey);
  } catch (err) {
    throw new Error(`读取 RELAY_TLS_KEY 失败（${rawKey}）：${err && err.message ? err.message : String(err)}`);
  }
  return { cert, key, certPath: rawCert, keyPath: rawKey };
}

/** 从环境变量读配置（测试可直接传对象覆盖） */
export function loadConfig(env = process.env) {
  return {
    port: portFromEnv(env),
    token: env.RELAY_TOKEN || DEFAULTS.token,
    logLevel: env.LOG_LEVEL || DEFAULTS.logLevel,
    helloTimeoutMs: intFromEnv(env, 'RELAY_HELLO_TIMEOUT_MS', DEFAULTS.helloTimeoutMs),
    pingIntervalMs: intFromEnv(env, 'RELAY_PING_INTERVAL_MS', DEFAULTS.pingIntervalMs),
    deadTimeoutMs: intFromEnv(env, 'RELAY_DEAD_TIMEOUT_MS', DEFAULTS.deadTimeoutMs),
    helloRateLimit: intFromEnv(env, 'RELAY_HELLO_RATE_LIMIT', DEFAULTS.helloRateLimit),
    helloRateWindowMs: intFromEnv(env, 'RELAY_HELLO_RATE_WINDOW_MS', DEFAULTS.helloRateWindowMs),
    cacheLimit: intFromEnv(env, 'RELAY_CACHE_LIMIT', DEFAULTS.cacheLimit),
    cacheTtlMs: intFromEnv(env, 'RELAY_CACHE_TTL_MS', DEFAULTS.cacheTtlMs),
    maxPayload: intFromEnv(env, 'RELAY_MAX_PAYLOAD', DEFAULTS.maxPayload),
    maxBufferedBytes: intFromEnv(env, 'RELAY_MAX_BUFFERED_BYTES', DEFAULTS.maxBufferedBytes),
    listenHosts: [...DEFAULTS.listenHosts],
    /** TLS 配置：null = 明文 ws://；{cert,key} = wss://（契约 §3.4.2） */
    tls: loadTlsConfig(env),
  };
}

const otherRole = (role) => (role === 'host' ? 'client' : 'host');

/**
 * 握手证明字段（契约 §3.4.1）：`e`（纪元）/ `ts` / `pv`（协议版本）/ `sid` / `sig`。
 *
 * 中继是**哑管道**：它没有密钥，**不校验 sig、不改数值、不补默认值、不重排**——
 * 只把对端 hello 里**出现的**字段逐字复制到 welcome.peer / peer-joined.peer。
 * 旧端（v1.1.2 及以前）不带 e/ts/pv/sid → 复制结果里也就没有这些字段。
 */
const PROOF_FIELDS = ['e', 'ts', 'pv', 'sid', 'sig'];

/** 逐字抽取对端 hello 里的证明字段（只取存在的；值原样保留，不做类型转换） */
export function extractProof(msg) {
  const proof = {};
  if (!msg || typeof msg !== 'object') return proof;
  for (const f of PROOF_FIELDS) {
    if (msg[f] !== undefined) proof[f] = msg[f];
  }
  return proof;
}

/** 组成发往对端的 peer 证明对象：role + 对端 hello 里的证明字段（原样） */
export function peerProofOf(role, proof) {
  return { role, ...(proof ?? {}) };
}

/**
 * 监听地址候选见 DEFAULTS.listenHosts：
 *   '::'        —— IPv6 通配地址。Node 默认 ipv6Only=false → **一次绑定同时接收
 *                  IPv6 与 IPv4**（IPv4 以 ::ffff:a.b.c.d 映射形式进来）。
 *   '0.0.0.0'   —— 回落：系统禁用 IPv6 时保持旧版（仅 IPv4）行为。
 */

/** 只有「IPv6 不可用」这类错误才允许回落 IPv4；端口占用等错误照旧直接抛出 */
const IPV6_UNAVAILABLE_CODES = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL', 'EPROTONOSUPPORT']);

/**
 * 双栈下 IPv4 连接的对端地址形如 '::ffff:127.0.0.1'，
 * 归一为 '127.0.0.1' —— 限速分桶与日志与旧版（IPv4-only 监听）保持一致，
 * 纯 IPv6 地址（::1 等）原样保留。
 */
function normalizeIp(addr) {
  if (typeof addr !== 'string' || addr === '') return 'unknown';
  const m = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return m ? m[1] : addr;
}

// ---------------------------------------------------------------------------
// 中继核心
// ---------------------------------------------------------------------------

/**
 * 创建中继（不监听端口，由 start() 启动）。测试可注入 config 覆盖默认值。
 *
 * 连接表结构：
 *   channels: Map<ch, Channel>
 *   Channel  = { conns: { host: Conn|null, client: Conn|null },
 *                cache: { host: CachedFrame[], client: CachedFrame[] },
 *                cleanupTimer }
 *   Conn     = { ws, ip, role, ch, helloDone, lastRecvAt, lastSentAt, helloTimer }
 *   CachedFrame = { seq, data, urgent, at }
 */
export function createRelay(overrides = {}) {
  const cfg = { ...loadConfig(), ...overrides };
  const log = makeLogger(cfg.logLevel);

  /** @type {Map<string, any>} */
  const channels = new Map();
  /** @type {Set<any>} */
  const conns = new Set();
  /** ip -> { start, count } */
  const rateBuckets = new Map();

  // ---- 限速：每 IP 每窗口 ≤ helloRateLimit 个 hello -------------------------
  function takeHelloSlot(ip) {
    const now = Date.now();
    let b = rateBuckets.get(ip);
    if (!b || now - b.start >= cfg.helloRateWindowMs) {
      b = { start: now, count: 0 };
      rateBuckets.set(ip, b);
    }
    b.count += 1;
    return b.count <= cfg.helloRateLimit;
  }

  // ---- 发送 -----------------------------------------------------------------
  function sendJson(conn, obj) {
    if (conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(JSON.stringify(obj));
      conn.lastSentAt = Date.now();
      return true;
    } catch (err) {
      log.warn('send failed', { err: String(err && err.message) });
      return false;
    }
  }

  function sendErrorClose(conn, code, message, closeCode = 1008) {
    sendJson(conn, { t: 'error', code, message });
    try {
      conn.ws.close(closeCode, `${code}: ${message}`);
    } catch {
      /* ignore */
    }
  }

  // ---- 通道 -----------------------------------------------------------------
  function getChannel(ch) {
    let c = channels.get(ch);
    if (!c) {
      c = { conns: { host: null, client: null }, cache: { host: [], client: [] }, cleanupTimer: null };
      channels.set(ch, c);
    }
    if (c.cleanupTimer) {
      clearTimeout(c.cleanupTimer);
      c.cleanupTimer = null;
    }
    return c;
  }

  /** 把发往 targetRole 的帧转发或缓存 */
  function deliverFrame(channel, targetRole, out) {
    const volatile = out.volatile === true;
    const target = channel.conns[targetRole];
    if (target && target.ws.readyState === WebSocket.OPEN) {
      const bufferedAmount = target.ws.bufferedAmount;
      // 背压硬水位（v1.4.0）：超过 4 倍软水位 → 发 error:backpressure + close 4003，
      // 立即从连接表摘除（幂等；close 事件随后到达时 detach 已跳过，不会重复清理）。
      if (bufferedAmount > cfg.maxBufferedBytes * 4) {
        log.warn('backpressure limit exceeded, closing connection', {
          role: targetRole,
          ch: target.ch,
          seq: out.seq,
          bufferedAmount,
          limit: cfg.maxBufferedBytes,
        });
        sendJson(target, {
          t: 'error',
          code: 'backpressure',
          message: `bufferedAmount ${bufferedAmount} exceeds ${cfg.maxBufferedBytes * 4}`,
        });
        clearTimeout(target.helloTimer);
        detachFromChannel(target, 4003, 'backpressure');
        conns.delete(target);
        try {
          target.ws.close(4003, 'backpressure');
        } catch {
          /* ignore */
        }
        // 对端不回应关闭握手时兜底强杀（unref，避免拖住进程退出）
        const forceClose = setTimeout(() => {
          try {
            target.ws.terminate();
          } catch {
            /* ignore */
          }
        }, 5000);
        forceClose.unref?.();
        return false;
      }
      // 背压软水位（v1.4.0）：volatile 帧超水位直接丢弃（不关连接、不动普通帧）
      if (volatile && bufferedAmount > cfg.maxBufferedBytes) {
        log.warn('dropped volatile frame (backpressure)', {
          role: targetRole,
          seq: out.seq,
          bufferedAmount,
          limit: cfg.maxBufferedBytes,
        });
        return false;
      }
      sendJson(target, out);
      return true;
    }
    // v1.4.0：volatile 帧在对端不在线时直接丢弃，绝不进离线缓存
    if (volatile) {
      log.debug('dropping volatile frame for offline peer', { role: targetRole, seq: out.seq });
      return false;
    }
    // 对端不在线 → 离线缓存：256 条 / 24h，FIFO 丢旧
    const q = channel.cache[targetRole];
    q.push({ sid: out.sid, seq: out.seq, data: out.data, urgent: out.urgent === true, at: Date.now() });
    while (q.length > cfg.cacheLimit) q.shift(); // FIFO 丢最旧
    while (q.length && Date.now() - q[0].at > cfg.cacheTtlMs) q.shift(); // 过期清理（队首最旧）
    log.debug('cached frame', { targetRole, seq: out.seq, queued: q.length });
    return false;
  }

  /** 对端重连后补发缓存：urgent 优先，其余按 seq 升序 */
  function flushCache(channel, targetRole, targetConn) {
    const q = channel.cache[targetRole];
    if (!q.length) return 0;
    channel.cache[targetRole] = [];
    const now = Date.now();
    const live = q.filter((f) => now - f.at <= cfg.cacheTtlMs);
    live.sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || a.seq - b.seq);
    const from = otherRole(targetRole);
    for (const f of live) {
      const out = { t: 'frame', from, seq: f.seq, data: f.data };
      if (typeof f.sid === 'string' && f.sid !== '') out.sid = f.sid;
      if (f.urgent) out.urgent = true;
      sendJson(targetConn, out);
    }
    if (live.length) log.info('flushed offline cache', { role: targetRole, count: live.length });
    return live.length;
  }

  // ---- hello ----------------------------------------------------------------
  function handleHello(conn, msg) {
    const ip = conn.ip;
    if (!takeHelloSlot(ip)) {
      log.warn('hello rate limited', { ip });
      sendErrorClose(conn, 'rate-limited', `too many hello from ${ip}`, 1008);
      return;
    }
    const role = msg && msg.role;
    const ch = msg && msg.ch;
    if (role !== 'host' && role !== 'client') {
      log.warn('bad hello: role', { ip, role });
      sendErrorClose(conn, 'bad-hello', 'role must be "host" or "client"');
      return;
    }
    if (typeof ch !== 'string' || !CHANNEL_RE.test(ch)) {
      log.warn('bad hello: ch', { ip, ch });
      sendErrorClose(conn, 'bad-hello', 'ch must match ^[A-Z2-7]{16,64}$');
      return;
    }
    if (cfg.token !== null && (!msg || msg.token !== cfg.token)) {
      log.warn('bad hello: token', { ip, ch });
      sendErrorClose(conn, 'bad-hello', 'invalid or missing token');
      return;
    }
    // 注：sig 字段是端到端 HMAC 握手证明（契约 §3.4），中继无密钥材料，只透传不校验。

    clearTimeout(conn.helloTimer);
    conn.helloDone = true;
    conn.role = role;
    conn.ch = ch;
    // v1.1.3：原样留存对端 hello 的证明字段（只复制，不校验——中继无密钥）
    conn.proof = extractProof(msg);

    const channel = getChannel(ch);
    // 同 channel 同 role 单活跃连接：新顶旧
    const old = channel.conns[role];
    channel.conns[role] = conn;
    if (old && old !== conn && old.ws.readyState === WebSocket.OPEN) {
      log.info('replacing existing connection', { ch, role, oldIp: old.ip, newIp: conn.ip });
      sendJson(old, { t: 'error', code: 'replaced', message: `a new ${role} connection took over this channel` });
      try {
        old.ws.close(4001, 'replaced by a newer connection');
      } catch {
        /* ignore */
      }
      old.role = null;
      old.ch = null; // 防止它的 close 清理逻辑误删新连接 / 误发 peer-left（detachFromChannel 幂等跳过）
    }

    // v1.1.3：welcome.peer = 对端**已在线**时，把对端 hello 的证明逐字复制过来；
    // 对端不在线 → 不带 peer 字段（不补默认值）。
    const peerRole = otherRole(role);
    const peerConn = channel.conns[peerRole];
    const welcome = {
      t: 'welcome',
      peers: { host: channel.conns.host !== null, client: channel.conns.client !== null },
      // v1.4.0：中继能力声明；旧端忽略未知字段
      caps: [...RELAY_CAPS],
    };
    if (peerConn) welcome.peer = peerProofOf(peerRole, peerConn.proof);
    sendJson(conn, welcome);

    // v1.1.3：**顶替场景也要通知对端**（v1.1.2 时顶替对对端无影响，因为 sid 只用于
    // 去重分桶；加固模式下对端**钉扎**了对端的 sid/纪元，顶替换了新连接（sid 与纪元
    // 都变）→ 对端必须重新钉扎，否则新连接的帧全被当成「sid 不符」丢弃 → 链路死到
    // 双方重连为止）。故这里**无条件**给在线的对端发 peer-joined（带新证明）。
    // （peer-joined.peer = 新上线方自己的证明；顶替时是「新顶替者」的证明。）
    if (peerConn) {
      sendJson(peerConn, { t: 'peer-joined', role, peer: peerProofOf(role, conn.proof) });
    }

    flushCache(channel, role, conn);
    log.info('hello ok', { ch, role, ip: conn.ip, peers: { host: channel.conns.host !== null, client: channel.conns.client !== null } });
  }

  // ---- 帧分发 ---------------------------------------------------------------
  function handleMessage(conn, raw, isBinary) {
    conn.lastRecvAt = Date.now();
    if (isBinary) return; // 协议只用文本帧；二进制帧忽略（哑管道不做猜测）

    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      if (!conn.helloDone) {
        log.warn('first message not JSON', { ip: conn.ip });
        sendErrorClose(conn, 'bad-hello', 'first message must be a hello JSON object');
      } else {
        log.debug('ignoring non-JSON message', { ip: conn.ip });
      }
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
      if (!conn.helloDone) {
        log.warn('first message malformed', { ip: conn.ip });
        sendErrorClose(conn, 'bad-hello', 'first message must be a hello JSON object');
      }
      return;
    }

    if (!conn.helloDone) {
      if (msg.t === 'hello') handleHello(conn, msg);
      else {
        log.warn('first message not hello', { ip: conn.ip, t: msg.t });
        sendErrorClose(conn, 'bad-hello', 'first message must be hello');
      }
      return;
    }

    switch (msg.t) {
      case 'hello':
        // 已经 hello 过 → 忽略（哑管道，不升级为错误）
        return;
      case 'frame': {
        const { seq, data, urgent, sid, volatile } = msg;
        // 只做传输层形状校验；不解析 base64 内容（端到端密文）
        if (typeof seq !== 'number' || !Number.isFinite(seq) || typeof data !== 'string') {
          log.debug('ignoring malformed frame', { ip: conn.ip, seq: typeof seq });
          return;
        }
        const channel = channels.get(conn.ch);
        if (!channel) return;
        const out = { t: 'frame', from: conn.role, seq, data };
        // v1.0.2：sid（发送端实例 id）不透明透传，接收端做 sid:seq 去重
        if (typeof sid === 'string' && sid !== '') out.sid = sid;
        if (urgent === true) out.urgent = true;
        if (volatile === true) out.volatile = true;
        deliverFrame(channel, otherRole(conn.role), out);
        return;
      }
      case 'ping':
        sendJson(conn, { t: 'pong' });
        return;
      case 'pong':
        return; // 仅作为活性证据（lastRecvAt 已更新）
      default:
        log.debug('ignoring unknown message type', { ip: conn.ip, t: msg.t });
        return;
    }
  }

  // ---- 连接生命周期 ---------------------------------------------------------
  /** 从通道连接表摘除（幂等）；对端在线则通知 peer-left；空通道挂 TTL 清理 */
  function detachFromChannel(conn, closeCode, closeReason) {
    if (!conn.ch) return;
    const ch = conn.ch;
    const role = conn.role;
    conn.ch = null;
    conn.role = null;
    const channel = channels.get(ch);
    if (!channel) return;
    if (channel.conns[role] !== conn) return; // 已被新连接顶掉
    channel.conns[role] = null;
    const peerConn = channel.conns[otherRole(role)];
    if (peerConn) sendJson(peerConn, { t: 'peer-left', role });
    log.info('peer left', { ch, role, ip: conn.ip, code: closeCode, reason: closeReason });
    if (!channel.conns.host && !channel.conns.client) {
      // 双方都下线：保留缓存至 TTL，到期后删除整个通道
      channel.cleanupTimer = setTimeout(() => {
        const c = channels.get(ch);
        if (c && !c.conns.host && !c.conns.client) channels.delete(ch);
      }, cfg.cacheTtlMs);
      channel.cleanupTimer.unref?.();
    }
  }

  function onConnection(ws, req) {
    const ip = normalizeIp(req.socket && req.socket.remoteAddress);
    const conn = {
      ws,
      ip,
      role: null,
      ch: null,
      helloDone: false,
      lastRecvAt: Date.now(),
      lastSentAt: Date.now(),
      helloTimer: null,
      /** v1.1.3：本连接 hello 里的证明字段（原样留存，供对端读取） */
      proof: {},
    };
    conns.add(conn);
    log.info('connection open', { ip, conns: conns.size });

    conn.helloTimer = setTimeout(() => {
      if (!conn.helloDone) {
        log.warn('hello timeout', { ip });
        try {
          conn.ws.close(4008, 'hello timeout');
        } catch {
          /* ignore */
        }
      }
    }, cfg.helloTimeoutMs);
    conn.helloTimer.unref?.();

    ws.on('message', (data, isBinary) => handleMessage(conn, data, isBinary));
    ws.on('pong', () => {
      conn.lastRecvAt = Date.now(); // ws 协议层 pong 也是活性证据
    });
    ws.on('ping', () => {
      conn.lastRecvAt = Date.now();
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.pong();
        } catch {
          /* ignore */
        }
      }
    });
    ws.on('error', (err) => log.debug('socket error', { ip, err: String(err && err.message) }));
    ws.on('close', (code, reasonBuf) => {
      clearTimeout(conn.helloTimer);
      conns.delete(conn);
      detachFromChannel(conn, code, reasonBuf?.toString());
    });
  }

  // ---- 心跳巡检 -------------------------------------------------------------
  const sweepEveryMs = Math.max(50, Math.min(cfg.pingIntervalMs, cfg.deadTimeoutMs) / 2);
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const conn of [...conns]) {
      if (now - conn.lastRecvAt > cfg.deadTimeoutMs) {
        log.warn('peer dead (no message within timeout)', { ip: conn.ip, role: conn.role, ch: conn.ch, deadTimeoutMs: cfg.deadTimeoutMs });
        // 立即从连接表摘除（不等异步 close 事件），保证快速重连看到干净状态
        clearTimeout(conn.helloTimer);
        detachFromChannel(conn, 4002, 'heartbeat timeout');
        conns.delete(conn);
        try {
          conn.ws.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      if (now - conn.lastSentAt >= cfg.pingIntervalMs) {
        sendJson(conn, { t: 'ping' }); // 应用层心跳
        try {
          conn.ws.ping(); // ws 协议层 ping 同步发，穿透中间设备
          conn.lastSentAt = now;
        } catch {
          /* ignore */
        }
      }
    }
    // 限速桶回收，防 Map 泄漏
    for (const [ip, b] of rateBuckets) {
      if (now - b.start >= cfg.helloRateWindowMs * 2) rateBuckets.delete(ip);
    }
  }, sweepEveryMs);
  sweepTimer.unref?.();

  // ---- 启停 -----------------------------------------------------------------
  let wss = null;
  /** TLS 模式下由我们创建的 https server（明文模式为 null） */
  let httpServer = null;
  /** 实际生效的监听地址（'::' = 双栈，'0.0.0.0' = 仅 IPv4） */
  let listenHost = null;

  /**
   * 在指定 host 上监听一次；成功 resolve {wss, httpServer}，失败 reject(error)。
   * 失败时把 server 关掉，避免残留半开句柄。
   *
   * TLS 模式（契约 §3.4.2）：RELAY_TLS_CERT + RELAY_TLS_KEY 都配置时，
   * 用 node:https 起 HTTPS 服务并把 upgrade 交给 ws —— 对外即 **wss://**。
   * 证书/私钥非法 → createHttpsServer 直接抛错 → 启动失败（不降级明文）。
   */
  function listenOnce(host) {
    return new Promise((resolve, reject) => {
      let srv = null;
      let server = null;
      try {
        if (cfg.tls) {
          server = createHttpsServer({ cert: cfg.tls.cert, key: cfg.tls.key });
          srv = new WebSocketServer({ server, maxPayload: cfg.maxPayload });
        } else {
          srv = new WebSocketServer({ port: cfg.port, host, maxPayload: cfg.maxPayload });
        }
      } catch (err) {
        reject(
          cfg.tls
            ? new Error(
                `TLS 证书/私钥非法（${cfg.tls.certPath} / ${cfg.tls.keyPath}）：${err && err.message ? err.message : String(err)}`,
              )
            : err,
        );
        return;
      }
      const target = server ?? srv; // 错误/监听事件来自底层 server
      // 常驻的兜底 error 监听：避免 close 过程中的二次 error 变成 unhandled 'error'
      target.on('error', () => {});
      const onError = (err) => {
        try {
          srv.close(() => {});
        } catch {
          /* ignore */
        }
        try {
          server?.close(() => {});
        } catch {
          /* ignore */
        }
        reject(err);
      };
      target.once('error', onError);
      target.once('listening', () => {
        target.off('error', onError);
        resolve({ wss: srv, httpServer: server });
      });
      if (server) server.listen(cfg.port, host);
    });
  }

  async function start() {
    let lastErr = null;
    const candidates = Array.isArray(cfg.listenHosts) && cfg.listenHosts.length ? cfg.listenHosts : DEFAULTS.listenHosts;
    for (const host of candidates) {
      let res;
      try {
        res = await listenOnce(host);
      } catch (err) {
        lastErr = err;
        if (!IPV6_UNAVAILABLE_CODES.has(err && err.code)) throw err;
        log.warn('ipv6 listen unavailable, falling back to ipv4-only', { err: String(err && err.message) });
        continue;
      }
      wss = res.wss;
      httpServer = res.httpServer;
      listenHost = host;
      wss.on('connection', onConnection);
      wss.on('error', (err) => log.error('server error', { err: String(err && err.message) }));
      const addr = (httpServer ?? wss).address();
      // 机器可读启动行（测试脚本依赖此行解析实际端口）
      console.log(`relay listening port=${addr.port}`);
      log.info('relay started', {
        port: addr.port,
        host,
        dualStack: host === '::',
        tokenRequired: cfg.token !== null,
        tls: cfg.tls !== null && cfg.tls !== undefined,
      });
      return addr.port;
    }
    throw lastErr;
  }

  function stop() {
    clearInterval(sweepTimer);
    for (const conn of [...conns]) {
      clearTimeout(conn.helloTimer);
      try {
        conn.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    conns.clear();
    channels.clear();
    rateBuckets.clear();
    return new Promise((resolve) => {
      if (!wss) return resolve();
      wss.close(() => {
        // TLS 模式：https server 是我们自己起的，wss.close() 不会关它 → 显式关掉
        if (httpServer) {
          try {
            httpServer.close(() => resolve());
            return;
          } catch {
            /* ignore */
          }
        }
        resolve();
      });
    });
  }

  return {
    cfg,
    log,
    channels,
    conns,
    rateBuckets,
    start,
    stop,
    /** 实际生效的监听地址（start() 之后才有值） */
    get listenHost() {
      return listenHost;
    },
    /** 是否启用了原生 TLS（契约 §3.4.2） */
    get tlsEnabled() {
      return Boolean(cfg.tls);
    },
  };
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let relay;
  try {
    relay = createRelay();
  } catch (err) {
    // TLS 配置有问题（证书读不到 / 非法 / 只配了一个变量）→ 启动即失败，
    // 绝不静默降级成明文 ws://
    console.error(`dsh-remote-control-relay failed to start: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
  relay
    .start()
    .then((port) => {
      const h = relay.listenHost === '0.0.0.0' ? '0.0.0.0' : '[::]';
      const dual = relay.listenHost === '::' ? 'IPv4+IPv6 双栈' : '仅 IPv4';
      const scheme = relay.tlsEnabled ? 'wss' : 'ws';
      relay.log.info(`dsh-remote-control-relay listening on ${scheme}://${h}:${port} (${dual}) (pid ${process.pid})`);
    })
    .catch((err) => {
      relay.log.error('failed to start', { err: String(err && err.message) });
      process.exit(1);
    });
  // 停止是**幂等**的：POSIX 上父进程可能同时发 SIGTERM 与 stdin 的 shutdown 命令，
  // 两条路径都会走到这里 → 只执行一次真正的 stop()。
  let stopping = false;
  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    relay.log.info(`received ${sig}, shutting down`);
    relay.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // 父进程看门狗（仅当插件以 DSHRC_RELAY_PARENT_WATCHDOG=1 托管本进程时启用）：
  // 父进程用 stdio 的 stdin 管道 spawn 本进程，父进程一旦退出管道即 EOF →
  // 这里收到 'end' 就优雅关停，避免 DSH 崩溃/被杀后留下孤儿中继。
  // 手工 `node server.js` 启动时该变量不存在，行为完全不变。
  //
  // 另支持父进程经 stdin 下 `shutdown` 命令做**优雅停止**：
  // Windows 上 child.kill('SIGTERM') 是硬杀（不走 signal handler），
  // 所以插件优先走这条命令通道，让中继自己 close 掉 ws 连接（手机端看到正常 close 而非 RST）。
  if (process.env.DSHRC_RELAY_PARENT_WATCHDOG === '1' && process.stdin) {
    let buf = '';
    process.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line === 'shutdown') {
          shutdown('shutdown command');
          return;
        }
        idx = buf.indexOf('\n');
      }
    });
    process.stdin.on('end', () => {
      shutdown('parent process gone');
    });
    // 不让 stdin 保持活跃引用拖住事件循环退出
    process.stdin.resume();
  }
}
