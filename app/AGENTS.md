# AGENTS.md — app/（HarmonyOS 手机 App）

DSH Pocket（DSH 遥控器；ArkTS / ArkUI，DevEco 工程，bundleName=com.dukedsh.remotecontrol）。
协议契约见 [../docs/PROTOCOL.md](../docs/PROTOCOL.md)；全局约定见 [../AGENTS.md](../AGENTS.md)。

## 结构（devecocli create 脚手架，勿手搓骨架）

```
entry/src/main/ets/model/    protocol(KAT向量) / crypto(HKDF+AES-GCM+HMAC) / link(WS链路)
                             store(Preferences) / connections(多远程配置) / sessionstore(事件仓)
                             attachments(输入框附件：选择/转码/分块上传) / attachment-plan(纯 TS 上限与分块)
                             push / theme / pairqr / logger(@duke/logan-ext 双写日志)
                             events(eventpost 事件契约) / routes(hrouter 统一跳转)
entry/src/main/ets/pages/    Index(会话列表=**首页**) / ConnectionsPage(多远程连接管理)
                             NewSessionPage(新建会话: 目录/模型+强度/模式/权限) / SessionDetailPage(统一时间线)
                             AskCards + ApprovalQueuePage(审批提问) / AboutPage / FieldInput
entry/src/main/ets/_generated/hrouter/   hrouter-compiler 生成的 NavDestination wrapper
                             （构建产物勿手改勿入 git；路由表=resources/base/profile/router_map.json）
```

## 构建与验收（三件套，缺一不可）

```bash
devecocli build                                    # cwd=app/，必须 BUILD SUCCESSFUL
# linter-cli（双 --sdk-path：@kit.PushKit/@kit.ScanKit 在 hms 树！
#             --package-manager-type ohpm：解析 oh_modules 里的三方库）
node <linter-cli>/bin/linter-cli.js --input <file>.ets \
  --sdk-path ".../sdk/default/openharmony/ets" --sdk-path ".../sdk/default/hms/ets" \
  --package-manager-type ohpm
# V2 禁用词扫描必须 0 命中：
grep -rnE "@State|@Prop|@Link|@ObjectLink|@Observed[^V]|@Provide|@Consume|@Watch|@StorageLink" entry/src/main/ets/
```

真机部署：`devecocli run --device <serial>`（**保留配对数据**）；
首次/清数据用 `--uninstall`。真机排障：`devecocli log --device <serial> --crash` 抓堆栈。

## 硬性约定

- **状态管理一律 V2**（用户硬性要求）：@ComponentV2/@ObservedV2/@Trace/@Local/@Param/
  @Event/@Monitor/@Once/@Computed；**严禁 V1**（@State/@Prop/@Link/@Watch…）；
  列表用 Repeat 不用 ForEach。
- **UI 风格参照 DSH**：token 集中在 resources/base|dark/element/color.json（同名双色板
  跟随系统）+ theme.ets（间距/圆角/字号）。品牌填充 `brand_fill`（亮 #4D6BFE/暗 #6480FF）
  配白字；对比色只做描边/文字（DSH 语义坑：brand-primary 是对比色，做填充会白底白字）。
  代码零硬编码色值。
- **KAT 是开机自检**（crypto.assertKat，含 HMAC 向量），失败不建链；protocol.ets 的
  KAT 字面量与契约 §7 逐字一致，**绝不许改**。
- 不改 model/ 的协议/加密逻辑（protocol/crypto/link 的 wire 行为以契约为准）。

## 真机坑位（模拟器/linter 全都测不出，2026-10 实测）

1. `createMac('SHA256')`——**只认摘要名**；传 `'HMAC|SHA256'` 真机 HCF 报 401
   （该串只用于 createSymKeyGenerator）。
2. `cipher.updateSync()` 小数据**返回 null**（输出缓冲到 doFinal）；GCM 正确语义是
   update+doFinal 输出**拼接**才是 ct||tag（tag 恒为末 16 字节）。两侧判空再拼接。
3. `ws.on('open'/'close')` 成功时 **err 参数是 undefined**——直接读 err.code 崩
   （`Cannot read property code of undefined`）。
4. linter-cli 的 `--sdk-path` 可重复传；单文件模式 compatibleSdk 推断为 10，
   `canIUse()` 会被误报——用等价 try/catch 守卫。
5. `--app-name`（devecocli create）禁连字符；build 必须在工程根执行。

## 三方库（用户指定，R4 已集成——ohpm install + 构建/真机均验证通过）

- `@duke/logan-ext@2.0.1`：文件日志。`model/logger.ets` 封装——`initLogger()`（EntryAbility.onCreate
  幂等初始化，失败降级纯 hilog）+ `logDshrc(tag, level, msg, extra?)` **双写**（hilog + Logan
  加密落盘 `files/logan/`）+ `exportLogs()`（About 页展示）。新日志一律走 logDshrc，
  不再裸写 hilog。secret / 配对 URI 不入日志（脱敏不许回退）。
- `eventpost@2.2.1`：事件总线。事件常量/载荷集中定义在 `model/events.ets`；link.ets 保留直接
  回调（onState/onEvent/onPeers/onLog）同时并行广播；sessionstore 广播审批/提问/推送导航事件。
  页面订阅必须用 `onFromComponent`（组件销毁自动反注册，禁裸 `on()` 不 `off()`）；
  帧级事件 `postNormal`，需补收的用 `postStick`。
- `hrouter@2.0.0`（+ hvigor 插件 `hrouter-compiler@2.0.0`，npm）：编译期路由。页面用**注释形式**
  `// @Route({ name: '...' })` 标记（禁真装饰器——ArkTS 不允许）；页面是普通组件
  （NavDestination 外壳由生成的 wrapper 提供，勿手写 NavDestination）；跳转一律走
  `model/routes.ets`，禁页面直接 pushPath；详情页取参用 `HRouter.getParams`（onAppear 兜底重读）；
  生命周期用 `HRouter.registerLifecycle`。`hvigorfile.ts` 里的 `hrouterCompat` 垫片
  （hvigor 26 无 getRootProject）与手补的空 `service_map.json` 都是**必需**的，勿删。
- `@luvi/lv-markdown-in@3.4.7`（用户指定）：**agent 消息的 markdown 渲染**。用法——
  详情页 `SessionDetailPage.setupMarkdownTheme()` 建一个 `MarkdownController`（DSH 配色，
  全部 `$r('app.color.*')` 深浅色自动适配），下传给 `MessageBubble` 的
  `@Require @Param mdController`，助手气泡内 `Markdown({ text: this.item.text, controller })`。
  **禁自写 markdown 解析**（曾经的 InlineChunk/chunksOf 手写实现已删除）。
  签名坑：`setTitleSize` 收 **6 元组**（h1..h6）不收单值；`setTableNormalTextColor` /
  `setTableInterleaveTextColor` **返回 void**（不能链式，单独调）。

## 会话列表与子代理显示规则（契约 §5.3/§5.6/§5.9）

- **列表数据源**：只显示根会话（无 parentSessionId 且 origin!=='subagent'）非 blank，
  updatedAt 降序。v1.0.7 起 wire SessionSummary.archived 由插件按 Workspace 注册表拼装。
- **Host 真实归档**：普通列表左滑「归档」调 session.archive，归档视图左滑「恢复」调
  session.unarchive；session.list 首屏即过滤已有归档，session.archives 全集事件实时覆盖。
  **禁止再写 Preferences archivedSessions / 本机假归档**；Host 拒绝时保留原行并提示错误。
- **subagent 不进列表**：入口在父会话详情页顶部的「子代理」目录区
  （`store.activeSubagents`，SubagentChip 横向滚动；running 圆点 + label + 一次性角标），
  点击进子代理详情（session.history 已支持 subagent 地址，流式事件按 child id 寻址天然工作）。
- **one-shot 子代理只读**：详情页输入条整条隐藏，替换为「一次性子代理 · 仅查看」说明行；
  continuable 正常输入（发送自动走 `session.subagentPrompt`，取消走 `session.subagentCancel`——
  详情页 send()/cancelTurn() 按 rowOf(sid).parentSessionId 分流，勿绕过）。
- **所有 subagent 的模型/强度/权限只读**：三项信息放在输入分支之外，one-shot 也必须可见；
  continuable 只保留消息输入，不得打开模型或权限选择面板。`custom` 权限只显示，不是可选预设。

## v1.0.6：主页 / 多远程 / 时间线 / 模式权限（2026-10-23）

### 主页 = 会话列表（Index 是 Navigation 根页）
- `Index.ets` 不再是配对页，**就是会话列表主页**：顶栏右上角 = **连接信息**按钮
  （链路状态点 + 当前远程名）→ `openConnections()`；底部「新建会话」→ `openNewSession()`。
- 配对表单整体搬进 `ConnectionsPage.ets`（管理**多个**远程），`SessionListPage.ets` 已删除。

### 多远程连接（model/connections.ets）
- `RemoteProfile`（id/name/relayUrl/channel/secret/relayToken/lastUsedAt）持久化在
  Preferences `dshrc_prefs` 的 `remotes`（JSON 数组）+ `activeRemoteId`。
- 旧单条配对键（relayUrl/channel/secret/relayToken）首次启动时**迁移**成一个「默认远程」。
- 切换远程 = `dshrcLink.stop()` + `dshrcLink.start(toLinkConfig(...))`；链路断开时
  `sessionStore` 清空 timeline/hostName（避免展示上一台主机的时间线）。

### 统一时间线（契约 §5.7；reasoning 为 v1.0.7）
- `sessionstore.timeline: TimelineItem[]` 是详情页**唯一**数据源，取代旧的 `messages`：
  `kind='message'`（对话）/ `'step'`（工具调用）/ `'system'`（系统消息）/ `'reasoning'`（思考）。
- durable 项按 `seq` 升序在前，直播项（`seq=-1`）按到达顺序在末尾；
  历史页 `steps` 与直播 `tool.call`/`tool.result` 按 `callId` 配对去重。
- **v1.1.7 收发闭环**：`link.ets` 对全部业务帧串行完成解密+分发、加密+发送；
  停止/断线/重连使旧代次回调失效。历史合并支持 durable 聚合文本覆盖同 turn 的多个 live 片段，
  空闲最新页清理已完成的助手/思考直播副本；不得靠忽略 `turn.end` 后事件来掩盖乱序。
- 工作步骤卡与组头的 chevron 都用 **18×16 固定尺寸 SymbolGlyph**，禁止文字箭头影响行高。
  reasoning 用独立 ReasoningCard（默认收起的弱化「思考过程」），不进 assistant 气泡/StepGroup。

### 新建会话的模式 / 权限 / 模型 / 思考强度（契约 §5.8 v1.0.7+v1.0.8）
- `session.capabilities` → presets / permissions / models（含 efforts 强度目录）及对应默认项；目录为空隐藏选择区。
- `sessionCreate(title, agentPreset?, permission?, cwd?, model?)` 返回 DshrcCreateResult；
  modelError 只提示并继续首条 prompt，**不得重复 create**。unsupported 回退仅去掉 preset/permission，
  保留 cwd/model。
- 新建页**不填标题**：首屏输入首条任务，工作目录/模型+强度（ModelFieldCard 一卡两行）/模式/权限都用
  Select；强度档位 = 所选模型 `efforts`（首项「默认」= 不提交 reasoningEffort），换模型重置为该模型
  默认档；目录候选 = 「默认目录」（Host `~/.dsh/remote`，空 cwd 由插件解析并建目录）
  + 现有会话 cwd 去重。create 成功但 prompt 失败也要进详情提示重试。

### 会话中切换模型 / 思考强度 / 权限（契约 §5.8 v1.0.8 + v1.1.7）
- 入口在**详情页输入区上方的模型与权限胶囊**。根会话点开 bindSheet 选模型+强度或权限，
  分别调 `store.applyModelSelection` / `store.applyPermissionSelection`，Host 拒绝 toast 原文。
- 当前模型：`store.sessionModel`（`session.model` 拉取 + `session.modelChanged` 事件实时覆盖；
  null = 插件无记录 → 回退显示目录默认）。下一次 prompt 组装即用新模型，运行中 turn 不受影响。
- 当前权限：`store.sessionPermission`（`session.permission` 拉取 + `session.permissionChanged`
  事件实时覆盖；断线恢复也补拉）。`custom` 是 Host 派生当前态，只显示、不能作为选择目标。
- **subagent 三项都只读**，one-shot 也不隐藏这三项；continuable 只保留消息输入。

### 品牌（2026-10-24，v3 鲸鱼版）
- 应用名 **DSH Pocket**（AppScope app_name、EntryAbility_label、APP_NAME）；bundleName 不变。
- 图标 = DSH 插件家族风格：44×44 rx11 圆角方块 + `#4D6BFE→#00B8A9` 对角渐变 + 底部半透明波浪
  （家族签名）+ **官方 DSH 鲸鱼剪影**（源 `dsh-desktop/build/whale.svg`，整体染白，居中悬于波浪上方）。
- 源文件 `tools/icon/*.svg`；管线 = `node tools/icon/compose-whale.mjs`（从 whale 源合成
  foreground/full/plugin 图标 + 留档 whale-orig.svg）→ `node tools/icon/render-icons.mjs`（resvg 渲
  染 layered background/foreground 1024 + startIcon 288）。改图标只改脚本再重跑，勿手改 PNG；
  plugin/icon.svg 由 compose 脚本生成，勿手改。

### 会话消息里的图片（契约 §5.10 v1.0.9）
- 手机端**没有**浏览器的图片 URL 通路（`ctx.uiConversation.imageUrl` 是 Web 专属），
  图片一律走 wire：插件压缩好的**缩略图 data URI 内联**在 `ChatMessage.images[]` /
  `assistant.image` 事件里，**大图按需 `image.fetch`** 拉（`maxEdge` 缺省 1600、上限 4096）。
- 类型：`protocol.ets` 的 `DshrcImageRef{imageId, mediaType, width, height, bytes, thumb}`、
  `DshrcChatMessage.images?`；常量 `MSG_IMAGE_FETCH` / `TOPIC_ASSISTANT_IMAGE`。
- 渲染（`TimelineView.ets`）：缩略图按 width/height 等比（最大宽撑满气泡、最大高 ≤320vp）；
  `thumb` 为空（插件降质后仍超限）→ **灰色占位框**；点击进 `ImageViewerPage`
  （全屏大图 + 双指缩放/拖动/关闭）。**纯图片消息（正文为空）不画空气泡**。
- 直播 `assistant.image`：挂到**当前正在流式的 assistant 消息**；没有流式消息就单独成一条
  图片消息（`text` 为空串）。同一 imageId 重复到达幂等。
- `store.fetchImage(imageId, maxEdge?)` 带内存缓存（key = imageId@maxEdge）；
  失败**只提示**（契约：图片可选，不阻塞会话其余功能）。

### 交付物图片独立成条 + 排队显示（契约 §5.10.2 / §5.2 v1.1.1）
- **交付物（present 投递的文件）必须独立成条**：`ImageRef.source === 'deliverable'`
  → **不挂**到正在流式的 assistant 消息，直接新建独立图片消息。
  根因：流式消息在 turn 结束刷新历史时会被**宿主持久副本替换**（副本里没有交付物图）
  → 图「一闪而过然后消失」（用户实测）。插件侧同时把交付物图塞进 `session.history`
  的独立历史消息，于是刷新/重开/重连都还在。
- 历史去重：`mergeHistory` 里 `imagesCoveredByPage()`——直播的独立图片消息若在 durable
  历史里已有同 imageId，摘掉直播副本（只对**正文为空**的图片消息生效，不误删带正文的流式消息）。
- **排队**：`session.queue` 事件（插件从宿主 `agent/inbox/spliced` / `user/message` 追踪）
  → `store.queueItems(sid)`；`store.queueVersion`（`@Trace`）驱动页面刷新。
  列表**只展示宿主推来的内容，不做猜测**；空列表整块不渲染。
  事件只在**变化时**推 → 打开会话时还要 `store.loadQueue(sid)` **拉一次快照**
  （断线重连后光靠事件补不上：列表空着但桌面端明明排着一条）。
- **发送模式**：投递行为（排队/插话）**由 DSH 的设置决定**，手机端**只读不选**
  （用户明确要求：「插话还是排队不应该手机上设置，应该跟随 DSH 的设置」）。
  - 手机端**不发** `mode`；插件读宿主「繁忙时的发送行为」（`ui-conversation.busyEnter`，
    与桌面端 composer 同一处），agent 忙时按设置投递、空闲时总是 queue。
  - `session.capabilities` 回 `busyEnter`（只读）→ `store.busyEnter` → 详情页显示
    「繁忙时：排队发送（跟随 DSH 设置）」这类**只读**提示（原可切换的两段式胶囊已删除）。
  - 宿主拒绝插话时**插件自动退回 queue**（桌面端此时置灰 steer，手机不能把消息弄丢）。
- **排队列表只显示排队项**（v1.1.2 用户反馈）：`pendingQueue()` 过滤 `target==='next-step'`
  （已插入当前 turn 的不显示——它们已被当前任务持有，等消费即可），徽标统一「排队中」。
- **断线恢复 = 权威拉取，不依赖中继缓存**（v1.1.2）：中继离线缓存（256 条/24h，重连补发
  + sid:seq 去重）只覆盖「手机掉线但中继活着」的短窗——中继跑在插件下，DSH 重启/插件重载
  会把它一起带走、缓存清零。宿主会话日志才是唯一事实源：`onLinkState('online')` 时对
  **活动会话**重拉 `loadHistory`（错过的消息/步骤/图片/交付物全补齐）+ `loadQueue` +
  根会话 `loadSubagents`。审批/提问缺失由 fail-open 兜底（桌面答案器/超时），**手机永远
  不是单点**。
- **时间线 Repeat 是全量加载模式：key 相同 → 复用节点、不重跑 each**（官方语义）。
  所以 `mergeHistory` **绝不能给同 key 换新实例**（直播步骤 `'s'+callId` 与历史步骤同 key；
  重复拉页时消息同 id）——屏幕卡片绑旧实例，换实例后 @Trace 更新永远到不了 UI
  （症状：下拉刷新后步骤永远停在 running，列表不再更新）。修法：`oldById` 复用旧实例 +
  `transferTimelineFields()` 原地搬字段（身份稳定 + @Trace 原地更新），另加 `reusedIds`
  防同实例进两个数组。见全局记忆 arkui-repeat-refresh-not-updating。
- **思考块用独立的 markdown 控制器**（`mdCtrlReasoning`）：思考块刻意弱化
  （`FS_SMALL` + `label_secondary`），复用气泡的正文主题会让「思考」和「回答」分不开
  （用户反馈「思考中的文字颜色和之前版本不一致」）。`setupMarkdownTheme()` 拆成
  `applyMarkdownTheme(ctrl, dim)`，两套主题同源。
- **v1.1.3 抗重放：会话纪元（契约 §3.4.1）**——手机端是 **client 角色**：
  - 传输层 hello 带 `e`(纪元)/`ts`/`pv=2`/`sid`，`sig` 换成 v2 证明串
    `hello2|role|channel|e|ts|pv|sid`（旧的 `hello|role|channel` 保留给旧插件互操作）。
  - **对端证明从 `welcome.peer` / `peer-joined.peer` 拿**（中继原样透传，插件的证明）→
    验签 → 判定模式（双方 pv≥2 = 加固）→ **钉扎插件的 sid** → 收帧时 sid 不符即丢。
  - **纪元持久化**：自己的纪元跨重启单调递增（存在远程配置里）；「已接受的对端最高纪元」
    也持久化——对端纪元回退（≤ 已接受值）= **拒绝连接**（同一份证明重复出现则幂等接受）。
  - **AAD 两模式**：兼容 `dshrc|role|seq`；加固 `dshrc|role|seq|sid`（sid = 发送方自己）。
  - **业务 hello 必须在 welcome 之后发**（否则还不知道对端 pv → AAD 选错）。
  - 自己的 sid 本来就有（`newSid()`），只是过去没进 AAD。

## v1.1.4：会话内模型对齐 PC + 时间线改 List（2026-10-28，契约 v1.1.4）

用户实测反馈驱动的四处改动：

### ① 会话内模型/思考强度：数据源与 PC 同源

- 插件侧 `session.model` 改读宿主 `modelSelection` 持久投影（见 plugin/AGENTS.md v1.1.4 ①）。
  App 侧**不用改取数口径**（仍 `session.model` + `session.modelChanged` 事件），
  但**断线恢复必须补拉**：App 从后台切回时若 WS 正在重连，
  `aboutToAppear` 那次 `session.model` 会落在断链窗口里静默失败
  （`loadSessionModel` 开头 `getState()!=='online'` 直接 return，**不报错、不重试**）
  → 链路恢复后模型永远停在 null → **所有会话显示目录默认模型**。
  故 `onLinkState('online')` 的断线恢复分支**补一次 `loadSessionModel(activeId)`**
  （与 history/queue/subagents 一起补）。
- `loadSessionModel` 的静默 early-return 现在**打日志**（`session.model skipped: link <state>`），
  避免再出现「静默失败、无法定位」。
- 目录里没有该模型时**不回退默认**：`modelCapsuleText()` 显示 `provider/model` 截断串。

### ② 时间线：`Scroll` → `List`（懒加载 + 可定位 + 直显底部）

- 用户反馈「会话列表是 scroll？不是 list?这个有性能问题吧，而且也不能定位」→
  详情页时间线由 `Scroll` 改 `List` + `Repeat`（**V2 状态管理，列表必须 Repeat 不用 ForEach**）。
- **直显底部**（用户反馈「进入会话会有滑动到底的动画」）：`List` 用
  `initialIndex`（落在最后一条）+ `.stackFromEnd(true)`（内容不满一屏时底部对齐）
  → 首帧即底部，**无滚动动画**（`Scroll` 的 `scrollEdge(Edge.Bottom)` 会播动画，故弃用）。
- **懒加载 + 节点复用**：`Repeat` 用 `.templateId()` + 三个 `.template(...)`
  （message / reasoning / group，各 `cachedCount:4`）+ `.virtualScroll()`，
  `List` 侧 `.cachedCount(4)` + `.maintainVisibleContentPosition(true)`。
  - ⚠️ **`Repeat` 的 `.template()` 不能包 `@ReusableV2` 组件**
    （构建报错「The template attribute of the Repeat component cannot contain any
    custom component decorated with '@ReusableV2'」）→ `TimelineView.ets` 的
    `MessageBubble`/`ReasoningCard`/`StepGroup` **一律不加 `@ReusableV2`**，
    复用由 Repeat 的模板池负责。
  - ⚠️ **`Repeat` 必须有 item builder**：只写 `.template()` 不写 `.each()` 会崩
    （真机实测 `__Repeat item builder function unspecified. Usage error`）。
    按官方 FAQ（`faqs-arkui-606`）用 `.each()` 作兜底 builder，顺序为
    `.each()` → `.key()` → `.virtualScroll()` → `.templateId()` → `.template()`。
  - **复用下的状态**：折叠/展开状态放**数据侧**（`TimelineItem.expanded`，`@Trace`），
    不放组件的 `@Local`——节点被回收复用后 `@Local` 会丢。
- **悬浮回底按钮**（用户要求「需要动画」）：`Stack{alignContent: BottomEnd}` 包
  `Refresh`+`List`，右下角 `Button`（`sys.symbol.chevron_down`），
  点击 `scroller.scrollTo({yOffset: maxOffset, animation:{duration:280, curve: EaseOut}})`；
  显隐用 `transition(OPACITY.combine(scale(0.7)))`。
  - ⚠️ **「是否在底部」不能用 `contentSize()/currentOffset()` 算**：List 用
    `initialIndex` + 懒加载时，未布局部分是**估算值**（官方文档明说会误差）→
    算出来的「距底部距离」误判成仍在底部 → **按钮永不出现**。
    改用 `List.onScrollIndex` 维护「最后一条可见项索引」判定。
- `SystemNote`（系统消息）组件与渲染分支**删除**（插件已不再桥接 system.message）。

### ③ 代码块复制（用户反馈「报没有设置」）

- markdown 库的代码块/表格/文本选中复制回调（`setCodeCopyListener` /
  `setTableCopyClickListener` / `setTextSelectionCopyListener`）原先**没有接线**
  → 点复制报「没有设置」。现统一走 `copyToClipboard(text)`：
  `pasteboard.getSystemPasteboard()` → `createData(MIMETYPE_TEXT_PLAIN, text)` → `setData`。
  - ⚠️ 类型是 **`pasteboard.SystemPasteboard`**（没有 `pasteboard.Pasteboard` 导出）。

### ④ 会话详情页取参与生命周期

- `HRouter.registerLifecycle` 的 `onShown` **会再次触发** → 回到会话时要补拉
  历史与模型；`onAppear` 兜底重读参数（真机时序差异）。


## v1.2.0：输入框附件（2026-11-06，契约 §5.11）

与 DSH 桌面端 composer 同能力：图片（png/jpeg/webp/gif）与任意文件。wire 走
`attachment.upload.begin/chunk/commit/abort` + `session.prompt.uploads[]`（契约 §5.11），
**不是**把 base64 塞进 prompt（中继单帧 1MiB）。只对**根会话**开放；subagent / one-shot /
宿主没有 `capabilities.attachments` 时**不显示附件入口**。

### 文件分工

| 文件 | 职责 |
|---|---|
| `model/attachment-plan.ts` | **纯 TS**（node 回归共用）：`planChunks` / `clampChunkBytes`（≤256KiB）/ `attachmentFileName` / `formatAttachmentSize` / `normalizeAttachmentCaps` / `checkAttachmentDraft`（数量/单项/合计上限） |
| `model/attachments.ets` | `DraftAttachment`（@ObservedV2/@Trace，字节放模块级 Map 不进状态树）；`PhotoViewPicker`/`DocumentViewPicker`；OOM 防线（先 stat 后读，单项 maxItemBytes + 256MiB 硬顶，固定 1MiB 临时块）；图片直传判定（宿主类型 + ≤8MiB + ≤6400 万像素 + 宽高 ≤65535）否则转码（透明→webp、否则 jpeg、长边 2048、q85，ORIENTATION 6/3/8→rotate）；缩略图 240 JPEG q70 data URI；`uploadDraftAttachment` 串行 begin→chunk→commit |
| `model/protocol.ets` | `CONTRACT_VERSION='v1.2.0'`；4 个 `MSG_UPLOAD_*`；`DshrcAttachmentCaps/DshrcUploadBegin/DshrcUploadedAttachment/DshrcFileRef`；capabilities.attachments?；ChatMessage.files?；`payload.data` 是「事件对象 / 分块 base64 字符串」联合类型 |
| `model/link.ets` | 4 个上传请求（20s/30s/150s/15s）+ `sessionPromptResult(sid,text,uploads?)`（旧调用兼容） |
| `model/sessionstore.ets` | `@Trace attachmentCaps`（断线/切远程清空）、`attachmentLimits()/attachmentsSupported()`、`TimelineItem.files`、`mergeHistory` 映射 files、`pushLocalUser` 附件参数、附件-only 乐观消息去重 |
| `model/timeline-reconcile.ts` | `collectCoveredLiveAttachmentIds`：role=user + 正文空 + imageCount/fileCount 完全一致，一条 durable 只消费一条 live（assistant 交付物仍按 imageId 走 `imagesCoveredByPage`） |
| `pages/SessionDetailPage.ets` | 「+」bindMenu（图片/文件）、附件 chips（图片 56vp 缩略图 / 文件卡 + xmark）、上传进度、send 串行上传后再带 uploads 发 prompt；失败保留草稿与已 commit 的 uploadId（重试不重复上传）；只有 prompt accepted 才清空 |
| `pages/TimelineView.ets` | `MessageFiles` 文件卡（doc 符号+名称+大小）、图片在前文件在后、纯附件不画空气泡、`local:` 乐观图片不响应点大图（`image.fetch` 必失败） |

### 行为口径 / 坑

- **乐观上屏在 prompt accepted 之后**（不是上传前）：附件场景 prompt 失败要保留草稿重试，
  先上屏会留下重复气泡；附件-only（text 空）也合法，`MessageBubble` 不画空气泡。
- **uploadId 复用**：commit 成功即写回 `DraftAttachment.uploadId`；prompt 失败后重试
  直接复用（插件 receipt 未消费可重试）。宿主 `accepted:false` 同理。
- **分块必须先上传成功再发 prompt**：`session.prompt.uploads` 只能带已完成 commit 的 id；
  同一 uploadId 只能被一条 prompt 成功消费（插件回 `attachment-upload-consumed`）。
- **上传期间禁用发送与附件菜单**；删除 chip 只释放本地字节（宿主已 commit 的附件不可撤回）。
- **`user/message` 历史里的图片**（PC 端发的）与手机发的都走 `images[]`；文件走 `files[]`；
  旧插件不返 `files` 时按空数组。
- **真机待验证**：picker URI 直接 `fs.openSync`、`ImageSource` EXIF 方向是否已被解码器应用
  （代码注释里标了「双重旋转」开关）、HEIC→JPEG / 透明 PNG→WebP 转码。
  无真机时只能 build+linter 级验证。
- 附件字节/文件名**不进日志**（`logDshrc` 只打 kind/chunks/uploadId 前缀）。
- 回归：`node attachment-contract-test.mjs`（纯函数 + 接线 grep）；
  `node live-order-node-test.mjs` / `node session-detail-contract-test.mjs` 不得回归。

## v1.2.1：沉浸式 + 详情页顶栏/输入区改版（2026-11-06，真机 + 模拟器实测）

用户反馈「底部/顶部不好看」后的 UI 改版，**协议不变**（v1.2.0 契约照旧）。

### 沉浸式（组件级，不用窗口级全屏）

- **不要用 `window.setWindowLayoutFullScreen(true)`**：真机/模拟器实测，它和软键盘避让
  冲突——键盘收起后页面停在「键盘高度」，下半屏露黑（`setKeyboardAvoidMode` 两种模式都复现）。
  改成**组件级**：每个页面根容器加
  `.expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])`，
  只扩绘制区域、不重排子节点 → 背景铺到状态栏/导航条，内容仍由系统安全区避让。
  配合 `EntryAbility.applyImmersiveBars()` 把系统栏底色设为透明（`SYSTEM_BAR_TRANSPARENT`，
  平台 API 只吃字符串色值，故在 theme.ets 里落成具名常量）。
- 页面根容器必须是「贴住安全区上下边界」的容器（各页最外层 Column），且不能设固定宽高。
- **软键盘避让模式统一 `KeyboardAvoidMode.RESIZE`**（`Index.aboutToAppear` 里设置）：
  标题栏保持可见、消息区压缩、输入卡贴在键盘上方。OFFSET 会把整页顶出屏幕（顶栏消失）。
- `setKeyboardAvoidMode` 只需在首个页面设置一次（UIContext 级全局）。

### 详情页顶栏（`SessionDetailPage.topBar`）

- 返回键用 `sys.symbol.chevron_left`（文字 `‹` 在不同字体下基线会飘）；
  标题 + 状态行（主机在线/离线）+ 右侧状态胶囊（运行中/空闲），底部 1px `border_l1` 分隔线。
- 顶栏背景 `bg_base`，由页面根容器 `expandSafeArea` 铺到状态栏区域（沉浸式）。

### 详情页输入区（composer）

- 结构：模型胶囊 + 权限胶囊（一行）→ 可选「繁忙时插话/排队发送」右对齐小字（仅运行中）
  → 附件 chips → 输入卡（`RADIUS_COMPOSER` 白色圆角面板：`+` 附件、`TextArea`、
  运行中圆形停止按钮、圆形纸飞机发送按钮）。
- **两个 ArkUI 布局坑（真机实测）**：
  1. `Row().width('100%')` 再配 `margin` **不会内缩**（宽度先按父级 100% 算，margin 被吃掉）
     → 卡片两侧贴边。内缩必须加在**外层容器**的 `padding` 上（composer 外面包了一层
     `Column().padding({left: SP_3, right: SP_3})`）。
  2. `Scroll` 会把**比视口窄**的子节点默认**居中**（子代理行整行飘到中间）
     → 给 Scroll 的子 `Row` 加 `.constraintSize({ minWidth: '100%' })`，内容更宽时照常滚动。
- 「繁忙时插话发送」这类提示**不要塞进胶囊行**（模型/权限胶囊已占满，文字会被挤出屏幕）；
  放在输入卡上方的独立右对齐行。
- 发送按钮禁用态自己配色（`bg_layer_2` + `label_tertiary`），圆形图标按钮没有文字提示。
- 输入框 placeholder 用「输入提示词…」（手机键盘没有 Enter 发送语义，别再写 Enter）。

### 构建配置

- **SDK 版本 = API 20（用户 2026-11-10 明确要求）**：本 App 没有使用 API 20 以上的能力，
  装到 API 20 设备也必须能跑。`app/build-profile.json5` 的 `targetSdkVersion` 与
  `compatibleSdkVersion` **两者都**是 `"6.0.0(20)"`（语法：API 10~25 用 `"6.0.0(20)"`
  这种带系统版本号的字符串，API≥26 才是 `"26.0.0"`）。**不要再改回 26**，除非用户明确要求；
  新增能力前先确认它 ≤ API 20。自检：构建产物
  `entry/build/default/intermediates/package/default/module.json` 里的
  `minAPIVersion` / `targetAPIVersion` 都是 `60000020`（26.0.0 才是 `260000026`）。
  （历史：v1.2.1 时曾为模拟器临时降到 20，现在 20 就是发版口径。）

## v1.2.2：「工作步骤」改成 DSH 式过程分组（2026-11-06，真机实测）

用户对照桌面端 DSH 提的三点：思考要进工作步骤、标题要动态、聚合用 ListItemGroup。

### 数据模型（`model/process-activity.ts` 纯 TS + `pages/TimelineView.ets`）

- **过程分组 = 思考块 + 工具调用**（桌面端同一个 process group）：`groupTimeline()` 把连续
  的 `reasoning` / `step` 归一组，遇到消息就断开（DSH：分组在两次独立回复之间）。
- `model/process-activity.ts`（纯 TS，node 直接 import .ts）**逐字对齐**桌面端
  `@deepseek-ai/dsh-client-ui-chat`：
  - `activityOfTool()` = 桌面端 `activity()`（read/read_image/grep|glob|*_inspect/write/
    edit|apply_patch/bash|pwsh|exec_command|write_stdin|terminal_*/run_code/web_search/
    web_fetch/subagent*/todo_write|goal/ask_user_question → 14 类，兜底 tools）；
  - 文案 = `message.stepProcess.*` 的简体中文词条（正在…/已…）；
  - `composeProcessTitle()` = 桌面端 `processTitle()`：取前三类，2 类用「并」且两边都以
    「已」开头时**只保留一个「已」**；3 类起用「，」连接（**不**剥「已」）；>3 类加「等」；
  - `reasoningPreview()` = 桌面端 `latestCompletedParagraphFirstLine()`（流式时取**最近一个
    首行已写完的段落**，去 `**`）+ `processLiveDetail()`（参数里挑 command/path/description…）。
- 标题：**运行中**=「正在运行命令 · {命令摘要}」/「正在分析请求 · {思考首行}」，组件内自己读
  store 现算；**结束后**=合成标题（「已读取文件并搜索代码」）。组头左侧是**活动图标**
  （`sys.symbol.*`，运行中换成 `LoadingProgress` 转圈）。

### 聚合结构（ListItemGroup + ListItem）

```
List {
  Repeat(entries)
    → template('message') = ListItem { TimelineMessage(cell) }
    → template('process') = ProcessGroup(cell) {
        ListItemGroup({ header: groupHeader(cell) }) {
          Repeat(cell.item.members)
            → template('reasoning') = ListItem { ProcessReasoningCard(memberCell) }
            → template('step')      = ListItem { ProcessStepCard(memberCell) }
        }
      }
}
```

- **组头直接放 `ListItemGroup({ header: ... })`**，成员各自独立 `ListItem`；不要在
  `.each()` 里写 `if`，类型分派只走 `.templateId()` / `.template()`。
- **Repeat 与自定义组件或 @Builder 混用时必须传完整 `RepeatItem`**，不能只传
  `cell.item` / `cell.index`。外层 process 传 `RepeatItem<TimelineEntry>`，组头 Builder 也显式
  接收同一对象；内层成员包装传 `RepeatItem<TimelineItem>`。同样规则覆盖 TimelineMessage、
  MessageImageItem、SessionCard、SubagentChip、ApprovalRepeatCard、QuestionRepeatCard、
  AskQuestionBlock、remoteRow 与 attachmentChip。原生 Text/Checkbox 等直接读 cell.item 不受此限。
- `TimelineEntry` 是 **@ObservedV2 类**（@Trace key/isProcess/head/members/groupExpanded），
  `groupTimeline()` 按稳定 key 复用实例并原地更新 members；**key 不含成员数**，新增成员不换 key。
- 插话是追加一个 `isProcess=false` 的消息项，再把后续过程放进新组；**旧过程组的类型仍保持
  `isProcess=true`**，否则 Message 模板会把 reasoning/step 的 head 误当消息。与 DSH 对齐的
  状态迁移是旧组 **`closed=true`**（`ProcessGroup.closed` / `flush(true)`）：message 到达即关闭，
  组头立刻从运行态切到合成完成态，即使末项还遗留 running；类型与关闭态不能混用一个字段。
- 分组**默认折叠**；折叠态存 `TimelineEntry.groupExpanded`，与条目自己的 `expanded` 分开。
  折叠用 `.visibility(...)`，子项保持挂载。真机验收须覆盖第一次插话、组头 running→finished、
  展开成员及滚动复用，不能只看 build 成功。

### 回归

- `node process-activity-contract-test.mjs`（分类/文案/标题合成/思考摘要/运行细节）
- 既有 `attachment-contract-test` / `session-detail-contract-test` / `live-order-node-test` 不得回归。

## 2026-11-08：新建会话首发附件（协议不变）

- `NewSessionPage` 与详情页一样提供「图片 / 文件」选择、上限校验、附件 chips 与逐项上传进度；
  正文可空，**附件-only 也能创建并发送**。
- 线协议仍是 v1.2.0，**不给 `session.create` 增加附件字段**：先 `session.create` 拿到新 sessionId，
  再按 §5.11 串行 `attachment.upload.*`，最后 `session.prompt.uploads[]`。
- 只有 prompt accepted 才清空并释放本地附件。create 成功但上传/prompt 失败时，
  `SessionStore.stashFirstPromptDraft` 把正文、附件与已 commit 的 uploadId 一次性移交详情页；
  `SessionDetailPage.restoreFirstPromptDraft` 恢复后重试，**不得重复 create 或重复上传**。
  新建页移交时只清空本页引用、不释放字节；详情页接手发送成功/删除/退出时的原有释放生命周期。
- 回归：`node attachment-contract-test.mjs` 新增新建页顺序、附件-only、失败移交与禁止重复 create 的接线断言。

## 2026-11-08：历史错误归属详情页（协议不变）

- `session.history` 失败**不得再写首页全局 `lastError`**：SessionStore 用
  `historyErrorSessionId/historyErrorMessage` 记录会话归属，详情页通过 `historyErrorFor(sessionId)`
  读取自己的完整错误原因，并提供「重新加载」；首页不再截断或抢走这类错误。
- 开始/成功加载会清除该会话旧错误，断开或切换远程时清空，避免跨主机串错。
- 回归：`node session-detail-contract-test.mjs` 包含历史错误归属、详情卡与重试接线断言。

## 2026-11-08：回合完成后的幽灵 process group（协议不变）

- 症状：最终助手消息后偶尔多出一个分组，重启 App 后消失。根因是历史/直播竞态把
  `seq=-1` 的迟到 reasoning 或 orphan step 留在尾部；`groupTimeline` 只是把这些真实残留归组，
  **不是 Repeat 凭空多画节点**，不要靠改 key/禁复用掩盖。
- `turn.end` 先把该会话视为空闲，再触发最新页 `loadHistory`；在途请求由 pendingHistory
  自动追加尾随刷新。`session.status` 的 `running:true→false` 另作 turn.end 丢失时的对账兜底。
- `collectCoveredLiveStepIds`：运行中/向前翻页仍按 callId 去重；**非 prepend 最新页 + Host 空闲**
  接管全部 live steps，包括没进入本页的 orphan，防止它们统一挪到最终消息后形成幽灵组。
- 回归：`node live-order-node-test.mjs` 覆盖 orphan step 的运行中保留、空闲清理及两条完成触发路径。

## 2026-11-10：回前台/重连后的尾巴幽灵工作步骤（协议不变）

- 症状（用户实测，2026-11-08 那次修复后仍复现）：回合完成后把 App 切到后台、再切回前台，
  **最终助手消息之后仍多出一个「工作步骤」分组**；重启 App 才消失。
- 根因（两个缺口叠加）：
  1. 后台冻结窗口里 `turn.end` 常丢，`row.running` 停在 true；而 WS 又常停在 `online`
     （`kickReconnect` 只对 `reconnecting` 生效）→ 回前台既没有重连、也没有权威对账。
  2. 即便重连，旧代码在 `onLinkState('online')` 里**并行**发 `session.list` 与
     `session.history`：历史先回包时用残留的 `running=true` 判 authoritativeIdle=false，
     mergeHistory 对非空闲页只按 callId 去重 → 已结束回合的残留 live 步骤/思考留在尾部；
     列表随后把 running 改回 false，但**没有任何再次对账** → 幽灵挂到重启。
- 修复（`model/sessionstore.ets` + `entryability/EntryAbility.ets`）：
  - 新增 `onAppForeground()`（`EntryAbility.onForeground` 调用）与唯一对账入口
    `reconcileActiveSession()`：**先 `session.list`（running 真值）→ 再历史/队列/模型/权限/子代理**；
    重连与回前台共用同一入口，禁止再各写一份口径。
  - `loadHistory(sid, prepend, listWaited)`：最新页请求遇 `pendingRefresh` 在途时**先等列表落地**
    再发历史，保证 authoritativeIdle 读的是新鲜真值（详情页首次进入/回落路径同样受益）。
  - 追加一次 1.2s 的「迟到补发」扫描（`scheduleSettleReconcile`）：宿主空闲、且尾部只剩
    **已定稿**的直播过程项时再拉一页权威历史；流式思考 / status=running 步骤 / 直播消息
    一律不动（可能是回前台后刚开始的新回合）。判定抽到纯 TS
    `timeline-reconcile.hasTrailingSettledLiveProcess`（node 回归共用）。
  - 硬约束：`session.list` 与 `session.history` **不得再并行**（历史最新页不得在列表在途时抢跑）。
- 回归：`node live-order-node-test.mjs` 新增尾部幽灵判定 8 例（已定稿思考/步骤要被接管；
  流式思考、running 步骤、直播消息不得被清）+ 回前台对账/等待列表的接线断言。

### 2026-11-10 复现补充：幽灵组变成「出现又消失」（v1.3.1）

- 真机日志（首次修复后）：`Ability onForeground` → 重连 online → 历史合并时打印
  `finalized stale streaming blocks after history load (turn.end likely lost)` →
  **1.2s 后**才 `settle reconcile ...`。即：后台丢 `turn.end` 留下的
  **streaming 思考块**先被 `groupTimeline()` 归成一个「工作步骤」组渲染出来；
  `dropFinalized` 只覆盖已定稿项，合并当下它还是 streaming → 覆盖不到 →
  要等下一次权威页才退出（用户看到「出现又消失」）。
- 另一个真机事实（与隐藏窗口无关但必须知道）：加固模式（AAD 绑 sid）下，中继在断线
  期间缓存的帧在重连后**大量解密失败**（日志 `decrypt failed seq=… err=17630001`，
  一次 100+ 帧）——旧连接/旧对端的 sid 与纪元已变，replay 无意义。故回前台**只能**
  靠 `session.list` + `session.history` 权威拉取，别指望中继缓存补 `turn.end`。
- v1.3.1 收尾（`model/sessionstore.ets`）：
  - `beginHideLiveTail()`：回前台（`onAppForeground` 第一帧）与重连对账入口进场时，
    若活动会话缓存里有直播思考块，**只在分组投影**隐藏它们（`hidingLiveTail` 只作用于
    `applyTimeline` 的 `groupTimeline` 入参，原始 `timeline` 数据不动）。
    权威页落地（`mergeHistory`）或 3s 兜底即恢复；任何 `assistant.delta` /
    `reasoningDelta` / `tool.call` 到达立刻结束隐藏（证明回合真在跑，不能压住生成内容）。
  - `mergeHistory` 在宿主空闲时**当场** `dropLiveReasoning()` 摘掉遗留直播思考块，
    不再依赖 1.2s 的补发扫描（扫描保留，只作迟到补发的兜底）。
  - 切会话 / 断链时隐藏窗口作废（`openSession` / `onLinkState('stopped'|'idle')`）。
- 回归：`node live-order-node-test.mjs` 增加 `hidingLiveTail`、投影过滤、空闲当场摘除、
  `reasoningDelta` 结束隐藏的接线断言。

## v1.3.0：待答交互快照 + Todo + Goal（2026-11-12，契约 §5.12 / §5.13 / §5.14）

契约冻结为 v1.3.0 后手机端补齐三块只读/人类面能力。**wire 文本一字未改**，
只新增契约已定义的请求/事件与字段。

### ① hello 能力声明（契约 §5.1）

- 业务 hello 的 payload 增 `features: ["session-state-v1"]`（`protocol.ets` 的
  `CLIENT_FEATURES`）。声明后插件对本客户端启用：`pending.interactions` 恢复通道、
  Todo 只读、Goal 人类面 CAS、timed 超时后的 `question.request{state:"continued"}` 补答。
- 未声明的旧客户端：插件按旧语义发 `question.resolved`，**不**重发 continued（§5.12.6）。

### ② 待答交互（契约 §5.12）：按 askId 幂等 + 快照合并

- `QuestionCard` 增 `state`(open/continued) / `callId` / `expiresAt` / `answerable`；
  `ApprovalCard` 增 `expiresAt` / `answerable`。
- **live 事件不再是「一次性内存事件」**：`question.request` / `approval.request` 走
  `upsertQuestion` / `upsertApproval`——同 `askId` **原地更新既有卡片**（不叠加、不换实例），
  Repeat 按 askId 复用节点时也能收到 @Trace 更新。
- **恢复通道**：`pending.interactions` 是只读快照，**读取失败按空数组处理，绝不阻塞瀑布**。
  拉取时机：`onAppForeground()` / `onLinkState('online')` 对账 / `openSession()` /
  相关 live 事件（question/approval request·resolved）后各拉一次；在途请求不排队。
- **合并而不是丢 live 项**（规则见 `model/interaction-plan.ts` 的 `planPendingMerge`）：
  1. 快照项按 askId 幂等 upsert；
  2. 范围内（scope=该会话）、**在请求发出之前就存在**却不在快照里的卡片 → 移除（已失效）；
  3. **请求发出之后**才到达的 live 卡片 → 保留（旧快照不得误删刚到的卡）。
     实现上：live 事件处理时先取 `pendingSeq` 快照基准再 upsert，新卡 bornSeq 更大 → 不会被删。
- `submitQuestion` 的 `applied:false` **不再断言「桌面端已处理」**（可能是已失效，也可能
  是另一端刚回答）→ 提示「正在重新核对」并**重拉待答快照**。
- `continued` 卡片**仍可作答**（`canSubmit()`）：倒计时归零显示「可补答」；
  `answerable=false`（宿主已不可答）则禁用按钮并显示「已失效」（§5.12.5）。

### ③ Todo（契约 §5.13）：只读整表

- `session.todos` 拉取 + `session.todosChanged` 事件 → **整表替换**（`todo/write` 覆盖，
  `turn/start` 清 `null`），客户端不自行合并。
- **null 与 unsupported 严格区分**：`supported=false` → **隐藏**清单区；
  `todos=null` → 显示「暂无任务」。清单内容存 store 内部 Map，用 `@Trace todosVersion`
  暴露变化（Map 不可观察，与 queueVersion 同一套路）。

### ④ Goal（契约 §5.14）：人类面 CAS

- `session.goal` 拉取 + `session.goalChanged` / `session.goalActivationChanged` 事件。
- 动作：create / edit / pause / resume / complete / clear。
  **除 create 外每个动作必须带当前 `{id,revision}`**（Host 做 CAS）；
  Host 回 `GOAL_STALE_REVISION` → **重拉 `session.goal`** 并提示「已被另一端更新」，**不覆盖**。
- **手机不提供 block**（类型里就没有该动作）；完成/清除在手机端**二次确认**。
- `activation` 是进程内状态，读不到就**不显示**「自动续跑中」。
- **子代理只读**：目标操作只给根会话（`canOperate = !isSubagentView()`）。

### ⑤ UI（`pages/GoalTodoPanels.ets`，V2 组件）

- 输入区上方渲染顺序：**Goal 单行条 → Todo 折叠卡 → 排队消息 → 附件 → 输入框**；
  无数据各自隐藏（宿主不支持 = 整块不渲染）。
- 组件参数**只用基本类型**（V2 的 @Param 对对象/数组是深拷贝，传可变对象会「引用没变 →
  子组件不刷新」）；折叠态放**页面** @Local（节点被回收后子组件 @Local 会丢）。
- Todo 展开显示三态（待办/进行中/已完成）与计数，只读；key = 内容 + 同名序号（防 Repeat key 重复）。

### 回归

- `node v13-contract-test.mjs`：队列整表替换（空快照清缓存）、askId 幂等、待答快照合并、
  Todo null vs unsupported、Goal CAS 引用与 stale 重拉、UI 调用路径与渲染顺序、V1 装饰器 0 命中。
- `node attachment-contract-test.mjs` 的 CONTRACT_VERSION 断言随契约升到 v1.3.1。

## v1.3.1（应用侧，协议不变）：状态快照刷新 —— 别指望「读版本号」能刷新页面

### 症状（真机/模拟器实测，2026-11-12）

三处**数据明明变了、页面就是不刷新**：

1. 排队消息被宿主消费后，**残留在输入框上方**（用户原话「subagent 会话残留是只消息排队残留」）；
2. App 从后台切回前台，**最后一条提问不弹提问卡**（流程卡住）；
3. 目标操作（暂停 / 完成 / 清除）后，**目标条纹丝不动**。

### 根因：ArkUI V2 里「经辅助方法读 store 的 @Trace」不建立渲染依赖

store 里这些数据是 **Map + 版本号**（`queueVersion` / `todosVersion` / `goalVersion`），
页面在 build 里写 `const v = this.store.queueVersion;`（哪怕就在 build 里）来「建立依赖」——
**实测不生效**：store 改了值，页面**不重渲染**（用 build 计数器 + hilog 验证：页面只 build 过一次）。
只有**卡片自身 @ObservedV2 对象的 @Trace 字段**（如提问卡倒计时）才会原地刷新。

⚠️ 别再写「读一次版本号建立依赖」这套（v1.1.2 / v1.3.0 的注释就是这个错的口径，已被本节推翻）。
⚠️ 也别指望 store 的 `@Trace` 数组（`questions` / `approvals`）被页面读到就会重渲染。

### 修法：事件驱动 + 页面自己的 @Local 快照

- `model/events.ets` 新增 `EVT_SESSION_STATE_CHANGED`（载荷：sessionId；空串 = 全体）。
- `model/sessionstore.ets` 在这些数据落地时广播它：排队表写入、Todo 快照落地、
  Goal 快照/事件/动作响应、待答卡 upsert / 移除 / 快照合并。
- 页面用 `onFromComponent(EVT_SESSION_STATE_CHANGED, this, …)` 订阅（组件销毁自动反注册），
  收到后把数据**搬进自己的 @Local 快照**，渲染只读快照：
  - `SessionDetailPage`：`goalSnap / goalActivationSnap / goalSupportedSnap / goalActionsSnap /
    todoRowsSnap / todoEmptySnap / todoCountsSnap / todoSupportedSnap / queueSnap /
    pendingQuestionsSnap / pendingApprovalsSnap`（`syncSessionState()` 一次搬完）；
  - `ApprovalQueuePage`：`approvalsSnap / questionsSnap`；
  - `Index`：`pendingCountSnap`（首页横幅数字）。
- 页面**自己的 @Local 变化一定会触发重渲染**（V2 最基本机制），行为确定、可回归。
- 页面在 `aboutToAppear` / `HRouter.registerLifecycle` 的 `onAppear` / `onShown` 也要
  `syncSessionState()`（首屏 + 回前台 + 重进页面都要对齐一次）。

### 回归

- `node v13-contract-test.mjs` 新增「状态快照刷新」断言：事件契约、store 各落地点的广播、
  三个页面的订阅与快照字段、以及**渲染路径不得再直接读 store 的 Map / 版本号**。

### 顺带

- 审批队列页 / 首页横幅同病同治（它们也只读 store 的 helper 结果）。

## v1.3.1（应用侧续）：Goal 行对齐桌面 + 唤醒消息触发卡 + Todo 空行隐藏

真机验收（HUAWEI Mate 70，真实插件 + 真实中继 + 真实宿主）驱动的四处修正：

### ① Goal 行布局（对齐桌面 GoalBar）

桌面 `dsh-client-ui-goal` 的 GoalBar 顺序是
**目标图标 → 状态 → 目标文案 → 三个小图标按钮（恢复/暂停、编辑、删除）**，
手机照抄（窄屏把状态词缩短，**不带「的目标」**）：

```
[目标] 进行中 6/12  [目标文案（省略号）]  [⏸/▶] [✎] [🗑]
```

- 状态：`active+armed/未知` → `进行中`；`active+disarmed` → `已暂停`；`paused` → `已暂停`；
  `blocked` → `受阻`（`complete` 的条不渲染，桌面亦如此）。
- 轮次紧跟状态（手机额外保留，桌面没有）。
- 操作**只用图标按钮**（`SymbolGlyph` + 文字按钮全删）；**不再有「完成」**（桌面也没有，
  完成由 Agent 产生；协议仍保留 `complete`）。
- ⚠️ `SymbolGlyph.fontColor(...)` 必须传**数组**（`.fontColor([$r('app.color.x')])`），
  传单个 Resource 直接编译失败（`No overload matches`）。
- 目标编辑面板**不提供轮次输入**（`maxGoalRounds` 由 Agent 控制，恒不提交）。

### ② 唤醒消息触发卡（契约 §5.3 v1.3.1）

宿主唤醒回合的消息（`source.kind !== "user"`）桌面渲染成「触发卡」，手机同口径：

- `ChatMessage.trigger`（goal/agent/team/subagent/webhook/schedule/job/plugin）→
  `TimelineItem.trigger`（`@Trace`，`transferTimelineFields` 必须搬运）；
- 渲染：`TimelineView.MessageBubble` 里 `item.trigger.length > 0` →
  一行小胶囊（图标 + `继续执行目标` 等桌面同款词条），**不画气泡、不显示注入的原始正文**。
- 修之前手机**整段看不到 Goal 轮次提示**（旧 `mapHistoryMessages` 直接丢掉非 user 来源）。

### ③ 任务清单没数据 → 整行隐藏

`todoVisible() = supported && rows.length > 0`：`todos:null` / 空数组不再画「暂无任务」空行
（用户要求；契约 §5.13 渲染口径同步改成「没数据就不显示」，协议字段语义不变）。

### ④ 目标轮次不更新（真实宿主不推轮次事件）

宿主只在 `goal/change` 发事件；**轮次推进**（`goal-round-driver` 写 `user/message`、
`source.kind="goal"`）**不发事件** → 插件补广播 `session.goalChanged{operation:"round"}`
（见 plugin/AGENTS.md）。手机端 handler 无需特判（operation 只用于展示）。

### 回归

- `node v13-contract-test.mjs` 新增：Goal 行顺序/图标按钮/无「完成」、编辑面板无轮次、
  Todo 空行隐藏、触发卡分支与 `trigger` 映射/搬运。

## 2026-11-26：版本号单一事实源（v1.3.6，协议不变）

**App 版本号不许手写**——事实源 = 仓库根 `plugin/package.json` 的 `version`
（发版流水线强制它与 git 标签一致）。

- **Android**（`app-android/app/build.gradle.kts`）：**配置期直接读**事实源推导
  `versionCode = major*1000000 + minor*1000 + patch` / `versionName` → 永不漂移。
- **HarmonyOS**（`app/AppScope/app.json5`）：静态 JSON5（DevEco 直接读，构建期无法注入）
  → 由 `tools/sync-app-versions.mjs` 写入（`--check` 只校验）。
- **门禁**：`node tools/sync-app-versions.mjs --check` 挂在 CI（`app-versions` job）
  与 release workflow 的版本一致性门禁之后 → **漏 bump 直接让流水线红**。
- ⚠️ **v1.3.5 踩过的坑**：两端 App 的版本号都是手写常量，仓库发到 1.3.5 了
  Release 里的 APK 内部还写着 `1.3.4` / versionCode `3`（文件名却是 1.3.5），
  而 release 只校验 relay/plugin 两个 npm 包 → 漏 bump 不会失败。**别再写死版本号。**
- 改了版本号后要做的三件事：bump `plugin/package.json` + `relay/package.json` →
  跑 `node tools/sync-app-versions.mjs` → 补 CHANGELOG 的 `## [版本]` 段落。

## 2026-11-24：会话详情页消息列表支持复制（协议不变）

用户反馈「消息列表中的内容不支持复制，十分不方便」。三条路径分别处理（**无 wire 变化**）：

### ① 原生 Text → 系统选区菜单

- `pages/TimelineView.ets` 用户气泡 `Text(this.item.text)`、
  `pages/StepCard.ets` 的「参数」`Text(this.item.argsText)` 与「输出 / 错误」`Text(this.outputText())`
  加 `.copyOption(CopyOptions.LocalDevice)`（API 9+，全局枚举无需 import）：
  长按出系统选区菜单（复制 / 全选），可跨应用粘贴。
- ⚠️ `Text` 的 `copyOption` **默认是 None**（与 `TextInput`/`TextArea` 的默认 LocalDevice 不同），
  不显式加就没有复制能力。

### ② markdown 正文 / 思考块 → **用 markdown 库自带的文本选择复制**（不自己画菜单）

⚠️ **别自绘长按菜单**：markdown 组件**自带**选区复制，只要开启即可。
（曾试过库 3.4.7 的长按菜单模式 `setLongPressMenuEnable(true)` +
`setLongPressMenuListener(...)` 自绘「复制 / 选取文本」浮层——**已按用户反馈撤掉**：
组件自带能力就够，自绘菜单反而多一套坐标换算与浮层级维护成本。）

v1.1.4 的接线（`pages/SessionDetailPage.ets` 的 `applyMarkdownTheme(ctrl, dim)`，
正文 `mdCtrl` 与思考 `mdCtrlReasoning` **两个控制器都走**）：

- `setTextSelectionEnable(true)`：开启**跨 Text 文本选择**（库的默认行为 = 长按立即进选区，
  库自带「复制 / 全选 / 取消」操作栏）——**这行就是「开启组件自带复制」**。
- `setTextSelectionCopyListener((text) => copyToClipboard(text))`：选区复制 → 系统剪贴板 + toast。
- `setCodeCopyListener` / `setTableCopyClickListener`：代码块 / 表格的复制按钮 → 同一落点。

⚠️ `setCopyOption` 自 3.3.1 起**不再维护**（调用无效），别再用它；复制一律走上面三个回调。

### 回归

- `node session-detail-contract-test.mjs` 新增：三处 `copyOption(CopyOptions.LocalDevice)`
  （用户气泡 / 步骤参数 / 步骤输出）；`setTextSelectionEnable(true)` 与三个复制回调都落到
  `copyToClipboard`；**并断言不得再出现 `setLongPressMenuEnable` / `setLongPressMenuListener`**
  （防止有人又把自绘菜单加回来）。
- **真机已验**（HUAWEI Mate 70）：长按正文/思考块 → 库自带选区 + 复制条；长按用户气泡 /
  工具参数输出 → 系统选区菜单，均可复制。

## v1.4.0（Phase 2，2026-12-25）：网页遥控（契约 §4 / §5.15）

手机把 DSH Web 壳原样放进 ArkWeb：`WebView → 127.0.0.1 回环代理 → tunnel.*（E2E、volatile）`。
原生 UI 始终保留兜底；Web 隧道仅在 App 前台、页面显示时运行。

### 文件与职责

| 文件 | 职责 |
|---|---|
| `model/protocol.ets` | v1.4.0 线类型：`DshrcWebTunnelLimits`、`web.session`/`web.close`/`tunnel.*` 常量、`DshrcRelayFrame.caps/volatile`、`DshrcValue.origin/auth/limits` |
| `model/link.ets` | 读 `welcome.caps` → 公开 `relayCaps`；`request(..., volatile?)`（默认 false，旧调用零改动）；`sendNoReply(type,payload,volatile)`；原始明文监听器 `addRawListener/removeRawListener`（隧道帧无 result 信封，返回 true 即消费，不干扰 `sid:seq` 去重/串行解密）；`addResetListener` 在重连/停止/peer-left/host 重连时代次失效通知 |
| `model/webtunnel.ets` | `WebTunnelClient` / `WebTunnelStream` / `WebTunnelStreamListener`：web.session 协商、多路流、窗口/信用/全局在途轮转、seq 连续性、停滞检测、生命周期静默重置；`isWebUnavailableMessage` + 六种 `WEB_UNAVAILABLE_MESSAGES` |
| `model/webtunnel-plan.ts` | **纯 TS**（Node 契约测试共用）：`gateHttpRequest`（门禁/请求行归一化/CL/TE 解析）、`rewriteResponseHead`（响应头三处改动）、`TunnelChunkedParser`（chunked 边界状态机）、`REPLAY_BODY_LIMIT=256KiB`、`MAX_BUFFERED_BYTES=8MiB`、`gatePathOfTarget/bestEffortGatePath`、`rewriteLocationValue` |
| `model/loopbackproxy.ets` | `LoopbackProxy`：仅 127.0.0.1 随机端口 + 随机 prefix；gate 404；HTTP/1.1 keep-alive、CL/chunked 原样流式、响应头最小改动、WS 原始直穿、maxStreams FIFO 排队 32/503、401 一次重放、`stats()`（含 `gateRejected` / `gateRejectedPaths` 与别名 `rejectedPaths`） |
| `model/webremote.ets` | `WebRemoteController` 单例 `webRemote`：TunnelClient + LoopbackProxy + 页面/App 前后台/链路代次可用性协调；`WebRemoteSnapshot`、`describeWebRemoteReason` |
| `pages/WebRemotePage.ets` | ArkWeb 容器与状态 UI（加载中/已就绪/失败原因+返回原生/链路断开+重试）；安全属性、平台回调包装、返回键先 WebView 后退；`// @Route({ name: 'web_remote' })` |
| `model/events.ets` | 新增 `EVT_WEB_REMOTE_STATE` / `postWebRemoteState`（页面/首页把 `webRemote.snapshot()` 搬进自己的 `@Local`） |
| `model/routes.ets` + `router_map.json` | `ROUTE_WEB_REMOTE = 'web_remote'`、`openWebRemote()`；router_map 由 hrouter 编译期生成（现含 web_remote 项） |
| `pages/Index.ets` | 顶栏「网页遥控」入口：仅当 `webRemote.entryVisible()`（链路 online + relayCaps 含 volatile + 本代次未判不可用）；`unavailableSeq` 变化时 toast 原因并隐藏入口，原生 UI 兜底 |
| `entryability/EntryAbility.ets` | `onForeground/onBackground` 调 `webRemote.onAppForeground()/onAppBackground()` |
| `app/web-tunnel-contract-test.mjs` | Node 离线回归：纯 TS 与 `e2e/loopback-proxy.mjs` 纯函数差分对拍 + 源码防回退断言（B0/B1/S5/V2/日志安全） |
| `app/web-tunnel-mutation-test.mjs` | 变异自检：复制 `app/entry/src/main/ets` 到临时目录注入 7 个回退变异，逐个必须让契约脚本变红 |

### 对外给页面层的 API（签名）

```ts
// model/webremote.ets
export type WebRemoteState = 'idle'|'starting'|'ready'|'failed'|'disconnected'|'unavailable'|'stopped';
export interface WebRemoteSnapshot { state: WebRemoteState; reason: string; url: string; unavailableSeq: number; }
export function describeWebRemoteReason(raw: string): string;
export class WebRemoteController {
  snapshot(): WebRemoteSnapshot;
  entryVisible(): boolean;      // online && relayCaps 含 volatile && 本链路代次未判不可用
  onPageShown(): void;          // 幂等：显示时启动代理 + web.session
  onPageHidden(): void;         // 拆全部流 + web.close + 停代理
  retry(): void;                // 链路断开页的「重试」
  onAppForeground(): void;      // 回前台重新 web.session（页面收到新 URL 后重载）
  onAppBackground(): void;      // 退后台拆流停代理
  logSafeStats(where: string): void; // 安全计数写日志（无 bearer/头/体/query）
}
export const webRemote: WebRemoteController;

// model/routes.ets
export function openWebRemote(): void;

// model/webtunnel.ets（代理/模型层）
export const WEB_UNAVAILABLE_MESSAGES: string[]; // no-webserver/no-connection/disabled/no-auth-provider/not-ready/relay-no-volatile
export function isWebUnavailableMessage(msg: string): boolean;
export class WebTunnelClient {
  constructor(link?: DshrcLink, stallMs?: number); // stallMs 默认 15000
  async openSession(timeoutMs?: number): Promise<WebTunnelSession>;
  closeSession(): void; closeSessionIf(session: WebTunnelSession | null): void;
  reset(reason: string): void; abortAllStreams(reason: string): void;
  openStream(kind: 'http'|'ws', listener: WebTunnelStreamListener): WebTunnelStream;
  hasSession(): boolean; getSession(): WebTunnelSession | null; getLimits(): DshrcWebTunnelLimits | null;
  activeStreamCount(): number; bufferBudget(): WebTunnelBufferBudget;
}
export class WebTunnelStream {
  sendHead(head: string): boolean; write(data: Uint8Array): boolean; eof(): void; abort(reason: string): void;
  ackDelivered(bytes: number): void; // 浏览器 send 成功后调用，累计 ≥ windowBytes/2 才回 credit
}
export class WebTunnelBufferBudget { reserve(bytes: number): boolean; release(bytes: number): void; usedBytes(): number; limitBytes(): number; }
export function headerHasToken(values: string[], token: string): boolean; // webtunnel-plan.ts 等纯函数
```

### Phase 2 约定（逐条对齐契约 §4 / §5.15.6）

- **协商**：仅当 `relayCaps` 含 `"volatile"` 才发 `web.session`（请求/回包都标 volatile）；否则不发、直接
  `web-unavailable: relay-no-volatile`。`limits` 严格取回包 8 个字段（正整数校验后逐字段复制，不写死）；
  `auth` 只留内存、绝不写日志/落盘；日志只含 origin/dshVersion/limits/id/kind/字节数/reason。
- **流控/完整性**：每流每方向 `windowBytes`；`ackDelivered` 累计到 `>= ceil(windowBytes/2)` 才发 credit；
  全局在途 `<= maxInFlightBytes`，`pump()` 每轮每流最多一帧且轮转起点 `rrCursor` 逐轮后移（大流不饿死小流）；
  `data` 用 canonical 标准 base64，明文 `<= chunkBytes`，seq 每流每方向从 1 连续；**只有**入站 seq 不连续
  （缺口/重复/非整数）→ `tunnel.abort{reason:"seq-gap"}` 并销毁该流；非 canonical base64、超 `chunkBytes`、
  越接收窗口、data 非字符串等其它入站违例 → `client-abort`（与 Kotlin/参考实现一致）。发端在 `outstanding >= windowBytes` 时启动
  停滞计时（`stallMs` 默认 15000）；收到本流任何 `credit/data/eof/abort` 续期；到期仍满窗 →
  `tunnel.abort{reason:"client-stall"}` 并销毁。宿主 abort reason **原样**经 `byHost=true` 暴露。
  客户端 abort reason 用 `client-abort` / `client-stall` / `client-idle` / `seq-gap`（允许集含 `client-reset`）。
  **http 无进展兜底（client-idle，补订，双向）**：`WebTunnelStream.armIdleTimer()` /
  `touchInboundActivity()` / `touchOutboundActivity()` / `clearIdleTimer()` 为每条 **http** 流镜像宿主空闲口径——
  `httpIdleMs` 严格取会话 `limits`（不写死），开流即计时；本流收到任何入站帧（`data` / `credit` / `eof` /
  `abort`，含非法 credit/data 帧）**或**本流有出站进展（`tunnel.head` 已发 / 调度器又发出一块 `tunnel.data`）
  都重置计时；到期既无入站也无出站进展 → `tunnel.abort{reason:"client-idle"}` + 销毁流（代理对未回头部的
  http 回 502，已回头的直接断浏览器连接）。**ws 流不设该兜底**；与 `client-stall` 的区别是 client-idle 不看窗口、
  只看 http 流整体（双向）有无进展。慢速上传只有出站进展不得被误杀。
- **缓冲硬上限（S4）**：`WebTunnelStream.queue` + `ProxyExchange.pendingBody` + keep-alive `headerBuf` 共享
  `WebTunnelBufferBudget`，合计 ≤ `MAX_BUFFERED_BYTES`（8MiB）；超限 → `tunnel.abort{client-abort}` +
  浏览器 502（已回头部则断连），`stats.bufferOverflows` 只记次数；`queue` 在出队/清空释放，`pendingBody` 在
  移交流/取消释放，`headerBuf` 在切走/关闭释放。
- **生命周期**：link 代次失效/重连/peer-left/peer-joined/配对轮换 → 立即**静默**销毁全部流；
  `openSession` 重新 web.session 前先静默清流；`closeSession()` 先发 `web.close`（volatile、无回包）再静默清空。
  `openSession` 带 `sessionEpoch`、控制器带 `runToken`：迟到的 web.session 结果/旧代理 start 结果不得覆盖或
  关闭更新的会话（旧代理过期只用 `discard()` 关自身监听，不碰共享 TunnelClient）。停止/隐藏后才成功的
  `web.session` 由 `OpenSession` 的 `attempt === openAttempt` 判断后发 `web.close`（`sendOrphanWebClose`），
  控制器在 token 过期分支再调 `closeSessionIf(session)`，不得留下宿主孤儿 Web 会话。**B1 时序**：
  `handlePeerJoined` 必须**先** `notifyResetListeners('peer-joined')` 再 `emitPeers()`（`FRAME_PEER_JOINED`
  不得提前 `emitPeers`）；这样 webRemote 先置 disconnected/停旧代理，再收到一次 `EVT_LINK_PEERS(true)` 只
  `start()` 一次；页面 `failed(host-offline)` 且 host 重新上线也会自动重试。
- **gate（强制）**：只监听 `127.0.0.1` 随机端口（先 `port:0` + `getLocalAddress()`；失败/读不回端口时高位
  `49152–65535` 随机重试 ≤24 次）。Host 必须**精确等于** `127.0.0.1:<port>`（缺失/多值/其它 → 404）。
  路径必须等于 `/<prefix>` 或以 `/<prefix>/` 开头（`/<prefix>` 视为 `/`）；无前缀、CONNECT（**大小写不敏感**）、
  Host 不符、`//`（含绝对形式归一化后/剥前缀后）→ **404**；畸形请求头/非 HTTP/1.1/非法或冲突 Content-Length/
  非 chunked 的 `Transfer-Encoding`（`chunked` 必须是最后一个编码；`gzip, chunked` 允许）→ **400**，全部计入
  `gateRejected` 与 `gateRejectedPaths`，**不转发/不开流/不计 requests**。
  prefix 每次启动 `toHex(randomBytes(20))`（160 bit、`[0-9a-f]`，满足 `[A-Za-z0-9_-]` 且 ≥128 bit）。
  请求行绝对 `http(s)://` 先归一化为 origin-form；拒绝 `//`；不完整请求头超过 128KiB → 400。
  被拒请求除 `gateRejected` 计数外，只把 pathname 截到 `?` 之前（≤256 字符）写入 `gateRejectedPaths`
  环形缓冲（最多 16 条、去重、最近保留；`rejectedPaths` 是兼容别名；CONNECT 记 `<connect>` 占位；
  其它非 `/` 开头记 `<other>`，空记 `<malformed>`；若 path 内出现本次 prefix 替换为 `<prefix>`）。
  **绝不记 header/body/query/bearer/port/prefix**。
- **门禁/响应/chunked 纯逻辑统一在 `webtunnel-plan.ts`**：ArkTS 生产路径调用 `gateHttpRequest`、
  `rewriteResponseHead`、`TunnelChunkedParser`；`app/web-tunnel-contract-test.mjs` 直接 import 同一份 TS
  并与 `e2e/loopback-proxy.mjs` 导出的 `gateHttpRequest` / `rewriteProxyResponseHead` / `stepChunkedBody`
  对拍（40 门禁 + 20 响应 + 8×4 chunk 输入矩阵）。规则不要在 `loopbackproxy.ets` 里复制一份。
- **请求转发**：请求头顺序/大小写原样保留；只重写请求行（origin-form、剥离 prefix）；CL / chunked 请求体
  原样流式转发，**不重新分帧**；chunked 边界解析保留原始 chunk 行/数据/CRLF/trailer。每请求一条 `http` 流；
  `Upgrade: websocket` 走 `ws` 流，101 及后续字节双向直穿（不解析 WS 帧）。
  **B0：`http` 流一律不发 `tunnel.eof`**（请求体是否收完只由 CL/TE 定界并由客户端记录
  `requestBodyComplete` 供重放判定；`markBodyComplete()`/`attachStream()` 不得 `stream.eof()`）。
  浏览器关闭连接而流仍活着：**http → `tunnel.abort{reason:"client-abort"}`；ws → `tunnel.eof()`**（保留半关闭）。
  宿主→客户端仍会对 http 响应结束发 `tunnel.eof`。
- **响应转发**：响应头逐字回传，只允许三处改动：① 删 `Set-Cookie`/`Set-Cookie2`；② 把指向
  `session.origin` 的绝对 `Location` 改成 **`http://127.0.0.1:<proxyPort>/<prefix>/<path><query><hash>`**
  （与 e2e/Android 参考实现同口径）；③ 无 `Content-Length` 且无 `Transfer-Encoding` 且非 HEAD（且非 101/1xx）
  时补 `Connection: close`——若原有 `Connection` 已含 close 则原样保留；否则移除旧 Connection 行再追加一条。
  CL/TE/Content-Encoding 等一律不动、不重分帧；有该兜底时 `tunnel.eof` 后关浏览器连接。1xx interim（非 101）
  同样只做 ①/②、不补 `Connection: close`，随后继续解析最终头；101 升级后 raw。响应头前 abort/eof → 502；
  响应头后 abort → 立即断开浏览器连接。
- **不可变静态资源内存缓存（2026-12-28）**：端口/前缀仍每次随机（§5.15.6 不变）；回环代理在
  gate 通过后按「远程档案 `channel`（宿主身份）+ 剥前缀后的上游 target（path+query）+
  `Accept-Encoding`」查内存缓存。仅 GET（无 Range / 无 `no-cache|no-store` / `Pragma: no-cache`、
  无请求体）、200、无 `Set-Cookie`、`Cache-Control` 含 `immutable` 或 `max-age>=3600` 且不含
  `no-store|no-cache|private|max-age=0`、内容类型为 JS/CSS/font/image/wasm、完整 eof 的响应入缓存；
  总 ≤32MiB / 单项 ≤12MiB / ≤256 项，LRU 淘汰；超限流式响应放弃缓存但不影响浏览器。命中复用
  `ProxyExchange.handleData/handleEof` 同一状态机回放（保存 Connection 调整前的原始响应头），
  不开流、不占 stream id、不计 `bytesDown`；缓存由 `WebRemoteController` 跨会话持有，`channel`
  为空则禁用（不拿 port/origin 兜底）。规则纯函数在 `model/webassetcache-plan.ts`（Node 单测），
  状态封装在 `model/webassetcache.ets`。**磁盘持久化（2026-12-28）**：`EntryAbility.onCreate` 调
  `webRemote.attachContext(this.context)`，缓存目录 `<filesDir>/web-asset-cache/`（非 cacheDir）；
  未绑定 context 时纯内存、不触碰 fs；首次代理构造/首次 lookup 才懒加载（不在 App 启动加载）。
  记录格式纯函数 `encodeWebAssetCacheRecord` / `decodeWebAssetCacheRecord` + key 稳定 hash
  文件名 `<16hex>.bin`（magic `DAC1` + version 1 + 小端定长整数 + UTF-8 key + storedAtMs +
  immutable + maxAgeSeconds + head + body + payload CRC32）；坏 magic/version/截断/长度不符/
  尾随字节/checksum 不符/文件名 hash 不符均拒绝并删除文件。每次 store 成功后 temp + rename
  原子写盘；淘汰/过期/`clear()` 删除对应文件；加载按 storedAtMs LRU 强制同一 32MiB/256 项上限
  并删除超限文件；任何 fs 错误静默降级为内存缓存、不向代理路径抛异常；不记录 key/路径/内容。
- **401 重放与宿主 reset**：响应 401，或宿主 `unknown-stream`（会话被静默 reset 的失效信号，契约补订）→
  二者同口径：当前请求交接、**对在途流 `tunnel.abort{reason:"client-reset"}`** 拆全部流、重新 `web.session`
  **一次**并重放该请求（仅一次）；重放后仍 401/仍 unknown-stream（且浏览器连接仍活）→ `unauthorized`
  不可用并停代理（此路径同样发 `client-reset`）。请求体在流式转发同时最多捕获 **256 KiB（262144 字节）**
  原始字节（含原样 chunked 原始帧）用于重放。**S2①**：401/unknown-stream 到达时请求体未收完 → 先停止转发
  （`authPending=true`），继续从浏览器读完并捕获原始请求体再重放；超 256KiB 或请求体分帧错误 → 立即 502；
  连接已关 → 清理当前请求，恢复后也不复活。**S2②**：`ProxyExchange.cancelled` 是永久取消标志，
  `prepareForReplay()` 绝不复位；浏览器已关的 exchange 不得被重放复活，也不得把整页判 `unauthorized`。
  重认证期间排队的请求保留到新会话后补位；开启会话失败/重放仍失败且连接仍活 → 502、对应 `unavailable`
  原因并停代理（`host-offline`/超时等本地瞬时失败按 S1 只回 failed，不隐藏入口）。
- **并发**：活流数达 `maxStreams`（来自回包 limits）→ FIFO 排队（队列上限 **32**）；满队 → 503 + 关连接。
  排队/重认证期间新请求都排队，不开新流；流结束/abort 后 `pumpWaitQueue()` 补位。
- **前台生命周期**：页面显示/切前台 → 启动代理 + web.session；页面隐藏/退后台 → 先活流 `client-abort` 再
  `web.close`，关监听与全部浏览器连接；回前台重新 web.session（新端口/prefix）并在页面里显式 `loadUrl` 重载。
  链路断开/重连使页面进入「连接已断开」+「重试」；host 重新上线且页面仍在前台时自动重启；重连后新链路代次
  重新判定入口可用性。`web-unavailable`（六种宿主明确原因 / 本地 caps 缺 volatile 的 `relay-no-volatile`）
  与重放后仍 401（`unauthorized`）→ 本代次隐藏首页入口 + toast 原因 + 页面失败提示与「返回原生界面」，
  原生 UI 从不被禁用；**S1** 本地瞬时态（`host-offline`（链路 online 但宿主未加入/peer mode unknown）、
  `request-timeout`、`proxy-bind-failed`、`web-session-failed/invalid`）→ 可重试 `failed`，页面覆盖层给「重试」，
  入口不隐藏。**S6**：`failed` 覆盖层也有「重试」+「返回原生界面」。
- **WebView 安全**：在 Web 创建前调用 `webview.WebviewController.setWebDebuggingAccess(false)`；**不注入**
  `javaScriptProxy`/JS 桥；`.fileAccess(false)`；仅 `.javaScriptAccess(true)` + `.domStorageAccess(true)`；
  不记录 URL/query/请求头/响应体/console 文本（`onConsoleMessage` 只记 level/line/len）。
  **S5**：`onConsole` 必须返回 `true`（抑制系统默认 console 输出，保留自己的脱敏日志）；挂 `.onLoadIntercept`
  `onLoadIntercept(url)` 只放行当前代理前缀 `http://127.0.0.1:<port>/<prefix>`（精确或 `/`、`?`、`#` 开头），
  其余拦截并只记拦截计数/粗类别（不记 URL/port/prefix）。**S7**：主帧 `onErrorReceive` 忽略 `code === -3`
  （ERR_ABORTED）；每次 `loadUrl` 前清 `loadError`。`failed`/本地失败覆盖层给「重试」（controller failed 走
  `webRemote.retry()`；本地加载失败走重新加载）。
  系统返回键与顶栏返回都先 `accessBackward()/backward()`，栈底才 `goBack()` 退出页面。
- **可观测性（2026-12-25 补订）**：主文档成功 `onPageEnd`、页面加载失败、重试/重开会话/页面隐藏/退后台/
  代理 fatal 时，`webRemote.logSafeStats(where)` 通过 `logDshrc` 输出一行安全计数：
  `requests / responses / wsUpgrades / gateRejected / replays / aborts(按 reason：client-abort、client-reset、client-stall、
  client-idle、seq-gap、unknown-stream、other) / bytesUp / bytesDown / activeStreams / queued / bufferOverflows /
  cacheHits / cacheStores / cacheBytes /
  gateRejectedPaths=[pathname…]`。`abortsByReason` 是 `stats()` 里的固定字段对象；`replays` 只在 401 /
  unknown-stream 恢复后实际发起重放时递增；`wsUpgrades` 在转发 101 时递增；`responses` 在转发最终响应头时递增。
  `unavailable`（六种 web-unavailable / unauthorized）与链路 reset 各只记**一条**原因字符串
  （`web unavailable reason=…` / `link reset reason=…`）。**绝不**输出 bearer、请求头原文、请求体、响应体、query；
  `gateRejectedPaths` 只含 `?` 之前的 pathname。设备验证时看 `webstats ... gateRejectedPaths=[...]` 可确认
  DSH Web 壳是否发了无前缀根绝对路径请求（代理按契约回 404，不转发）。
  `LOG` 安全扫描禁止日志行出现 bearer/auth/请求头/响应体/query/代理 port/prefix；代理启动日志只留
  `loopback proxy started`，不输出 port/prefix。

### 本页/真机踩坑与「仅真机可验」项

- **外观（2026-12-28 真机）**：ArkWeb 的 `Web.darkMode` 默认 `Off` → 页面 `prefers-color-scheme`
  恒为 light，而 DSH 壳「外观 → 跟随系统」靠它 → 必须显式 `.darkMode(WebDarkMode.Auto)`；
  **不开** `forceDarkAccess`（壳自带深色主题，强制反色只会弄坏配色）。根容器底色用
  `web_shell_bg`（浅 `#FFFFFF` / 深 `#151517`，= 壳 body 底色），否则状态栏露色带。
  「网页遥控」页**不画原生标题栏**（壳自带头部，否则双标题栏），返回走系统返回键；
  加载失败 / 链路断开由覆盖层给按钮。
- **`navigator.onLine` 恒为 false → 壳「连接异常，刷新重试」（2026-12-28 真机）**：DSH 壳的连接
  恢复循环（`dsh-client-connection`，`followBrowserNetwork` 默认 true）在 `navigator.onLine === false`
  时发 `disconnected` 并原地等 `online` 事件（此后断线也不自动重试），只有手点才 `reconnect()`；
  App 只有 `INTERNET` 权限（无 `GET_NETWORK_INFO`）时 ArkWeb 恒报 `false`。修法在
  `WebRemotePage.ets`：页面加载完成后用固定常量脚本 `JS_NET_PROBE` 读「在线布尔 + online/offline
  事件计数」，隧道就绪时用 `JS_DISPATCH_ONLINE` 派发 `online`（首次无条件一次 / 每出现新
  `offline` 事件 / 自报离线按启动窗口 20s 内每 2s + 之后每 30s 安全网）。
  ⚠️ **`runJavaScript` 的结果按 JSON 文本回传**：字符串值带外层双引号（`"false|0|0"`），不剥引号
  就会把 `"false"` 误判成「不是 false」→ 诊断一直误报在线、纠正永不触发（实测踩过）；脚本抛错 /
  无返回值时回调收到 `null`（不是 reject）。
  真机验证：日志 `web navigator online=false` → `synced online with tunnel reason=first` → 壳随即
  新开 WS；侧边栏展开（`wide`）时不再出现连接指示器。
- **加载耗时实测（2026-12-28，Mate 70 真机）**：冷启动（进程全新 + 磁盘缓存空）25.3s /
  `bytesDown` 5.79MB / 25 请求 / 1 次 WS 升级；进程内再次进入 1.5–1.9s / 164–169KB /
  `cacheHits` 9–10；**重启进程后首次**（磁盘缓存命中）1.64s / 164KB / `cacheHits=10`。
  首屏 = 4 个 plugins 合并包 5.49MB gzip + 主 JS/CSS 135KB。回前台重载是契约设计
  （新端口 / 前缀 → 旧 URL 失效），不是 bug。
- **API 20 `TCPSocketServer`**：`listen({ address:"127.0.0.1", port:0, family:1 })` 支持端口 0，
  `getLocalAddress()` 取实际端口；`close()` 只关监听，**必须逐个 `TCPSocketConnection.close()`**；
  服务端连接无 `pause()`/半关闭 API → 排队请求只能缓存在 `ProxyExchange.pendingBody`（≤32 个请求的 body），
  浏览器侧 TCP 背压暂时只能靠 OS 接收缓冲；credit 只在 `socket.send()` Promise resolve 后归还（`ackDelivered`），
  每条连接用 `sendTail` 串行发送以保证响应字节顺序。
- **Socket 数据复制**：`SocketMessageInfo.message` 是 `ArrayBuffer`，先复制成独占 `Uint8Array`；
  发响应用独立 `ArrayBuffer` 副本；不要把带 offset 的 view 直接交给 Base64Helper（会读到底层整块）。
- **ArkWeb 回调名（API 20）**：SDK 中没有 `onTitleChange` / `onRequestFailed` / `onConsoleMessage`；平台实际是
  `onTitleReceive(event.title)` / `onErrorReceive(request,error)` / `onConsole(event.message)`；
  `onHttpErrorReceive(request,response)` 同名。页面用 `onTitleChange` / `onRequestFailed` / `onConsoleMessage`
  统一处理函数包装平台回调（`onErrorReceive` 只对 `request.isMainFrame()` 切失败态，子资源失败仅记计数）。
  `onHttpErrorReceive` 用 `response.getResponseCode()`，只记 code/是否主帧，不取/不记 response header。
- **Web `src` 与重载**：首次 ready 才把代理 URL 写进 `@Local webUrl` 挂载 `<Web src>`；之后代理端口/prefix 变化
  一律显式 `webCtrl.loadUrl(url)`，不依赖 `src` 响应式重载；同 URL 的恢复用 `needsReload` 标记也走 loadUrl。
- **V2 刷新**：`webRemote.snapshot()` / `entryVisible()` 是跨对象 helper，页面与 Index 必须通过
  `EventPost.onFromComponent(EVT_WEB_REMOTE_STATE, this, …)` 收到事件后搬进自己的 `@Local`
  （`webEntryVisible` / `remoteState` / `webUrl` …），不能只在 build 里读 controller 字段。
- **构建/验证**：必须 `devecocli build`（cwd=`app/`，BUILD SUCCESSFUL；Windows 用 Start-Process 包装，防
  hvigor daemon 占住 stdout 句柄导致包装进程不退出）+ `linter-cli`（双 `--sdk-path`、`--package-manager-type ohpm`、
  0 ERROR）+ V2 禁用词扫描 0 命中。hrouter 编译期会生成 `WebRemotePageGeneratedWrapper.ets` 并更新
  `router_map.json`（勿手改 `_generated/`）。
- **仅真机/模拟器可验证（构建级无法覆盖）**：NetworkKit `TCPSocketServer.listen(0)` 在真机返回的
  `getLocalAddress().port`、回环 socket 收发/关闭/背压；ArkWeb 实际加载 `http://127.0.0.1:<port>/<prefix>/` 的
  DSH index/combo gzip/`/api`/`/api/remote.mux` WebSocket；DSH Web 壳是否发根绝对路径请求（看
  `stats.gateRejectedPaths`）；401 重放、Cookie 剥离、Location 绝对改写、WebSocket 双向直穿、后台/前台切换
  拆流重载、返回键 WebView 历史后退。未在设备上跑的只能作为待验证项，不得写成已实测。

### 2026-12-25 修复轮（设备 B0 + 审查 B1/S1–S9）

- **B0（主文档 502 根因）**：旧实现 http 请求体收完即发 `tunnel.eof` → 宿主 `socket.end()` 半关闭 → Node HTTP
  上游在响应前收到 FIN 结束 → 0 字节 + 宿主 eof → 代理回 502。现 `http` 流**一律不发 eof**；
  `markBodyComplete()` 只记 `requestBodyComplete` 并唤醒 `waitBodyDrained()`；`attachStream()` 不再发 eof。
  唯一 `.eof()` 在 `cancelExchange` 的 `exchange.kind === 'ws'` 分支（浏览器关闭 ws → eof）；http 关闭 →
  `stream.abort('client-abort')`。
- **B1**：`handlePeerJoined` 先 `notifyResetListeners('peer-joined')` 再 `emitPeers()`，`FRAME_PEER_JOINED`
  不提前 emit；`EVT_LINK_PEERS(true)` 在 disconnected 或 failed(host-offline) 时只 `start()` 一次。
- **S1/S2/S3**：见上对应条目（host-offline 可重试 failed；401/unknown-stream 排空捕获/取消不复活/client-reset；
  满队 503 只计一次）。`openSession()` 的 `openAttempt` + `sendOrphanWebClose()` 覆盖停止后迟到成功；
  控制器 `closeSessionIf` 兜底。
- **S4**：8MiB `WebTunnelBufferBudget`（见上）；`stats.bufferOverflows` 只记次数。
- **S5/S6/S7**：`onConsole` 返回 true；`.onLoadIntercept` 白名单只放行当前代理前缀（只记计数/类别）；
  failed 覆盖层给「重试」；`onErrorReceive` 忽略 `code === -3`；`loadWebUrl` 前清 `loadError`。
- **S8/S9**：入站非 seq 违例（非 canonical base64 / 超 chunkBytes / 越窗 / data 非字符串）→ `client-abort`；
  `seq-gap` 仅 seq 不连续；删除重复的 `relayCaps` 注释。
- **CLIENT_FEATURES**：`[FEATURE_SESSION_STATE_V1, FEATURE_WEB_TUNNEL_V1]`（`session-state-v1` + `web-tunnel-v1`）；
  `v13-contract-test.mjs` 断言「包含两者且长度=2」。
- **自动化**：
  - `node app/web-tunnel-contract-test.mjs`（504 checks：gate 40 / response 20 / chunk 8×4 差分 + 源码断言；
    `DSH_WEB_TUNNEL_APP_ROOT` 可指向变异副本）
  - `node app/web-tunnel-mutation-test.mjs`（7 个变异全杀：http eof 回退 / B1 顺序回退 / onConsole false /
    远程调试 true / 注入 V1 @State / 丢 onLoadIntercept / S8 非 seq 违例改回 seq-gap）
  - `node app/v13-contract-test.mjs` 等既有 `app/*.mjs` 全部保持 rc=0。

### 设备复测（2026-12-25，Lead，模拟器「Mate 70 Pro」/ API 20）

- 环境：隔离的临时宿主（`node e2e/device-live-host.mjs --json --relay-port 18789`）+ `hdc rport tcp:18789 tcp:18789`，
  装仓库构建的 HAP（`devecocli build` 产物；B0 修复之后构建）。**不碰**用户 DSH、不读写真实 `remote-control/config.json`。
- **B0 已复测通过**：主文档不再 502，ArkWeb 布局树里能看到「探索未至之境 / 选择工作区 / 标准模式 / 发送消息」。
  `webstats where=page-end requests=21 responses=16 wsUpgrades=1 gateRejected=0 replays=0
  aborts=client-abort:1,client-reset:0,client-stall:0,client-idle:0,seq-gap:0,unknown-stream:0,other:0
  bytesUp=3521 bytesDown=3273472 activeStreams=6 queued=0 bufferOverflows=0 gateRejectedPaths=[]`
  （`client-abort` 是页面自己取消的请求，属正常；`activeStreams=6` 是页面加载完成时的长连接/在途流）。
- **返回键**：先让 WebView 历史后退（本次无历史）→ 退回原生列表，`webstats where=page-hidden … activeStreams=0`。
- **退后台**：`web remote app-background state=stopped`（拆全部流 + `web.close` + 停代理）；
  **回前台**重新 `web.session`（新端口/前缀）并 `loadUrl` 重载，页面正常。
- **未覆盖**：在鸿蒙上发 prompt（全新临时宿主没有工作区，DSH 壳 composer 禁用；Android 侧已验证
  `accepted:true`）；401 重放 / `unknown-stream` 恢复（只有契约脚本与 e2e 用例覆盖）。
- **踩坑**：换宿主后必须**新建远程档案**（或删旧档案重建）——编辑旧档案的 channel 会保留「已接受的对端纪元」，
  与新宿主互判回退（详见根 `AGENTS.md` 与 `e2e/AGENTS.md`）。
