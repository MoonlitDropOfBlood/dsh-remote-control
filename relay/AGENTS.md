# AGENTS.md — relay/（中继服务器）

WebSocket 哑管道：在 host 与 client 之间**只转发密文帧**，不理解任何业务。
协议契约见 [../docs/PROTOCOL.md](../docs/PROTOCOL.md) §4；全局约定见 [../AGENTS.md](../AGENTS.md)。

## 结构

```
server.js           单文件可跑（Node ≥20 + ws）；导出 createRelay/loadConfig 供测试注入
test/               node:test × 36（hello 校验/转发/离线缓存/顶替/限速/心跳/seq 透传/IPv4+IPv6 双栈
                    + v1.1.3 证明透传/TLS + v1.4.0 volatile/caps/背压）
scripts/smoke.mjs   端到端冒烟（npm run smoke）
README.md           部署文档（systemd + Caddy WSS 反代 + Docker）
Dockerfile          node:22-alpine，非 root
```

## 构建与验收

```bash
npm install && npm test        # 36/36 必须全绿
npm run smoke                  # 真实双端冒烟
PORT=8788 node server.js       # 本机起（联调常用 8788）
```

## 关键约定（改 server.js 前必读）

- **哑管道原则**：frame.data 只做 `typeof string` 校验，绝不解析/解码；
  seq 原样透传（含大数字）；sig 不校验（中继无密钥）。
- **sid 三处透传**：`sid`（发送端实例 id，契约 §4 v1.0.2）必须在**活转发、离线缓存、
  重连补发**三处都带上——只透传一处会让接收端 sid:seq 去重退化为裸 seq，
  误杀新连接 seq=1 的首帧（实测 bug）。
- **离线缓存**：256 条 / 24h，FIFO 丢旧；补发 urgent 优先、其余按 seq 升序。
- **同 channel 同 role 单活跃连接**：新顶旧（旧连接收 `error:replaced` + close 4001，
  **不发 peer-left**；v1.1.3 起顶替时**要发 peer-joined**（带新证明，对端要重新钉扎））。
- **双栈监听**：默认绑定 `::`（IPv4+IPv6），仅 IPv6 不可用时回落 `0.0.0.0`；
  IPv4-mapped 对端地址必须归一为普通 IPv4，保持限速分桶与旧行为一致。
- 心跳：30s 无帧发 ping（应用层 + ws 协议层双发），90s 无消息判死；
  detach 必须幂等（不等异步 close 事件，保证重连看到干净状态）。
- 端口解析允许 `PORT=0`（内核随机端口，测试用）——`intFromEnv` 的 `>0` 判断曾把 0
  回落 8787 导致测试端口冲突（实测坑），portFromEnv 单独处理。
- 限速按 TCP 源地址（不读 header，防伪造）；反代同机部署会共享限速桶，README 有对策。
- **父进程看门狗（v1.1.1）**：以 `DSHRC_RELAY_PARENT_WATCHDOG=1` 启动时，中继会监听
  stdin 的 EOF——父进程（DSH 插件托管它）一旦退出，管道关闭 → 中继自己优雅 `stop()` 后退出，
  **不留孤儿进程**。手工 `node server.js` 不带该变量，行为完全不变。
  托管方见 `../plugin/lib/relay-supervisor.mjs`（只停自己 spawn 的那个 child handle，
  绝不按进程名/端口批量杀）。

## 部署

见 README.md：零公网部署跑在 PC 上即可（手机连 `ws://<PC-IP>:<port>`）；
公网部署用 systemd + Caddy 反代 WSS。RELAY_TOKEN 可选（配置后 hello 必须带 token）。

### v1.1.3：证明透传 + 原生 TLS（契约 §3.4.1 / §3.4.2）

- **哑管道 + 证明透传**：中继**不校验** `sig`（没有密钥），只把对端 hello 里的
  `e/ts/pv/sid/sig` **逐字复制**到 `welcome.peer` / `peer-joined.peer`
  （`extractProof` / `peerProofOf`）。复制时**不重排、不补默认值**。
- **顶替场景也发 peer-joined**（v1.1.3 修订）：加固模式下对端钉着对端的 sid/纪元，
  顶替换了新连接（sid 与纪元都变）→ 对端必须重新钉扎，否则新帧全被丢弃、链路死到重连。
  （v1.1.2 顶替不对端有影响：那时 sid 只用于去重分桶。）
- **原生 TLS**：`RELAY_TLS_CERT` / `RELAY_TLS_KEY`（**PEM 文件路径**）都配 → 以
  **wss://** 提供服务；都没配 → 明文 ws://（默认不变）；**只配一个 / 文件读不到 /
  证书非法 → 启动即失败**（绝不静默降级成明文）。TLS 是抗重放最彻底的防线
  （服务端身份认证 → 中继无法冒充对端）。

### v1.4.0：volatile 帧 / caps / 背压（契约 §4）

- **哑管道不变**：`volatile` 只是帧信封顶层字段，与 `urgent`/`sid` 同级；中继照旧只做
  `typeof data === 'string'` 校验，绝不解析 `frame.data`。`volatile === true` 时原样带进
  发给对端的 `frame.volatile`；其他值/缺省视为普通帧（普通帧输出逐字节不变，不凭空多字段）。
- **volatile 永不缓存**：`deliverFrame` 里判断——目标在线时照常转发；目标不在线（或非 OPEN）
  时**直接丢弃、不进离线缓存**（只记 debug），不会挤占普通帧的 256 条/24h 额度。离线缓存
  与补发仍只存普通帧（含 `sid`/`urgent` 原逻辑），`CachedFrame` 不存 volatile。
- **能力声明**：`welcome.caps = [...RELAY_CAPS]`，`RELAY_CAPS` 是导出常量（冻结的
  `['volatile']`）。hello 成功后两个 role 都带 `caps`；旧端忽略未知字段，旧中继不带。
- **背压水位**：`cfg.maxBufferedBytes` 来自 `RELAY_MAX_BUFFERED_BYTES`（`intFromEnv`，
  默认 `16777216` = 16MiB）。转发 `frame` 前看**目标连接** `ws.bufferedAmount`：
  - `> maxBufferedBytes` 且帧是 `volatile` → **丢该帧**（warn 日志必须带 `role`/`seq`/
    `bufferedAmount`），**不关连接**；
  - `> maxBufferedBytes * 4` → 先给目标连接发 `{t:'error', code:'backpressure', message}`，
    再以 close code **4003** 关闭；清理顺序：`clearTimeout(helloTimer)` + `detachFromChannel`
    + `conns.delete` + `ws.close(4003)`（兜底 unref 定时器 5s 后 `terminate`）。`detachFromChannel`
    自身幂等（置空 `conn.ch`/`conn.role`），异步 `close` 事件再到达时不会重复 `peer-left`/清理；
    对端在线时照常立刻收到一次 `peer-left`。
  - **普通帧绝不因软水位被丢弃**；4 倍硬水位对任何帧都生效（连接已不可持续）。
  - 检查在 `sendJson` 之前；4 倍阈值判断要放在 volatile 丢弃判断**之前**。
- **测试坑**：背压测试通过 `client.ws._socket.pause()` 让接收端停止读取，并用调小的
  `RELAY_MAX_BUFFERED_BYTES` + `startServer({ LOG_LEVEL: 'warn' })` 的 `waitForOutput`
  确定性等待丢弃/断开日志；volatile 丢帧测试里每帧大小取 2×软水位（落库后 ≤3×，
  不会误触 4× 硬水位）。不要用固定 sleep 赌背压触发，也不要把普通帧灌到超过 4× 又期望不断开。
  - **硬水位用例里开第二条连接前必须先加顺序屏障**（`host.send({t:'ping'})` → 等 `pong`）：
    中继按到达顺序处理同一条连接的消息，收到 pong 才证明那 600 帧都处理完了。少了这步，
    残留的在途帧会打到新连接上（缓存补发约 19MB + 本用例故意调小的 4KiB 硬水位）→ 新连接
    也被 4003 断开、host 多收一条 `peer-left`，被误判成「清理不幂等」（实测 6 次偶发 1 次；
    12 次定向复现 3 次，证据：新连接收到 `error:backpressure` + close 4003）。
  - **已知边界（暂不处理）**：`flushCache` 直接 `sendJson`、不查水位；离线缓存攒满大帧后补发
    会把 `bufferedAmount` 顶得很高，此时**下一条**经 `deliverFrame` 的帧可能直接触发 4× 硬水位
    把刚重连的对端断开。默认水位（硬 64MiB）下需要 256 条近 1MiB 的缓存帧才够得着，属极端场景；
    真要治得改设计（补发后短暂豁免 / 限制补发字节数），不在 v1.4.0 范围内。
