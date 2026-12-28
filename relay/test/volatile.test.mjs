/**
 * dsh-remote-control-relay v1.4.0 用例（契约 §4）：
 *
 *  1. volatile 帧发给离线对端 → 直接丢弃、不进离线缓存；同批非 volatile 帧仍按序补发
 *  2. volatile 帧发给在线对端 → 原样转发并带 volatile:true，from/sid/seq/data 正确
 *  3. 两个 role 的 welcome.caps 都含 "volatile"（RELAY_CAPS 常量）
 *  4. 大量 volatile 不会挤掉离线缓存里的普通帧（300 volatile + 10 普通 → 10 条全收到）
 *  5. 背压软水位：目标连接 bufferedAmount > maxBufferedBytes → 丢 volatile 帧（warn 带
 *     role/seq/bufferedAmount），不关连接
 *  6. 背压硬水位：bufferedAmount > 4×maxBufferedBytes → 目标连接收 error:backpressure +
 *     close 4003，清理幂等且对端收到 peer-left
 *  7. RELAY_MAX_BUFFERED_BYTES 默认 16MiB / 环境变量覆盖
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Peer } from './helpers.mjs';
import { loadConfig, RELAY_CAPS } from '../server.js';

const CH = 'ABCDEFGH23452345';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 1. volatile 帧发给离线对端 → 丢弃不进缓存；非 volatile 仍按序补发
// ---------------------------------------------------------------------------

test('v1.4.0 volatile 帧发给离线对端 → 不进缓存；同批普通帧仍按序补发', async () => {
  const srv = await startServer({ LOG_LEVEL: 'debug' });
  try {
    const client = await Peer.open(srv.url, { role: 'client', ch: CH, sid: 'cccc1111' });
    await client.waitForType('welcome');

    // 对端 host 不在线：1/3 是 volatile，2/4 是普通帧
    client.send({ t: 'frame', seq: 1, sid: 'cccc1111', data: 'djE=', volatile: true });
    client.send({ t: 'frame', seq: 2, sid: 'cccc1111', data: 'bm9ybWFsLTI=' });
    client.send({ t: 'frame', seq: 3, sid: 'cccc1111', data: 'djM=', volatile: true });
    client.send({ t: 'frame', seq: 4, sid: 'cccc1111', data: 'bm9ybWFsLTQ=' });

    // 等中继真的处理完这 4 帧再让 host 上线（确定性，不靠 sleep）
    await srv.waitForOutput(/dropping volatile frame for offline peer.*"seq":3/, { timeout: 3000 });
    await srv.waitForOutput(/cached frame.*"seq":4,"queued":2/, { timeout: 3000 });

    const host = await Peer.open(srv.url, { role: 'host', ch: CH, sid: 'hhhh1111' });
    await host.waitForType('welcome');

    const f1 = await host.waitForType('frame');
    const f2 = await host.waitForType('frame');
    assert.equal(f1.seq, 2, '第一条补发必须是非 volatile 帧 seq=2（volatile 1 已丢弃）');
    assert.equal(f1.data, 'bm9ybWFsLTI=');
    assert.equal(f1.sid, 'cccc1111');
    assert.equal(f1.from, 'client');
    assert.equal(f1.volatile, undefined);
    assert.equal(f2.seq, 4, '第二条补发必须是普通帧 seq=4（volatile 3 已丢弃）');
    assert.equal(f2.data, 'bm9ybWFsLTQ=');

    await sleep(150);
    assert.equal(host.msgs.filter((m) => m.t === 'frame').length, 0, '缓存里不应残留 volatile 帧');
  } finally {
    await srv.kill();
  }
});

// ---------------------------------------------------------------------------
// 2. volatile 帧发给在线对端 → 原样转发并带 volatile:true
// ---------------------------------------------------------------------------

test('v1.4.0 volatile 帧发给在线对端 → 收到且带 volatile:true，from/sid/seq/data 正确', async () => {
  const srv = await startServer();
  try {
    const host = await Peer.open(srv.url, { role: 'host', ch: CH, sid: 'hhhh2222' });
    await host.waitForType('welcome');
    const client = await Peer.open(srv.url, { role: 'client', ch: CH, sid: 'cccc2222' });
    await client.waitForType('welcome');
    await host.waitForType('peer-joined');

    client.send({ t: 'frame', seq: 7, sid: 'cccc2222', data: 'dm9sYXRpbGU=', volatile: true });
    const v = await host.waitForType('frame');
    assert.equal(v.from, 'client');
    assert.equal(v.sid, 'cccc2222');
    assert.equal(v.seq, 7);
    assert.equal(v.data, 'dm9sYXRpbGU=');
    assert.equal(v.volatile, true);

    // 普通帧输出保持原样：不带 volatile 字段
    client.send({ t: 'frame', seq: 8, sid: 'cccc2222', data: 'cGxhaW4=' });
    const p = await host.waitForType('frame');
    assert.equal(p.seq, 8);
    assert.equal(p.from, 'client');
    assert.equal(p.sid, 'cccc2222');
    assert.equal(p.data, 'cGxhaW4=');
    assert.equal('volatile' in p, false, '非 volatile 帧不应多出 volatile 字段');
  } finally {
    await srv.kill();
  }
});

// ---------------------------------------------------------------------------
// 3. welcome.caps：两个 role 都含 'volatile'
// ---------------------------------------------------------------------------

test('v1.4.0 两个 role 的 welcome.caps 都含 volatile', async () => {
  const srv = await startServer();
  try {
    const host = await Peer.open(srv.url, { role: 'host', ch: CH });
    const wh = await host.waitForType('welcome');
    assert.ok(Array.isArray(wh.caps), 'welcome.caps 必须是字符串数组');
    assert.ok(wh.caps.includes('volatile'), 'host welcome.caps 必须含 volatile');

    const client = await Peer.open(srv.url, { role: 'client', ch: CH });
    const wc = await client.waitForType('welcome');
    assert.ok(Array.isArray(wc.caps), 'welcome.caps 必须是字符串数组');
    assert.ok(wc.caps.includes('volatile'), 'client welcome.caps 必须含 volatile');
    assert.deepEqual(wc.caps, [...RELAY_CAPS]);
  } finally {
    await srv.kill();
  }
});

// ---------------------------------------------------------------------------
// 4. 大量 volatile 帧不会挤掉离线缓存里的普通帧
// ---------------------------------------------------------------------------

test('v1.4.0 离线 300 条 volatile + 10 条普通 → 上线后 10 条普通全收到', async () => {
  const srv = await startServer({ LOG_LEVEL: 'debug' });
  try {
    const client = await Peer.open(srv.url, { role: 'client', ch: CH, sid: 'cccc3333' });
    await client.waitForType('welcome');

    for (let i = 1; i <= 300; i++) {
      client.send({ t: 'frame', seq: i, sid: 'cccc3333', data: `dm9sLTI=${i}`, volatile: true });
    }
    for (let i = 1; i <= 10; i++) {
      client.send({ t: 'frame', seq: 300 + i, sid: 'cccc3333', data: `bm9ybWFsLTE=${i}` });
    }

    await srv.waitForOutput(/dropping volatile frame for offline peer.*"seq":300/, { timeout: 5000 });
    await srv.waitForOutput(/cached frame.*"seq":310,"queued":10/, { timeout: 5000 });

    const host = await Peer.open(srv.url, { role: 'host', ch: CH, sid: 'hhhh3333' });
    await host.waitForType('welcome');

    const got = [];
    for (let i = 0; i < 10; i++) got.push(await host.waitForType('frame'));
    assert.deepEqual(
      got.map((f) => f.seq),
      [301, 302, 303, 304, 305, 306, 307, 308, 309, 310],
      '10 条普通帧必须全部保留并按 seq 升序补发',
    );
    assert.ok(got.every((f) => f.volatile === undefined && f.sid === 'cccc3333'));
    await sleep(150);
    assert.equal(host.msgs.filter((m) => m.t === 'frame').length, 0, '不应有任何 volatile 帧被补发');
  } finally {
    await srv.kill();
  }
});

// ---------------------------------------------------------------------------
// 5. 背压软水位：volatile 帧被丢弃（warn 带 role/seq/bufferedAmount），不关连接
// ---------------------------------------------------------------------------

test('v1.4.0 背压软水位：停止读取的接收端使 volatile 帧被丢弃，连接保持', async () => {
  const MAX = 16_384; // 16KiB（测试调小）
  const srv = await startServer({ RELAY_MAX_BUFFERED_BYTES: String(MAX), LOG_LEVEL: 'warn' });
  try {
    const host = await Peer.open(srv.url, { role: 'host', ch: CH, sid: 'hhhh4444' });
    await host.waitForType('welcome');
    const client = await Peer.open(srv.url, { role: 'client', ch: CH, sid: 'cccc4444' });
    await client.waitForType('welcome');
    await host.waitForType('peer-joined');

    // 接收端停止读取 → 中继侧 ws.bufferedAmount 上涨
    client.ws._socket.pause();

    // 每帧 payload ≈ 32KiB = 2×MAX（> MAX 且 < 3×MAX）：
    // 一旦某帧使 bufferedAmount 超过 MAX，后续 volatile 帧在“转发前”被丢弃，
    // bufferedAmount 不再增长，因此绝不会触到 4×MAX 硬水位。
    const DATA = 'A'.repeat(32 * 1024);
    const TOTAL = 600;
    for (let i = 1; i <= TOTAL; i++) {
      host.send({ t: 'frame', seq: i, sid: 'hhhh4444', data: DATA, volatile: true });
    }

    // 确定性等待中继打出丢弃日志（含 role / seq / bufferedAmount）
    await srv.waitForOutput(/dropped volatile frame \(backpressure\)/, { timeout: 10_000 });
    const out = srv.output();
    const m = out.match(
      /WARN  dropped volatile frame \(backpressure\) (\{[^\n]*?"role":"client","seq":(\d+),"bufferedAmount":(\d+),"limit":(\d+)\})/,
    );
    assert.ok(m, `warn 日志必须带 role/seq/bufferedAmount；实际输出：\n${out}`);
    assert.ok(Number(m[2]) >= 1, '日志必须带 seq');
    assert.ok(Number(m[3]) > MAX, `bufferedAmount(${m[3]}) 应大于软水位 ${MAX}`);
    assert.ok(Number(m[3]) <= MAX * 4, `volatile 丢帧路径不应触到 4× 硬水位（实际 ${m[3]}）`);

    // 接收端恢复读取，收完已经转发到缓冲区的帧
    client.ws._socket.resume();
    const received = [];
    // 至少会有一些帧在背压前被转发；等首批到达后取稳定计数
    received.push(await client.waitForType('frame', { timeout: 5000 }));
    let stable = 0;
    let lastCount = -1;
    while (stable < 8) {
      const count = received.length + client.msgs.filter((x) => x.t === 'frame').length;
      if (count === lastCount) stable++;
      else {
        stable = 0;
        lastCount = count;
      }
      await sleep(25);
      while (true) {
        const idx = client.msgs.findIndex((x) => x.t === 'frame');
        if (idx < 0) break;
        received.push(client.msgs.splice(idx, 1)[0]);
      }
    }

    assert.ok(received.length > 0, '背压前转发的帧应正常到达');
    assert.ok(received.length < TOTAL, `被丢弃的 volatile 帧不应到达：收到 ${received.length}/${TOTAL}`);
    assert.equal(client.closed, false, '超过软水位只丢 volatile 帧，不关连接');
    assert.equal(host.closed, false, '发送端连接不受影响');

    // 连接仍然健康：恢复后普通帧照常送达
    host.send({ t: 'frame', seq: TOTAL + 1, sid: 'hhhh4444', data: 'cGluZw==' });
    const pingFrame = await client.waitForType('frame', { timeout: 3000 });
    assert.equal(pingFrame.seq, TOTAL + 1);
    assert.equal(pingFrame.data, 'cGluZw==');
    assert.equal(pingFrame.volatile, undefined);
  } finally {
    await srv.kill();
  }
});

// ---------------------------------------------------------------------------
// 6. 背压硬水位：> 4×max → error:backpressure + close 4003，清理幂等
// ---------------------------------------------------------------------------

test('v1.4.0 背压硬水位：超过 4 倍软水位 → error:backpressure + close 4003，清理幂等', async () => {
  const MAX = 4_096; // 4KiB → 4× = 16KiB（测试调小）
  const srv = await startServer({ RELAY_MAX_BUFFERED_BYTES: String(MAX), LOG_LEVEL: 'warn' });
  try {
    const host = await Peer.open(srv.url, { role: 'host', ch: CH, sid: 'hhhh5555' });
    await host.waitForType('welcome');
    const client = await Peer.open(srv.url, { role: 'client', ch: CH, sid: 'cccc5555' });
    await client.waitForType('welcome');
    await host.waitForType('peer-joined');

    // 接收端停止读取；发送端灌**普通帧**（绝不丢弃，cumulative bufferedAmount 持续上涨）
    client.ws._socket.pause();
    const DATA = 'B'.repeat(32 * 1024);
    const TOTAL = 600;
    for (let i = 1; i <= TOTAL; i++) {
      host.send({ t: 'frame', seq: i, sid: 'hhhh5555', data: DATA });
    }

    await srv.waitForOutput(/backpressure limit exceeded, closing connection/, { timeout: 10_000 });
    await srv.waitForOutput(/"role":"client".*"bufferedAmount":(\d+)/, { timeout: 3000 });

    // 恢复读取后，客户端应收到 error:backpressure，随后 close code 4003
    client.ws._socket.resume();
    const err = await client.waitFor((m) => m.t === 'error' && m.code === 'backpressure', { timeout: 5000 });
    assert.equal(err.t, 'error');
    assert.equal(err.code, 'backpressure');
    assert.equal(typeof err.message, 'string');
    const closeInfo = await client.waitClose({ timeout: 5000 });
    assert.equal(closeInfo.code, 4003, `必须以 close code 4003 断开，实际 ${closeInfo.code}`);

    // 清理幂等：对端（host）收到一次 peer-left；重复连接同 role 正常
    const left = await host.waitForType('peer-left', { timeout: 3000 });
    assert.equal(left.role, 'client');

    // 顺序屏障（确定性，不靠 sleep）：中继按到达顺序处理同一条连接的消息，
    // 收到 pong 即证明上面 600 帧**全部**已处理完（要么触发了硬水位、要么进了离线缓存）。
    // 否则残留的在途帧会在 client2 上线后打到它身上——缓存补发（约 19MB）叠加
    // 本用例故意调小的 4KiB 硬水位，会把 client2 也按背压断开，host 就多收到一条
    // peer-left，被误判成「清理不幂等」（实测 6 次里偶发 1 次的假失败来源）。
    host.send({ t: 'ping' });
    await host.waitForType('pong', { timeout: 5000 });

    const client2 = await Peer.open(srv.url, { role: 'client', ch: CH, sid: 'cccc5556' });
    const w2 = await client2.waitForType('welcome', { timeout: 3000 });
    assert.deepEqual(w2.peers, { host: true, client: true });
    await host.waitForType('peer-joined', { timeout: 3000 });
    client2.send({ t: 'frame', seq: 1, sid: 'cccc5556', data: 'b2s=' });
    const f = await host.waitForType('frame', { timeout: 3000 });
    assert.equal(f.sid, 'cccc5556');
    assert.equal(f.data, 'b2s=');

    // 清理无重复通知：host 只收到一次针对旧连接的 peer-left
    await sleep(150);
    assert.equal(host.msgs.filter((m) => m.t === 'peer-left').length, 0, '不应有重复 peer-left');
  } finally {
    await srv.kill();
  }
});

// ---------------------------------------------------------------------------
// 7. 配置默认值与环境变量覆盖
// ---------------------------------------------------------------------------

test('v1.4.0 RELAY_MAX_BUFFERED_BYTES 默认 16MiB，环境变量覆盖', () => {
  assert.equal(loadConfig({}).maxBufferedBytes, 16 * 1024 * 1024);
  assert.equal(loadConfig({ RELAY_MAX_BUFFERED_BYTES: '4096' }).maxBufferedBytes, 4096);
  // 非法值回落默认（沿用 intFromEnv）
  assert.equal(loadConfig({ RELAY_MAX_BUFFERED_BYTES: 'abc' }).maxBufferedBytes, 16 * 1024 * 1024);
  assert.deepEqual([...RELAY_CAPS], ['volatile']);
});
