# AGENTS.md — e2e/（协议参考实现与联调工具）

协议 v1 的**第三份独立实现**（JS/Node），与 plugin、app 交叉验证；
mock 两端用于无真机/无 DSH 的联调。契约见 [../docs/PROTOCOL.md](../docs/PROTOCOL.md)。

## 结构

```
protocol.mjs      信封 + HKDF/AES-GCM 参考实现 + assertKat()（契约 §7 KAT，含 AAD role/seq 绑定）
link.mjs          中继链路层（hello/welcome/frame/心跳/sid:seq 去重/重连退避/outbox 缓冲）
                  + LoopbackLink/createLoopbackPair：进程内直连回环（自测用，不经中继）
mock-host.mjs     模拟 DSH 端：假会话、流式回复、审批问答演示（给 App 无 DSH 联调）
                  + v1.2.0：附件分块上传（begin/chunk/commit/abort）+ prompt uploads
                    + 历史 files[]/images[]（与插件 §5.11 同口径）
                  + v1.0.7：模式/权限/模型目录、真实归档事件、steps 与 reasoning 历史/直播
                  + v1.0.8：模型 efforts 强度目录、session.selectModel / session.model、
                    模型变化广播 session.modelChanged
mock-phone.mjs    模拟手机端：命令行 REPL（list/new/prompt/cancel/answer）
tunnel-client.mjs  **手机侧 Web 隧道参考实现**（契约 §5.15 v1.4.0）：web.session / 多路流 / 窗口 credit /
                  seq 连续性 + HTTP 响应解析（chunked）；Phase 2 扩展 `activity`/`send`/`blocked` 事件
                  与测试钩子；http 流禁止客户端发 `tunnel.eof`；`buildWebTunnelHello`/`hello()` 自动并入
                  `web-tunnel-v1` feature。
web-tunnel-test.mjs v1.4.0 隧道联调：真中继 + 插件 WebTunnel/RelayClient + 参考手机端 + 假 DSH Web 服务
live-tunnel-smoke.mjs 真实宿主冒烟：**隔离**的临时 DSH_HOME + 临时中继 + 第二个 DSH 进程（插件从仓库联接）
                  + 参考手机端，走 index → combo → POST /api → /api/remote.mux 全链路；不碰真实配置与真实 channel
tunnel-host-harness.mjs **可复用宿主 harness**（Phase 2）：临时中继 + 插件 WebTunnel/RelayClient + 假宿主 ctx +
                  假 DSH Web 监听器（真按注册的 authentication provider 鉴权）+ 宿主侧控制面；可 `--json` 作为
                  Kotlin/集成测试的 CLI 宿主进程。web-tunnel-test 已改为复用本模块（不再复制装置）。
loopback-proxy.mjs **手机侧回环代理参考实现**（契约 §5.15.6，Phase 2）：127.0.0.1 随机端口 + 随机前缀门禁、
                  HTTP/1.1 keep-alive / chunked 原样流式 / 响应头逐字回传 / WS 原始字节直穿 / maxStreams 排队 /
                  401 重开会话重放 + 重认证排队 / seq-gap、client-stall、双向 client-idle 兜底 / stop 与 reset；
                  另导出纯函数 `gateHttpRequest` / `rewriteProxyResponseHead` / `stepChunkedBody` 供三端差分对拍。
proxy-test.mjs     Phase 2 回环代理端到端用例（自带临时中继与 harness，不读真实配置）。
auto-test.mjs     自动化联调（读本机插件配置做真实链路验证；E2E_PROMPT=1 跑 prompt 闭环）
                  + v1.0.6/1.0.7/1.0.8 新链路用例（回环 + mock host 恒跑；真实宿主探针尽力而为）
                  + v1.2.0 附件用例（回环 + mock host：上传→prompt→历史 files/images→消费/abort）
                  + E2E_LOOPBACK_ONLY=1：只跑回环用例（手机在线时用，不连真实中继）
probe-raw.mjs     原始帧探针（看帧顶层字段，如 sid 是否透传）
device-live-host.mjs **设备端到端用的常驻宿主**（Phase 2）：临时 DSH_HOME + 临时中继 + 第二个 DSH
                  （`--profile web --port 0 --no-open`，插件从仓库 `plugin/` 联接）+ 打印一行配对 JSON
                  后**一直挂着**，等真机/模拟器上的 App 连进来；`--relay-port <port>` 固定中继端口
                  （配合 `adb reverse` / `hdc rport`）。stdin EOF 默认**不**退出（受管后台作业的 stdin
                  常是关着的，`--watch-stdin` 才把它当退出信号）。每次启动都**随机生成新的
                  channel/secret + 新的临时 home**。
```

## 用法

```bash
node -e "import('./protocol.mjs').then(m=>{m.assertKat();console.log('KAT OK')})"
node mock-host.mjs ws://127.0.0.1:8788 KMNPQRTVWXY23456 <secret>     # 终端 1
node mock-phone.mjs ws://127.0.0.1:8788 KMNPQRTVWXY23456 <secret>   # 终端 2
node auto-test.mjs ws://127.0.0.1:8788                               # 真实插件链路（见下方警告）
E2E_LOOPBACK_ONLY=1 node auto-test.mjs                              # 只跑回环用例（手机在线也安全）
node web-tunnel-test.mjs                                            # v1.4.0 隧道联调（自带临时中继，不读真实配置）
node live-tunnel-smoke.mjs                                          # 真实宿主冒烟（隔离环境；DSH_INSTALL_DIR 可指定安装目录）
node proxy-test.mjs                                                 # Phase 2 回环代理端到端用例（129 项）
node tunnel-host-harness.mjs --json                                 # 宿主 harness CLI：stdout 一行 JSON，stdin EOF/SIGTERM 退出
```

> `live-tunnel-smoke.mjs` 会**另起一个 DSH 进程**（`--profile web --port 0`，独立 `DSH_HOME`）并把仓库
> `plugin/` 联接进它的 profile——**不会**重载/改动用户正在运行的 DSH，也**不会**读写真实
> `~/.dsh/remote-control/config.json` 或占用真实 channel。脚本自己起停所有子进程（只 kill 自己 spawn 的
> child handle）；跑完临时目录会被清掉。找不到本机 DSH 安装时打印 SKIP 并以 0 退出。

> **设备联调必须「全新临时宿主 + 新建远程档案」**（2026-12-25 踩坑）：`device-live-host.mjs` 每次都是
> 新 channel/secret，而手机 App 里**编辑已有档案**的 channel 会保留「已接受的对端纪元」锚点
> （契约 §3.4.1）→ 新宿主（纪元从 1 起）被手机判为**纪元回退**、连接错误；反过来手机新建档案后
> 纪元归 1，而宿主若已记着更高的对端纪元 → 宿主拒绝并**反复重连**（手机只看到主机上下线抖动，
> 日志里是 `host joined (proof accepted, epoch=N)` / `host left` 交替）。逃生口是宿主「轮换密钥」
> （`plugin/lib/pairing.mjs` 换 channel+secret 同时重置锚点）；e2e 一律换新档案或换新宿主。

## ⚠️ 手机在线时不要跑 auto-test.mjs 的真实宿主链路

- 中继是「**同 channel 同 role 单活跃连接：新顶旧**」（契约 §4）。手机与
  `node auto-test.mjs` 用**同一个 channel + client 角色**时，两边会互相顶替：
  中继把旧的踢掉 → 旧的自动重连 → 又把新的踢掉 → **每秒互抢**，手机被反复断连。
- 因此：**真实手机在线时不要直接跑 `auto-test.mjs` 的真实宿主链路**（它默认读
  `~/.dsh/remote-control/config.json` 的真实 channel + relayUrl）。
  要跑真实链路，先让手机离线；或用**独立临时 channel/端口**另起一套
  （临时 relay + 临时 config.json + `DSH_HOME=<临时目录>`），别用真实 channel。
- **首选 `E2E_LOOPBACK_ONLY=1 node auto-test.mjs`**：它**不读真实 config、不建真实 RelayLink**，
  只跑进程内回环 + mock host（自带临时 channel/secret，不经中继、不占真实 channel）。
  手机在线时的例行回归一律用它。
- link.mjs 已做防护：收到中继 `replaced` / `bad-hello` 错误帧即**停心跳、停自动重连**
  （close 回调不复活），避免互抢成死循环；`close()` 幂等。

## 临时进程安全（2026-10-24 误杀 DSH 后固化）

- 临时 relay/mock 必须**分别**用 `bash(run_in_background=true)` 启动并记录 job id；
  命令内部禁止再写 `&` 让子进程脱离受管 job，停止只用对应 `job_kill`。
- **禁止** `taskkill /IM node.exe`、`Stop-Process -Name`、按端口批量反查 PID 后强杀。
  2026-10-24 plugin-host 曾用 `netstat :18803 → taskkill /F /PID` 未核验进程身份，
  误杀 DSH 后端；不得复现该清理方式。
- 发现遗留进程时先报告 Lead，核验可执行路径/父进程/命令行；不能确认归属就不动它。

## 关键约定

- 本目录代码是**验证工具**，不是产品代码：协议改动时三方（plugin/app/e2e）同步改，
  但 KAT 向量永远不变。
- channel 示例必须用合法 RFC4648 base32（`^[A-Z2-7]{16,64}$`，如 KMNPQRTVWXY23456）
  ——历史上示例串带 8/9 被中继 bad-hello 拒过。**注意数字只能是 2-7**（没有 0/1/8/9），
  临时 channel 也别写成 `TMP…TEST1` 这种含 1 的串。
- link.mjs 的 outbox（未 open 时缓冲发送）与 sid:seq 去重是踩坑后补的，别删：
  请求早于 WS open 会被静默丢弃；裸 seq 去重会误杀新连接的 seq=1。
- **LoopbackLink 的 seq 必须在 send 时刻定格**：连续多次 send 会把多帧排进微任务队列，
  投递时再读计数器会拿到更大的 seq → AAD 不匹配 → 整帧解密失败（已踩）。
- mock-host 是 App 的联调靶子：文本含 "approve" 触发审批问答演示。
- **mock host 拒绝对端证明 → 进程直接退出**：link.mjs 的致命错误（纪元回退
  `epoch-regression` / 证明非法）按设计**不再重连**，事件循环随之空掉 → `node mock-host.mjs`
  进程结束、宿主静默消失（联调现场表现为「宿主收到请求但一条不回」）。
  触发条件：用**纪元更旧**的客户端连同一个 channel（例如另起一个 mock-phone 复用旧
  channel，它会带着自己持久化的旧纪元连上来）。
  → 换随机 channel，或删掉 `/tmp/dshrc-e2e-epoch-{host,client}-<channel>.json` 后重开；
  看到「host 突然不回包」先查 mock host 进程是否还在。
- auto-test.mjs 的 relay 地址优先取插件配置里的 `relayUrl`（argv 可覆盖）——
  本机中继常跑在 8788，硬编码 8787 会连不上。
- **隧道帧全部 `volatile`**（契约 §4 / §5.15）：普通帧会被中继离线缓存 256 条/24h；隧道帧缓存下来
  既占内存又会在重连后重放（bearer 会过期）——`web.session` 的**回包**同样要 volatile。
  **但只有中继 `welcome.caps` 声明了 `volatile` 才标**（`tunnel-client.mjs` 用 `link.relayCaps` 门控，
  插件侧 `#volatileFlag()` 同理）；没声明时按普通帧发且不开放 Web 隧道。测试里直发的
  `client.link.send(msg(...), false, true)` 跑在声明了 caps 的真中继上，行为正确。
- `live-tunnel-smoke.mjs` 的 WebSocket 帧编解码是测试自带的最小实现（只支持文本帧 + 客户端掩码），
  隧道本身对字节不敏感；不要把它当成可复用的 WS 客户端。
- **`web-tunnel-test.mjs` 的假 DSH 升级 socket 要同时听 `end` 和 `close`**：`http.Server` 恒为
  `allowHalfOpen=true`，升级后的 socket 收到对端干净 FIN 只发 `end`、**不会**自动 `close`（半开挂着）。
  只听 `close` 会让「客户端 abort → 宿主拆上游 socket」这条用例永远等不到（曾被误判成
  「abort 帧没送到中继」，实际宿主早收到了 `tunnel.abort` 并拆了 socket）。测试里 `end` 里顺手
  `socket.destroy()` 收掉半开连接，并挂 `error` 兜底（RST 不至于 unhandled）。
- **`makeHost` 的 `hostCtx.effect` 真的收集清理回调**，`swapConnection({cleanupFirst, between})`
  支持两种宿主 scope 顺序（先旧 cleanup 再新 inject / 先新 inject 再旧 cleanup，后者用 `between`
  在中间立刻开一个会话）——⑭ / ⑭b 靠它覆盖「迟到的旧 cleanup 不得误杀新会话」。别把它退回 no-op。

## Phase 2：宿主 harness（tunnel-host-harness.mjs）

`web-tunnel-test.mjs` 已改为从这里导入 `startTempRelay` / 假 DSH / 假宿主 / 客户端 / 旧中继替身，
不再保留第二份装置；新用例直接 `import { startTunnelHost } from "./tunnel-host-harness.mjs"`。

```js
const host = await startTunnelHost({
  // 可选：channel / secret / relayToken / requireAuth（默认 true）/ limits / log
});
// -> { relayUrl, channel, secret, relayToken, origin, controlUrl, requireAuth,
//      web, tunnel, host, relay, control, stop() }
```

- 每次随机生成合法 base32 channel（`^[A-Z2-7]{16,64}$`）与 secret；中继只绑 `127.0.0.1:0`；
  `stop()` 幂等关闭控制面、假 DSH、插件链路与临时中继。没有子进程与临时目录。
- `web` 的假 DSH 监听器**真的走插件注册的鉴权 provider**（假宿主 ctx 用 `connection.authentication`；
  DSH 0.4 的真宿主是 `connection:authentication`，插件两代服务名都试）：
  provider 返回 `undefined` → 401；`requireAuth:false` 仅用于特殊测试。
- 内置路由：`GET /`（带 `<base href="./">` 与 `./assets/app.js`、`./plugins/??combo`）、
  `GET /assets/*`、`GET /plugins/*`（chunked combo）、`POST /api/<ns>/<method>`
  （`{type:"server-response",rpcId,result:{ok:true,value:{ns,method,args,requestType}}}`）、
  `GET /echo|/big|/hold`、`Upgrade /ws`（回声）；`web-tunnel-test` 还依赖 `web.received` 的旧形状
  （`method/url/headers/body/principal/interactions/expectedSha256/closed`）。
- 控制面（仅 `controlUrl` 的 `127.0.0.1` 随机端口可达）：

| 方法/路径 | 作用 |
|---|---|
| `GET /requests` | 已收请求**数组**；`method/target/headers` 脱敏，`authPresent` 表示 bearer 是否存在；`x-dsh-pocket-auth` 只回 `"[redacted]"`，不含 body |
| `GET /stats` | 请求数/鉴权开关/tunnel 状态/relayCaps/Peer 存活数/failNext 状态等安全统计 |
| `POST /fail-next` | `{status,count,pathPrefix?}`：接下来 N 个匹配请求直接回该状态（如 401）；`pathPrefix` 匹配 URL 或 pathname 前缀 |
| `POST /rotate-auth` | `tunnel.reset("harness-rotate")`（轮换 bearer、dispose Peer）；旧 bearer 再打假 DSH 直接 401 |
| `POST /route` | `{method,path,status,headers,body}` 追加/覆盖自定义路由（后加优先；支持 header 数组，如多个 `Set-Cookie`） |

`/route` 的测试扩展字段（可选）：`bodyBase64`（二进制）、`chunked:true` + `chunkSize`（分块写）、
`delayMs`（延迟响应，用于排队用例）、`rawResponse`（绕过 Node 响应分帧，直接写监听器 socket 字节，
用于造「无 CL 无 TE」响应）。

**CLI**（Kotlin/集成测试可 spawn）：

```bash
node e2e/tunnel-host-harness.mjs --json
# stdout 仅一行：{"relayUrl":"ws://127.0.0.1:PORT","channel":"...","secret":"...",
#                  "relayToken":"","origin":"http://127.0.0.1:PORT",
#                  "controlUrl":"http://127.0.0.1:PORT","requireAuth":true}
# 日志全部走 stderr；保持运行直到 stdin EOF 或 SIGTERM（收到信号后退出）。
```

注意 `createRelay().start()` 会无条件 `console.log("relay listening port=…")`；`startTunnelHost`
在本进程启动中继时把这段临时重定向到日志回调，**别删**——否则 CLI 的 stdout 不再是纯 JSON。

## Phase 2：回环代理（loopback-proxy.mjs，契约 §5.15.6）

```js
import { startLoopbackProxy } from "./loopback-proxy.mjs";
const proxy = await startLoopbackProxy({
  link,                    // 或 { relayUrl, channel, secret, relayToken }
  stallMs: 15000,          // 默认 15000
  maxQueue: 32,            // 默认 32；maxStreams 默认取 session.limits.maxStreams（可传 maxStreams 仅测试覆盖）
  log: (level, message, extra) => {}, // 可选；proxy.logs 也会保留最近 500 条安全日志
});
// -> { url: "http://127.0.0.1:<port>/<prefix>/", port, prefix, stop(), stats(), on(), off(),
//      stopped, logs, _test: { client } }
```

- 事件：`unavailable {reason}`（`relay-no-volatile` / `web-unavailable` 原因 / `unauthorized`）、
  `reset {reason}`（链路断开/关闭、peer-left、fatal）、`stream-abort {id, reason}`。
- `prefix` 每次启动 24 字节随机 base64url（192 bit）；`url` 带尾部 `/`，可直接交给 WebView 加载。
- `stats()` 含 `activeStreams/activeHttp/activeWs/queueLength/maxStreams/maxQueue/stallMs/stopped`、
  计数器（`requests/responses/wsUpgrades/queuedTotal/rejected503/reauth/reauthOk/reauthFail/seqGap/stall/clientIdle/
  bytesToHost/bytesFromHost/gateRejected/unauthorized/unavailable/peakActiveStreams`）与
  `gateRejectedPaths` / 别名 `rejectedPaths`（最多 16 条、去重、**只到 `?` 之前**的被拒路径前缀环形缓冲；
  绝不记 header/body/query/bearer）。
  这是设备端诊断「DSH Web 壳是否发根绝对路径请求」的依据，改动时保持脱敏。
- 测试钩子：`proxy._test.client.testHooks.dropInbound(m, stream)` 返回 true 丢弃入站帧；
  `proxy._test.client.testHooks.holdCredit = true` 扣住入站 `tunnel.credit`；
  `beforeOpenSession` 可在重开 `web.session` 前挂起/拒绝（测重认证排队与失败）；`onSend` 记录实际发帧；
  `proxy._test.activeStreams()/currentRequests()` 供确定性注入 401/unknown-stream 等测试。生产不要设置。
- 纯函数导出（供三端差分对拍，行为不变）：`gateHttpRequest(rawHead,{port,prefix})`、
  `rewriteProxyResponseHead(rawHead,{sessionOrigin,proxyPort,prefix,method,wantsClose,interim})`、
  `initialChunkedBodyState()` + `stepChunkedBody(state,buf)`（以及 `rewriteProxyLocation` /
  `REPLAY_BODY_LIMIT`）；入出参形状见函数 JSDoc。

### 门禁 / 转发约定

- 只绑 `127.0.0.1:0`；只接受 `Host` **精确等于** `127.0.0.1:<port>`（缺失/多值/其它 Host → 404）。
- 请求行先归一化绝对 `http(s)://…` 为 origin-form；路径必须**等于 `/<prefix>` 或以 `/<prefix>/` 开头**
  （`/<prefix>` 视为 `/`，query 原样保留）。
- **门禁状态码统一（§5.15.6 补订）**：`CONNECT`（**大小写不敏感**）/ Host 不符 / 无前缀 /
  `//` 开头（含绝对形式归一化后、剥前缀后）→ **404**；畸形请求头（缺冒号、obs-fold、非法头名/请求行、
  非法或冲突 Content-Length）/ 非 chunked 的 `Transfer-Encoding`（chunked 必须是最后一个编码，
  `gzip, chunked` 允许，`gzip` / `chunked, gzip` 拒绝）/ 超长头 → **400**。
  全部计入 `gateRejected`、把路径（绝对形式归一化为 pathname、截到 `?` 之前、≤256 字符）记入
  `gateRejectedPaths`，**不转发、不开流、不计 `requests`**。
- 剥前缀后请求头原样发给隧道（Host/Origin/Cookie 等由插件按 §5.15.3 统一重建）；
  请求体按 `Content-Length` / `Transfer-Encoding: chunked` 原样流式转发，**保留原始 chunk 帧**
  （chunk 扩展、CRLF、trailer 都不重编码）。
- 响应头逐字回传，只允许三处改动：① 删 `Set-Cookie` / `Set-Cookie2`；② 把指向 `session.origin` 的绝对
  `Location` 改成 `http://127.0.0.1:<proxyPort>/<prefix>/<path><query><hash>`；③ 响应无 `Content-Length`
  且无 `Transfer-Encoding` 且非 `HEAD` 时补 `Connection: close`，并在 `tunnel.eof` 后关浏览器连接。
  其余头（含 `Content-Encoding`、`Content-Length`、`Transfer-Encoding`）和 body 字节不改；不重新分帧。
  **1xx interim（100/103 等，101 除外）** 也剥 `Set-Cookie`/`Set-Cookie2`、改写同 origin 绝对 `Location`，
  其余原样透传，但**不补** `Connection: close`（随后继续解析终态响应）。
- `Upgrade: websocket` 走 `ws` 流；101 响应头与之后双向字节**原样直穿**，不解析 WS 帧。
  浏览器侧 HTTP/1.1 keep-alive 复用与隧道流无关，每个请求新开一条 `http` 流。
- **`tunnel.eof` 方向（§5.15.2 补订）**：客户端**绝不对 `http` 流发 `tunnel.eof`**（`TunnelStream.eof()`
  对 http no-op；浏览器连接关闭/中止 http 一律 `tunnel.abort{reason:"client-abort"}`）；
  `ws` 升级流保留半关闭：浏览器关闭 → 客户端发 `tunnel.eof`。
- 活流达 `maxStreams` 时按 FIFO 排队（暂停浏览器 socket，不向宿主开流）；超过 `maxQueue` 立即 503。

### 完整性 / 认证 / 生命周期

- **seq-gap**：入站 `tunnel.data` 非连续（或非法 base64）→ `tunnel.abort{reason:"seq-gap"}`、销毁该流；
  http 尚未回头部时回 502、ws 直接断开；其它流不受影响。
- **http 无进展兜底 `client-idle`**（§5.15.4/§5.15.6 补订，**双向**）：每条 **http** 流镜像宿主空闲口径，
  `httpIdleMs` 取自会话 `limits`（不写死）；该时间内既没有收到任何入站隧道帧（`credit/data/eof/abort`），
  **也没有本流出站进展**（`tunnel.head` 已发 / 调度器又发出一块 `tunnel.data`）→
  `tunnel.abort{reason:"client-idle"}` 并销毁该流：未回头部回 502，已回头部直接断浏览器连接。
  `ws` 流**不设**这个兜底（长连接可长期静默）。它和 `client-stall` 独立：stall 只在窗口耗尽时计时，
  client-idle 不看窗口；慢速上传只有出站进展、收不到 credit 时不得被误杀。
- **停滞检测** `client-stall`：发送方窗口耗尽（`stream.waitingForCredit` 或 `outstanding >= windowBytes`）
  且 `stallMs` 内没有收到该流的 `tunnel.credit/data/eof/abort` → `tunnel.abort{reason:"client-stall"}`，
  http 回 502 / ws 断开。`blocked` 事件覆盖「剩余窗口放不下下一块、实际 outstanding 略小于 windowBytes」
  的真实满窗等待（契约 §5.15.4 已明确「窗口耗尽（剩余额度不足以发出下一块）」口径；按字面
  `>= windowBytes` 会漏判，已踩）。
- **401 / `unknown-stream` 重放**：任一 http/ws 响应为 401，或宿主对新流回 `tunnel.abort{reason:"unknown-stream"}`
  （会话失效）→ 对在途流发 `client-reset` 拆全部活流（其它在途请求由页面重试）、
  `tunnel.openSession()` 重新 `web.session` 一次（新 bearer）并重放该请求；仍 401 →
  `unavailable{reason:"unauthorized"}` + 停代理。重放成功后代理继续运行。
  - **请求体未收完**（§5.15.6 补订）：先停止向旧流转发，继续从浏览器读完并捕获**原始请求体**
    （含 chunked 原始分帧字节）≤ **256KiB**（`REPLAY_BODY_LIMIT`）后再重放；超限（`!replayable`）→ 502；
    浏览器半关闭但请求体未读完 → 502；浏览器连接完全关闭则清理当前请求（无法回包）并继续为队列恢复会话。
  - **重认证期间保留排队**（§5.15.6 补订）：已排队（等待 maxStreams）与重认证期间新到的请求**不销毁、不立即
    502**，继续排队等待新会话（上限同 maxQueue，默认 32，超出 503）；新会话就绪后先重放触发者再放行队列。
    重开失败 → 触发请求与排队请求均 502，并发 `unavailable{reason}`（`web-unavailable:<原因>` 或
    `reauth-failed`）后停代理。
- **1xx interim**：`100 Continue` / `103 Early Hints` 等（101 单独处理）也剥 `Set-Cookie`/`Set-Cookie2`、
  改写同 origin 绝对 `Location`，其余原样透传、不补 `Connection: close`，随后继续解析终态响应。
- **宿主侧 reset 的补偿**：插件 `WebTunnel.reset()` 不发任何流级消息（§5.15.5 reset 不发消息），
  新流会收到 `tunnel.abort{reason:"unknown-stream"}`；代理把它与 401 同口径处理（一次 re-session + 重放）。
  reset 瞬间已在途的 **http** 旧流由 `client-idle` 兜底（`httpIdleMs` 后 abort + 502/断连）；
  **ws** 旧流按契约不设空闲兜底，reset 时需等浏览器/连接自身断开。
- **链路断开/重连/配对轮换/显式 `link.close()`**：立即拆全部流、销毁浏览器连接、关监听并派发
  `reset{reason}`；不自动重启代理，调用方按链路代次重新 `startLoopbackProxy`。
- `stop()`：发 `tunnel.abort{client-abort}`（活流）→ `web.close`（仅 caps 含 volatile 时标 volatile）→
  关服务端与全部浏览器连接；幂等；自建链路模式额外关掉自建 RelayLink。
- caps 不含 `volatile`：启动时不发 `web.session`、不监听端口，返回 `url:null, stopped:true` 并在 microtask/
  `setImmediate` 后派发 `unavailable{reason:"relay-no-volatile"}`（调用方 `await` 后立刻 `on()` 仍能收到）。
- 日志/`stats()`/控制面绝不输出 bearer、请求头原文、请求体或响应体。

## Phase 2 踩坑记录

- **`RelayLink` 没有 `ready` getter**（只有 `RelayClient` 有）：代理启动要等 `onStatus("ready")`
  或 `relayCaps` 出现；`"ready" in link` 为 false 时不能直接当作已就绪（否则在 welcome 前读到
  `relayCaps:[]`，误报 `relay-no-volatile`）。传入已就绪的旧中继 RelayLink 时可能错过 ready 事件，
  故代理在 `ws.readyState===1` 且 1s 内无 caps 时按兼容模式继续（随后 caps 空 → relay-no-volatile）。
- **`RelayLink.close()` 先置 `closed=true`，WS close 回调不再派发 `disconnected`**：外部传入 link 被主动
  close 时默认没有事件；代理用 `WeakMap` dispatcher 包了一层 `link.close` 通知 `reset`，stop 时恢复原回调。
- **浏览器 FIN 即连接关闭**：http 在途请求收到 `end` 要 `tunnel.abort(client-abort)` 并释放（ws 升级流走
  `tunnel.eof`，由 close 收尾）。`proxy-test` 的 `rawRequest` 因此用 `socket.write(raw)` 而非
  `socket.end(raw)` 半关闭写端，避免服务端把「还要读响应」误判成浏览器已关；需要半关闭的慢速上传
  也保持写端打开直到响应结束。
- **`pumpBody` 的 promise 必须在 IIFE 返回后 `.then(clear,clear)` 清理**：async IIFE 可能同步跑完
  （`conn.buf` 为空/在 401 恢复期间 drain 尚未收到新字节），若在 IIFE 的 `finally` 里置 null，会被
  后面的赋值覆盖成一个已决 Promise → 后续 `pumpBody` 永远返回旧 Promise 而不消费新字节（已踩，
  401 中途到达的慢速上传因此卡死）。
- **WebSocket 升级后浏览器 FIN 不触发 `close`**：回环代理 `net.Server` 必须 `allowHalfOpen:true`（否则
  浏览器半关闭写端会截断响应），同时升级后的 WS 收到 `end` 要主动 `destroy()`，否则对端 `destroy()`
  会留下半开 socket，`activeWs` 永不归零。
- **Node `http.Server` 会自动给无 CL 的响应加 `Transfer-Encoding: chunked`**：要测「CL/TE 都没有」的
  `Connection: close` 兜底，harness 的 `/route` 用 `rawResponse` 直接写原始 socket 字节；普通
  `chunked:true` 路由则靠多次 `res.write` 产生真实 chunked 帧。
- **`POST /route` 的 JSON 不能传 Node Buffer**（会被序列化成 `{type:"Buffer",data:[...]}`，服务端
  `String(body)` 变 `"[object Object]"`）：二进制/大 body 用 `bodyBase64`。
- **停滞检测不能只看 `outstanding >= windowBytes`**：TCP/分片边界会让最后一块小于 `chunkBytes`，剩余额度
  放不下下一块时发送阻塞但 `outstanding` 略小于窗口；`TunnelStream` 因此补 `blocked` 事件与
  `waitingForCredit` getter。
- **原始 TCP 代理的响应头/body 不能走 `http.ServerResponse`**：会重排/改写头、自动补 Date/Connection 或
  重编码 chunked；本实现用 `net.Server` 自解析请求/响应，保证「逐字回传、只改三处」。
- `sendRoute` 要 `await setImmediate` 分块写，否则大 body 会被 Node 合并成单个 chunk；测试仍以原始
  chunk 帧可解码 + 头保留为准，不依赖具体 chunk 数量。
- **hello.features**：`TunnelClient` 只负责隧道、不自动发业务 hello；参考客户端若发业务 hello 用
  `TunnelClient.hello()` / `buildWebTunnelHello()`，自动并入 `web-tunnel-v1`（§5.15.1，仅信息性）。
- 顺序屏障：断言前用 `waitFor` 等 `activeStreams===0` / `host.tunnel.status().streams===0`，或等一个
  后续请求成功，再检查事件/计数；中继硬水位与缓存补发仍可能造成偶发时序差。
