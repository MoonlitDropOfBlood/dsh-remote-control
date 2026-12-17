// scripts/verify-steps.mjs —— v1.0.6 / v1.0.7 新链路自检（dev-only，无外部依赖）。
//
// 用 mock ctx（假 sessionController / agentPresets / permissionPresets /
// workspaceRegistry）+ 假 relay 驱动真正的 HostBridge，覆盖契约 §5.7 / §5.8 / §5.9：
//   1. session/event 总闸 → tool.call / tool.result / system.message（§5.2 + §5.7）；
//   2. session.history → steps（StepRecord，tool/call 与 tool/result 按 callId 配对）；
//   3. session.capabilities → presets / permissions / defaultPreset / defaultPermission
//      （跳过 custom 展示态；宿主的 `value` 字段也兜住）；
//   4. session.create 带 agentPreset / permission → 宿主 create 收到 agentPreset、
//      权限档位写进新建会话；
//   5. 宿主拒绝 preset → 回 unsupported-agent-preset；
//   6. 降级：宿主没有 agentPresets / permissionPresets 服务 → 目录为空、
//      创建照常成功（只 warn，不阻断）。
//   7. v1.0.7 归档：session.list 补 archived、session.archive / session.unarchive、
//      domain/changed → session.archives 广播、capabilities.archiveSupported；
//   8. v1.0.7 模型：capabilities models / defaultModelId、session.create 带 model →
//      selectModel；selectModel 失败仍回 sessionId + modelError（**不回 error**）；
//   9. v1.0.7 思考：reasoning-delta → assistant.reasoningDelta；历史 reasoning 块
//      独立成 role:"reasoning" 的 ChatMessage，排在正文之前。
//  10. v1.1.x 流式顺序：正文/思考进**同一条保序队列**——reasoning→text→idle 的
//      **跨 topic 全局顺序**必须与原始 chunk 顺序一致；相邻同类块合并、异类不合并；
//      idle/error 先统一冲刷再发 turn.end；dispose 后不再出站。
//  11. v1.1.7 权限：permissions.currentValue 投影查询、selectPermission 成功/宿主拒绝、
//      三类 knob → permissionChanged（含 custom）、subagent 冷读与 Host 不额外禁止 select。
//
// 用法：node scripts/verify-steps.mjs（在 plugin/ 目录下）
import { mkdtemp, mkdir as fsMkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HostBridge,
  defaultSessionCwd,
  resolveSessionCwd,
  mapHistorySteps,
  mapPermissionOptions,
  modelCatalogToWire,
  mapModelCatalog,
  normalizeModelSelection,
  parseModelSelection,
  mapModelSelection,
  mapReasoningEfforts,
  mapHistoryMessages,
  reasoningText,
  contentText,
  messageText,
  attachThumbs,
} from "../lib/host-bridge.mjs";
import {
  IMAGE_MEDIA_TYPES,
  LARGE_MAX_BASE64,
  LARGE_MAX_EDGE,
  THUMB_MAX_BASE64,
  imageBlocksOf,
  loadSharp,
  makeLarge,
  makeThumb,
  setSharpResolver,
} from "../lib/images.mjs";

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

// ---- mock ctx：事件总线 + 服务表（ctx.get 对缺失服务抛，模拟宿主行为）--------
function makeCtx(services = {}) {
  const handlers = new Map();
  return {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
      return () => this.off(name, fn);
    },
    off(name, fn) {
      const arr = handlers.get(name) ?? [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    emit(name, ...args) {
      for (const fn of [...(handlers.get(name) ?? [])]) fn(...args);
    },
    get(name) {
      if (!Object.hasOwn(services, name)) throw new Error("service not found: " + name);
      return services[name];
    },
  };
}

// ---- mock relay：收集出站消息 --------------------------------------------------
function makeRelay() {
  const sent = [];
  return {
    sent,
    clientOnline: true,
    ready: true,
    send(message) {
      sent.push(message);
      return true;
    },
  };
}

const logs = [];
const log = (level, message, extra) => {
  logs.push(level + " " + message + (extra ? " " + JSON.stringify(extra) : ""));
};

const CFG = {
  enabled: true,
  interceptApprovals: false,
  interceptQuestions: false,
  approvalTimeoutMs: 1000,
  push: { notifyTurnEnd: false },
};

/** 取最后一条 result 回包的值（ok=true）或错误码。 */
function lastResult(sent, id) {
  for (let i = sent.length - 1; i >= 0; i--) {
    const m = sent[i];
    if (m.type === "result" && m.payload?.id === id) {
      return m.payload.ok ? { value: m.payload.value } : { error: m.payload.error };
    }
  }
  return null;
}

// ---- 桥接工厂：测试隔离 ---------------------------------------------------
// session.create 的 cwd 缺省时会解析成 <home>/.dsh/remote 并建目录。
// 这里**统一注入假 home + 记录式 mkdir**：既有场景一律不写真实用户 home，
// 也不会在磁盘上留东西；需要真建目录的场景自己覆盖 homeDir / mkdir。
const FAKE_HOME = join(tmpdir(), "dsh-remote-control-verify-home");
function makeBridge(ctx, relay, extra = {}) {
  return new HostBridge({
    ctx,
    relay,
    push: { configured: false, notify: async () => ({ ok: true }) },
    config: CFG,
    log,
    homeDir: FAKE_HOME,
    mkdir: async () => {},
    ...extra,
  });
}

/** 取某 topic 的事件负载。 */
function eventsOf(sent, topic) {
  return sent.filter((m) => m.type === "event" && m.payload?.topic === topic).map((m) => m.payload.data);
}

// ===========================================================================
// 场景 1：完整宿主（模式 + 权限 + 工具事件）
// ===========================================================================
{
  const relay = makeRelay();
  let seq = 0;
  const created = [];
  const permissionApplied = [];
  const sessions = new Map();

  const events = [
    {
      type: "user/message",
      seq: 1,
      time: 1000,
      surfaceOp: "append",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "跑个命令" }] },
    },
    {
      type: "tool/call",
      seq: 2,
      time: 1100,
      data: { turn: 3, step: 2, callId: "call_abc", name: "bash", arguments: '{"command":"ls -la"}' },
    },
    {
      type: "tool/result",
      seq: 3,
      time: 1200,
      data: {
        turn: 3,
        step: 2,
        message: {
          role: "tool",
          toolCallId: "call_abc",
          content: [
            { type: "text", text: "total 0\n" },
            { type: "image" },
            { type: "file" },
            { type: "reasoning", text: "ignored" },
          ],
        },
      },
    },
    {
      type: "tool/call",
      seq: 4,
      time: 1300,
      data: { turn: 3, step: 3, callId: "call_err", name: "grep", arguments: '{"q":"x"}' },
    },
    {
      type: "tool/result",
      seq: 5,
      time: 1400,
      data: {
        turn: 3,
        step: 3,
        message: {
          role: "tool",
          toolCallId: "call_err",
          isError: true,
          content: [{ type: "text", text: "no match" }],
        },
        error: { name: "ToolError", code: "not-found", reason: "没有匹配" },
      },
    },
  ];

  const sessionController = {
    async create(req) {
      created.push(req);
      const id = "sess-" + ++seq;
      sessions.set(id, { id });
      return { sessionId: id, agentPreset: req.agentPreset };
    },
    async rename() {
      return { title: "t" };
    },
    async list() {
      return { items: [] };
    },
    async inspect() {
      return { events };
    },
    async page() {
      return { records: events.map((e) => ({ event: e })), hasMore: false };
    },
    async resolveAgent(sessionId) {
      // 旧版形状：{ agent: { session } }
      return { agent: { session: sessions.get(sessionId) } };
    },
  };

  const agentPresets = {
    defaultId: "standard",
    async list() {
      return [
        { id: "standard", name: "Standard", description: "标准模式", order: 1 },
        { id: "creator", description: "创作模式" },
        { id: "broken-one", name: "坏预设", broken: { reason: "boom" } },
      ];
    },
  };

  const permissionPresets = {
    catalog() {
      return {
        // 宿主用 `value` 作为标识字段（契约附录 B）
        options: [
          { value: "read-only", name: "只读", description: "仅可查看" },
          { value: "custom", name: "Custom", description: "当前自定义" },
          { value: "workspace-write", name: "工作区内修改" },
        ],
        defaultOptions: [{ value: "read-only", name: "只读" }],
        defaultPreset: "read-only",
      };
    },
    set(session, name) {
      permissionApplied.push({ sessionId: session?.id, name });
    },
  };

  const ctx = makeCtx({ sessionController, agentPresets, permissionPresets });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  // --- 1. session.capabilities ---
  const capId = "req-caps";
  await bridge.dispatch({ id: capId, type: "session.capabilities", ts: Date.now(), payload: {} });
  const caps = lastResult(relay.sent, capId);
  check("capabilities ok", caps?.value !== undefined, JSON.stringify(caps));
  check("capabilities presets=3（含 broken）", caps?.value?.presets?.length === 3, JSON.stringify(caps?.value?.presets));
  check("capabilities preset.name 回退 id", caps?.value?.presets?.[1]?.name === "creator", JSON.stringify(caps?.value?.presets?.[1]));
  check("capabilities preset.description 回退空串", caps?.value?.presets?.[2]?.description === "", JSON.stringify(caps?.value?.presets?.[2]));
  check("capabilities defaultPreset", caps?.value?.defaultPreset === "standard", JSON.stringify(caps?.value?.defaultPreset));
  check("capabilities permissions 跳过 custom", caps?.value?.permissions?.length === 2, JSON.stringify(caps?.value?.permissions));
  check("capabilities permission id 来自 value", caps?.value?.permissions?.[0]?.id === "read-only", JSON.stringify(caps?.value?.permissions?.[0]));
  check("capabilities defaultPermission", caps?.value?.defaultPermission === "read-only", JSON.stringify(caps?.value?.defaultPermission));

  // --- 2. session.create 带 agentPreset / permission ---
  const createId = "req-create";
  await bridge.dispatch({
    id: createId,
    type: "session.create",
    ts: Date.now(),
    payload: { title: "新会话", agentPreset: "creator", permission: "workspace-write" },
  });
  const createdRes = lastResult(relay.sent, createId);
  check("create ok", createdRes?.value?.sessionId?.startsWith("sess-") === true, JSON.stringify(createdRes));
  check("create 把 agentPreset 传给宿主", created[0]?.agentPreset === "creator", JSON.stringify(created[0]));
  check("create 回 agentPreset", createdRes?.value?.agentPreset === "creator", JSON.stringify(createdRes?.value));
  check(
    "create 把权限档位写进新会话",
    permissionApplied.length === 1 && permissionApplied[0].name === "workspace-write" &&
      permissionApplied[0].sessionId === createdRes?.value?.sessionId,
    JSON.stringify(permissionApplied),
  );

  // --- 3. session.history → steps ---
  const histId = "req-hist";
  await bridge.dispatch({
    id: histId,
    type: "session.history",
    ts: Date.now(),
    payload: { sessionId: createdRes.value.sessionId },
  });
  const hist = lastResult(relay.sent, histId);
  check("history 回 messages", Array.isArray(hist?.value?.messages) && hist.value.messages.length === 1, JSON.stringify(hist?.value?.messages));
  const steps = hist?.value?.steps;
  check("history 回 steps（2 条）", Array.isArray(steps) && steps.length === 2, JSON.stringify(steps));
  const s0 = steps?.[0];
  check("step0 字段", s0?.callId === "call_abc" && s0?.name === "bash" && s0?.arguments === '{"command":"ls -la"}', JSON.stringify(s0));
  check("step0 status=ok", s0?.status === "ok", JSON.stringify(s0));
  check("step0 resultText 文本拼接+占位符", s0?.resultText === "total 0\n[图片][文件]", JSON.stringify(s0?.resultText));
  check("step0 errorText 空串", s0?.errorText === "", JSON.stringify(s0?.errorText));
  check("step0 seq 取 tool/call 的 seq", s0?.seq === 2, JSON.stringify(s0?.seq));
  check("step0 turn/step", s0?.turn === 3 && s0?.step === 2, JSON.stringify(s0));
  check("step0 ts", s0?.ts === 1100, JSON.stringify(s0?.ts));
  const s1 = steps?.[1];
  check("step1 status=error", s1?.status === "error", JSON.stringify(s1));
  check("step1 errorText 取 error.reason", s1?.errorText === "没有匹配", JSON.stringify(s1?.errorText));
  check("step1 seq 取 tool/call 的 seq", s1?.seq === 4, JSON.stringify(s1?.seq));
  check("history 仍回 hasMore/oldestSeq", typeof hist?.value?.hasMore === "boolean" && Number.isSafeInteger(hist?.value?.oldestSeq), JSON.stringify(hist?.value));

  // --- 4. session/event 总闸 ---
  relay.sent.length = 0;
  const fakeSession = { id: "sess-live" };
  ctx.emit("session/event", fakeSession, {
    type: "tool/call",
    seq: 10,
    time: 2000,
    data: { turn: 1, step: 1, callId: "c1", name: "read", arguments: '{"path":"a"}' },
  });
  ctx.emit("session/event", fakeSession, {
    type: "tool/result",
    seq: 11,
    time: 2100,
    data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "ok" }] } },
  });
  // 2026-11-13：compaction/prune 的 **surface 替换副本**（surfaceOp:{op:'replace'}）
  // 只有 tool/result、没有配对的 tool/call；桌面端把它当 model-only（对话记录只认
  // surfaceOp==='append'）。不得桥接成 tool.result，否则手机端会冒出一条没有名字的
  // 步骤（callId 无 call 可查 → name='' → 兜底「工具」）。
  ctx.emit("session/event", fakeSession, {
    type: "tool/result",
    seq: 20,
    time: 2050,
    surfaceOp: { op: "replace", startSeq: 11, endSeq: 11 },
    sourceEventSeqs: [11],
    data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "pruned" }] } },
  });
  ctx.emit("session/event", fakeSession, {
    type: "system/message",
    seq: 12,
    time: 2200,
    data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "系统提示" }] } },
  });
  ctx.emit("session/event", fakeSession, {
    type: "developer/message",
    seq: 13,
    time: 2300,
    data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "开发者提示" }] } },
  });
  // 不认识的事件类型：不得抛错
  ctx.emit("session/event", fakeSession, { type: "weird/event", seq: 14, time: 2400, data: { foo: 1 } });
  ctx.emit("session/event", fakeSession, null);
  ctx.emit("session/event", null, null);

  const toolCalls = eventsOf(relay.sent, "tool.call");
  const toolResults = eventsOf(relay.sent, "tool.result");
  const sysMsgs = eventsOf(relay.sent, "system.message");
  check("tool.call 事件 1 条", toolCalls.length === 1, JSON.stringify(toolCalls));
  check("tool.call 字段", toolCalls[0]?.sessionId === "sess-live" && toolCalls[0]?.callId === "c1" && toolCalls[0]?.name === "read" && toolCalls[0]?.arguments === '{"path":"a"}' && toolCalls[0]?.ts === 2000, JSON.stringify(toolCalls[0]));
  check("tool.result 事件 1 条", toolResults.length === 1, JSON.stringify(toolResults));
  check("tool.result 字段", toolResults[0]?.callId === "c1" && toolResults[0]?.status === "ok" && toolResults[0]?.resultText === "ok" && toolResults[0]?.errorText === "", JSON.stringify(toolResults[0]));
  check("surface 替换副本不桥接 tool.result（也不改写已显示的结果）",
    toolResults.length === 1 && toolResults[0]?.resultText === "ok", JSON.stringify(toolResults));
  // v1.1.4：system/message 与 developer/message **不再桥接**（它们是宿主的
  // 系统提示词节点 / 工具注册表变更——提示词组装记录，不是对话内容，PC 聊天
  // 视图从不展示；手机端曾把它们显示成「系统消息」大段文本，用户反馈移除）。
  check("system.message 不再桥接（v1.1.4 移除）", sysMsgs.length === 0, JSON.stringify(sysMsgs));

  bridge.dispose();
}

// ===========================================================================
// 场景 2：宿主拒绝 preset → unsupported-agent-preset
// ===========================================================================
{
  const relay = makeRelay();
  const sessionController = {
    async create() {
      const e = new Error("Unknown agent preset: nope");
      e.code = "agent-preset/not-found";
      throw e;
    },
  };
  const ctx = makeCtx({ sessionController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();
  await bridge.dispatch({ id: "r1", type: "session.create", ts: Date.now(), payload: { agentPreset: "nope" } });
  const res = lastResult(relay.sent, "r1");
  check("宿主拒绝 preset → unsupported-agent-preset", res?.error?.code === "unsupported-agent-preset", JSON.stringify(res));
  bridge.dispose();
}

// ===========================================================================
// 场景 2b（v1.1.4）：session.create 的 cwd 归组到工作区
//
// PC 端「在工作区里新建」走 createInWorkspace → createNamed({workspaceId})，
// 会话挂到工作区下面；旧实现只传 cwd，宿主不 attach → PC 上显示「未分组」。
// 现在插件用 workspaceRegistry.resolveByPath(cwd) 反查：命中已注册工作区就
// 改传 workspaceId（自动归组），未命中/异常保持传 cwd（与 PC 普通目录一致）。
// ===========================================================================
{
  // 1) cwd 命中工作区 → create 收到 workspaceId（不带 cwd）
  {
    const relay = makeRelay();
    const createReqs = [];
    const sessionController = {
      async create(req) {
        createReqs.push(req);
        return { sessionId: "sess-ws1" };
      },
    };
    const workspaceRegistry = {
      async resolveByPath(path) {
        return path === "D:/proj" ? { id: "ws-1", path } : undefined;
      },
    };
    const ctx = makeCtx({ sessionController, workspaceRegistry });
    const bridge = makeBridge(ctx, relay);
    bridge.attach();
    await bridge.dispatch({ id: "ws-create1", type: "session.create", ts: Date.now(), payload: { cwd: "D:/proj" } });
    const res = lastResult(relay.sent, "ws-create1");
    check("归组：create 成功回 sessionId", res?.value?.sessionId === "sess-ws1", JSON.stringify(res));
    check("归组：命中工作区 → 传 workspaceId", createReqs[0]?.workspaceId === "ws-1", JSON.stringify(createReqs[0]));
    check("归组：命中工作区 → 不再传 cwd（互斥）", createReqs[0]?.cwd === undefined, JSON.stringify(createReqs[0]));
    bridge.dispose();
  }

  // 2) cwd 未命中任何工作区 → 保持传 cwd（= 未分组，与 PC 普通目录一致）
  {
    const relay = makeRelay();
    const createReqs = [];
    const sessionController = {
      async create(req) {
        createReqs.push(req);
        return { sessionId: "sess-ws2" };
      },
    };
    const workspaceRegistry = { async resolveByPath() { return undefined; } };
    const ctx = makeCtx({ sessionController, workspaceRegistry });
    const bridge = makeBridge(ctx, relay);
    bridge.attach();
    await bridge.dispatch({ id: "ws-create2", type: "session.create", ts: Date.now(), payload: { cwd: "D:/other" } });
    check("归组：未命中 → 仍传 cwd", createReqs[0]?.cwd === "D:/other" && createReqs[0]?.workspaceId === undefined, JSON.stringify(createReqs[0]));
    bridge.dispose();
  }

  // 3) 没有 workspaceRegistry 服务 → 保持传 cwd，不崩
  {
    const relay = makeRelay();
    const createReqs = [];
    const sessionController = {
      async create(req) {
        createReqs.push(req);
        return { sessionId: "sess-ws3" };
      },
    };
    const ctx = makeCtx({ sessionController });
    const bridge = makeBridge(ctx, relay);
    bridge.attach();
    await bridge.dispatch({ id: "ws-create3", type: "session.create", ts: Date.now(), payload: { cwd: "D:/x" } });
    const res = lastResult(relay.sent, "ws-create3");
    check("归组：无 registry 服务仍创建成功", res?.value?.sessionId === "sess-ws3", JSON.stringify(res));
    check("归组：无 registry → 传 cwd", createReqs[0]?.cwd === "D:/x", JSON.stringify(createReqs[0]));
    bridge.dispose();
  }

  // 4) resolveByPath 抛错（目录不存在等）→ 兜底传 cwd，不阻断创建
  {
    const relay = makeRelay();
    const createReqs = [];
    const sessionController = {
      async create(req) {
        createReqs.push(req);
        return { sessionId: "sess-ws4" };
      },
    };
    const workspaceRegistry = {
      async resolveByPath() { throw new Error("ENOENT: no such directory"); },
    };
    const ctx = makeCtx({ sessionController, workspaceRegistry });
    const bridge = makeBridge(ctx, relay);
    bridge.attach();
    await bridge.dispatch({ id: "ws-create4", type: "session.create", ts: Date.now(), payload: { cwd: "D:/gone" } });
    const res = lastResult(relay.sent, "ws-create4");
    check("归组：resolveByPath 抛错仍创建成功", res?.value?.sessionId === "sess-ws4", JSON.stringify(res));
    check("归组：resolveByPath 抛错 → 兜底传 cwd", createReqs[0]?.cwd === "D:/gone", JSON.stringify(createReqs[0]));
    bridge.dispose();
  }
}

// ===========================================================================
// 场景 2c（v1.1.4）：session.create 的**默认工作目录**（<home>/.dsh/remote）
//
// cwd 缺省 / undefined / 空串 / trim 后空串 → 解析为 <home>/.dsh/remote，
// 创建前递归建目录；**建目录失败直接回错**（不静默回退 process.cwd()）。
// 解析出的路径同样走 workspaceRegistry.resolveByPath 归组（已注册 → workspaceId，
// 未注册 → 传该 cwd；**不自动注册工作区**）。显式 cwd 行为不变（不自动建目录）。
// 全部用**临时目录 + 注入**隔离：不写真实用户 home、不留后台 job、跑完清理。
// ===========================================================================
{
  // --- 纯路径解析（导出 helper，无需任何 I/O）---
  {
    const home = join(tmpdir(), "dsh-verify-home");
    const expected = join(home, ".dsh", "remote");
    check("默认目录：<home>/.dsh/remote", defaultSessionCwd(home) === expected, defaultSessionCwd(home));
    check(
      "解析：缺省 → 默认目录",
      resolveSessionCwd(undefined, home).isDefault === true &&
        resolveSessionCwd(undefined, home).cwd === expected,
      JSON.stringify(resolveSessionCwd(undefined, home)),
    );
    check(
      "解析：undefined → 默认目录",
      resolveSessionCwd(undefined, home).isDefault === true &&
        resolveSessionCwd(undefined, home).cwd === expected,
      JSON.stringify(resolveSessionCwd(undefined, home)),
    );
    check(
      "解析：空串 → 默认目录",
      resolveSessionCwd("", home).isDefault === true && resolveSessionCwd("", home).cwd === expected,
      JSON.stringify(resolveSessionCwd("", home)),
    );
    check(
      "解析：trim 后空串 → 默认目录",
      resolveSessionCwd("   \t ", home).isDefault === true &&
        resolveSessionCwd("   \t ", home).cwd === expected,
      JSON.stringify(resolveSessionCwd("   \t ", home)),
    );
    check(
      "解析：显式 cwd 原样保留（非默认）",
      resolveSessionCwd("D:/proj", home).isDefault === false &&
        resolveSessionCwd("D:/proj", home).cwd === "D:/proj",
      JSON.stringify(resolveSessionCwd("D:/proj", home)),
    );
    check(
      "解析：显式 cwd 仍 trim（保持原行为）",
      resolveSessionCwd(" D:/proj ", home).cwd === "D:/proj",
      JSON.stringify(resolveSessionCwd(" D:/proj ", home)),
    );
    check(
      "解析：非字符串 → 默认目录",
      resolveSessionCwd(42, home).isDefault === true,
      JSON.stringify(resolveSessionCwd(42, home)),
    );
  }

  // --- 端到端：默认目录 / 归组 / 显式 cwd / mkdir 失败（临时 home 隔离）---
  const tempHome = await mkdtemp(join(tmpdir(), "dsh-verify-home-"));
  const defaultDir = join(tempHome, ".dsh", "remote");
  try {
    // 1) 缺省 cwd → 用默认目录，目录**已创建**，不再回退 process.cwd()
    {
      const relay = makeRelay();
      const createReqs = [];
      const sessionController = {
        async create(req) {
          createReqs.push(req);
          return { sessionId: "sess-def" };
        },
      };
      const ctx = makeCtx({ sessionController });
      // 注入真 mkdir（只作用于临时 home）
      const bridge = makeBridge(ctx, relay, {
        homeDir: tempHome,
        mkdir: (p) => fsMkdir(p, { recursive: true }),
      });
      bridge.attach();
      await bridge.dispatch({ id: "def-create", type: "session.create", ts: Date.now(), payload: {} });
      const res = lastResult(relay.sent, "def-create");
      check("缺省 cwd：创建成功回 sessionId", res?.value?.sessionId === "sess-def", JSON.stringify(res));
      check("缺省 cwd：传给宿主的是默认目录", createReqs[0]?.cwd === defaultDir, JSON.stringify(createReqs[0]));
      check("缺省 cwd：不回退 process.cwd()", createReqs[0]?.cwd !== process.cwd(), String(createReqs[0]?.cwd));
      const st = await stat(defaultDir).catch(() => null);
      check("缺省 cwd：默认目录已创建", st?.isDirectory() === true, defaultDir);
      bridge.dispose();
    }

    // 2) 空串 / trim 后空串 → 同样用默认目录
    {
      const relay = makeRelay();
      const createReqs = [];
      const sessionController = {
        async create(req) {
          createReqs.push(req);
          return { sessionId: "sess-empty" };
        },
      };
      const ctx = makeCtx({ sessionController });
      const bridge = makeBridge(ctx, relay, {
        homeDir: tempHome,
        mkdir: (p) => fsMkdir(p, { recursive: true }),
      });
      bridge.attach();
      await bridge.dispatch({ id: "empty-create", type: "session.create", ts: Date.now(), payload: { cwd: "" } });
      await bridge.dispatch({ id: "blank-create", type: "session.create", ts: Date.now(), payload: { cwd: "  " } });
      check("空串 cwd：用默认目录", createReqs[0]?.cwd === defaultDir, JSON.stringify(createReqs[0]));
      check("trim 后空串 cwd：用默认目录", createReqs[1]?.cwd === defaultDir, JSON.stringify(createReqs[1]));
      bridge.dispose();
    }

    // 3) 默认目录**已注册为工作区** → 传 workspaceId（且不自动注册工作区）
    {
      const relay = makeRelay();
      const createReqs = [];
      const registryCalls = [];
      const sessionController = {
        async create(req) {
          createReqs.push(req);
          return { sessionId: "sess-wsdef" };
        },
      };
      const workspaceRegistry = {
        async resolveByPath(p) {
          registryCalls.push("resolveByPath:" + p);
          return p === defaultDir ? { id: "ws-default", path: p } : undefined;
        },
        async registerWorkspace() {
          registryCalls.push("registerWorkspace");
          return { id: "ws-new" };
        },
      };
      const ctx = makeCtx({ sessionController, workspaceRegistry });
      const bridge = makeBridge(ctx, relay, {
        homeDir: tempHome,
        mkdir: (p) => fsMkdir(p, { recursive: true }),
      });
      bridge.attach();
      await bridge.dispatch({ id: "wsdef-create", type: "session.create", ts: Date.now(), payload: {} });
      const res = lastResult(relay.sent, "wsdef-create");
      check("默认目录已注册：创建成功", res?.value?.sessionId === "sess-wsdef", JSON.stringify(res));
      check("默认目录已注册：传 workspaceId", createReqs[0]?.workspaceId === "ws-default", JSON.stringify(createReqs[0]));
      check("默认目录已注册：不传 cwd（互斥）", createReqs[0]?.cwd === undefined, JSON.stringify(createReqs[0]));
      check(
        "默认目录已注册：**不自动注册工作区**",
        registryCalls.every((c) => c.startsWith("resolveByPath:")),
        JSON.stringify(registryCalls),
      );
      bridge.dispose();
    }

    // 4) 显式 cwd：不自动建目录，行为不变（照旧传 cwd / 照旧归组）
    {
      const relay = makeRelay();
      const createReqs = [];
      const mkdirCalls = [];
      const sessionController = {
        async create(req) {
          createReqs.push(req);
          return { sessionId: "sess-explicit" };
        },
      };
      const ctx = makeCtx({ sessionController });
      const bridge = makeBridge(ctx, relay, {
        homeDir: tempHome,
        mkdir: async (p) => {
          mkdirCalls.push(p);
        },
      });
      bridge.attach();
      await bridge.dispatch({ id: "exp-create", type: "session.create", ts: Date.now(), payload: { cwd: "D:/proj" } });
      check("显式 cwd：创建成功", lastResult(relay.sent, "exp-create")?.value?.sessionId === "sess-explicit", JSON.stringify(lastResult(relay.sent, "exp-create")));
      check("显式 cwd：原样传给宿主", createReqs[0]?.cwd === "D:/proj", JSON.stringify(createReqs[0]));
      check("显式 cwd：不自动建目录", mkdirCalls.length === 0, JSON.stringify(mkdirCalls));
      bridge.dispose();
    }

    // 5) 建目录失败 → **不调用 sc.create**，回 error（不静默回退 process.cwd()）
    {
      const relay = makeRelay();
      const createReqs = [];
      const sessionController = {
        async create(req) {
          createReqs.push(req);
          return { sessionId: "sess-never" };
        },
      };
      const ctx = makeCtx({ sessionController });
      const bridge = makeBridge(ctx, relay, {
        homeDir: tempHome,
        mkdir: async () => {
          throw new Error("EACCES: permission denied, mkdir");
        },
      });
      bridge.attach();
      await bridge.dispatch({ id: "fail-create", type: "session.create", ts: Date.now(), payload: {} });
      const res = lastResult(relay.sent, "fail-create");
      check("建目录失败：回 error", res?.error?.code === "session-create-failed" && typeof res?.error?.message === "string", JSON.stringify(res));
      check("建目录失败：不调用 sc.create", createReqs.length === 0, JSON.stringify(createReqs));
      bridge.dispose();
    }
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
}

// ===========================================================================
// 场景 3：降级——宿主没有 agentPresets / permissionPresets 服务
// ===========================================================================
{
  const relay = makeRelay();
  const created = [];
  const sessionController = {
    async create(req) {
      created.push(req);
      return { sessionId: "sess-x" };
    },
    async resolveAgent() {
      return { agent: { session: { id: "sess-x" } } };
    },
  };
  const ctx = makeCtx({ sessionController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  await bridge.dispatch({ id: "c1", type: "session.capabilities", ts: Date.now(), payload: {} });
  const caps = lastResult(relay.sent, "c1");
  check("无服务 → presets 空数组", Array.isArray(caps?.value?.presets) && caps.value.presets.length === 0, JSON.stringify(caps));
  check("无服务 → permissions 空数组", Array.isArray(caps?.value?.permissions) && caps.value.permissions.length === 0, JSON.stringify(caps));
  check("无服务 → 默认值空串", caps?.value?.defaultPreset === "" && caps?.value?.defaultPermission === "", JSON.stringify(caps?.value));

  await bridge.dispatch({ id: "c2", type: "session.create", ts: Date.now(), payload: { agentPreset: "std", permission: "read-only" } });
  const createdRes = lastResult(relay.sent, "c2");
  check("无权限服务 → 创建照常成功", createdRes?.value?.sessionId === "sess-x", JSON.stringify(createdRes));
  check("无权限服务 → 只 warn 不阻断", logs.some((l) => l.startsWith("warn") && l.includes("permission")), logs.join(" | "));
  bridge.dispose();
}

// ===========================================================================
// 纯函数：mapHistorySteps / mapPermissionOptions
// ===========================================================================
{
  const steps = mapHistorySteps([
    { event: { type: "tool/result", seq: 7, time: 5, data: { turn: 1, step: 1, message: { toolCallId: "only-result", content: [{ type: "text", text: "r" }] } } } },
    { event: { type: "assistant/message", seq: 8, data: {} } },
    { event: { type: "tool/call", seq: 9, time: 6, data: { turn: 1, step: 2, callId: "only-call", name: "bash", arguments: "{}" } } },
  ]);
  check("mapHistorySteps：只有 result 时 status=ok、seq=result 的 seq", steps[0]?.status === "ok" && steps[0]?.seq === 7, JSON.stringify(steps[0]));
  check("mapHistorySteps：只有 call 时 status=running", steps[1]?.status === "running" && steps[1]?.seq === 9, JSON.stringify(steps[1]));
  check("mapHistorySteps：忽略非工具事件", steps.length === 2, JSON.stringify(steps));

  // 2026-11-13：compaction/prune 会 append 一条 surfaceOp:{op:'replace'} 的 tool/result
  // （模型面替换副本，只有结果没有 call）。它不得成为步骤——否则 name 恒为空，
  // 手机端显示兜底「工具」，且 seq 落在日志尾部（错位并与老页里的同名步骤重复）。
  const prunedSteps = mapHistorySteps([
    { event: { type: "tool/call", seq: 30, time: 1, data: { turn: 1, step: 1, callId: "c-keep", name: "read", arguments: "{}" } } },
    { event: { type: "tool/result", seq: 31, time: 2, surfaceOp: "append", sourceEventSeqs: [30], data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "c-keep", content: [{ type: "text", text: "full-output" }] } } } },
    { event: { type: "tool/result", seq: 90, time: 3, surfaceOp: { op: "replace", startSeq: 31, endSeq: 31 }, sourceEventSeqs: [31], data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "c-keep", content: [{ type: "text", text: "pruned" }] } } } },
    { event: { type: "tool/result", seq: 120, time: 4, surfaceOp: { op: "replace", startSeq: 40, endSeq: 40 }, sourceEventSeqs: [40], data: { turn: 1, step: 9, message: { role: "tool", toolCallId: "c-gone", content: [{ type: "text", text: "pruned-only" }] } } } },
  ]);
  check("mapHistorySteps：surface 替换副本不产生步骤（含 call 不在页内的孤儿副本）", prunedSteps.length === 1, JSON.stringify(prunedSteps));
  check("mapHistorySteps：prune 后保留原步骤的名字/结果（不被剪枝副本改写）",
    prunedSteps[0]?.name === "read" && prunedSteps[0]?.status === "ok" && prunedSteps[0]?.resultText === "full-output",
    JSON.stringify(prunedSteps[0]));
  check("mapHistorySteps：任何步骤都不带空名字（手机端不会退化成「工具」）",
    prunedSteps.every((s) => typeof s.name === "string" && s.name.length > 0), JSON.stringify(prunedSteps));

  const perm = mapPermissionOptions({ options: [{ value: "custom" }, { id: "a", name: "A" }], defaultPreset: "a" });
  check("mapPermissionOptions：跳过 custom、接受 id 字段", perm.permissions.length === 1 && perm.permissions[0].id === "a", JSON.stringify(perm));
  check("mapPermissionOptions：默认值", perm.defaultPermission === "a", JSON.stringify(perm));
}

// ===========================================================================
// 场景 4（v1.0.7）：真实归档 —— list 补 archived / archive / unarchive / 广播
// ===========================================================================
{
  const relay = makeRelay();
  const archived = new Set(["sess-old"]);
  const archiveCalls = [];
  const unarchiveCalls = [];
  const workspaceRegistry = {
    get archivedSessionIds() {
      return [...archived];
    },
    async archiveSession(sessionId, options) {
      archiveCalls.push({ sessionId, options });
      if (sessionId === "sess-busy") {
        const e = new Error("session is active");
        e.code = "workspace/active-session";
        throw e;
      }
      archived.add(sessionId);
    },
    async unarchiveSession(sessionId) {
      unarchiveCalls.push(sessionId);
      archived.delete(sessionId);
    },
  };
  const sessionController = {
    async list() {
      return {
        items: [
          { sessionId: "sess-old", cwd: "D:/x", running: false, updatedAt: 1 },
          { sessionId: "sess-new", cwd: "D:/x", running: true, updatedAt: 2 },
        ],
      };
    },
  };
  const ctx = makeCtx({ sessionController, workspaceRegistry });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  // list：archived 来自注册表（**首屏即带**：归档早于插件启动、没有任何
  // domain/changed 事件发生，也必须在首次 list 里就带 archived=true）
  check("list 前没有任何 session.archives 广播", eventsOf(relay.sent, "session.archives").length === 0, JSON.stringify(relay.sent));
  await bridge.dispatch({ id: "a-list", type: "session.list", ts: Date.now(), payload: {} });
  const list = lastResult(relay.sent, "a-list");
  const oldRow = list?.value?.sessions?.find((s) => s.sessionId === "sess-old");
  const newRow = list?.value?.sessions?.find((s) => s.sessionId === "sess-new");
  check("list：已归档会话带 archived=true（首屏即带）", oldRow?.archived === true, JSON.stringify(oldRow));
  check("list：未归档会话带 archived=false", newRow?.archived === false, JSON.stringify(newRow));
  check("list：已归档会话仍在列表里（不隐藏）", list?.value?.sessions?.some((s) => s.sessionId === "sess-old") === true, JSON.stringify(list?.value?.sessions?.map((s) => s.sessionId)));

  // capabilities：archiveSupported
  await bridge.dispatch({ id: "a-caps", type: "session.capabilities", ts: Date.now(), payload: {} });
  const caps = lastResult(relay.sent, "a-caps");
  check("capabilities：archiveSupported=true", caps?.value?.archiveSupported === true, JSON.stringify(caps?.value));

  // archive
  await bridge.dispatch({ id: "a-arch", type: "session.archive", ts: Date.now(), payload: { sessionId: "sess-new" } });
  const arch = lastResult(relay.sent, "a-arch");
  check("archive：回 {sessionId,archived:true}", arch?.value?.sessionId === "sess-new" && arch?.value?.archived === true, JSON.stringify(arch));
  check("archive：调 workspaceRegistry.archiveSession(sid,{stopActivity:false})", archiveCalls[0]?.sessionId === "sess-new" && archiveCalls[0]?.options?.stopActivity === false, JSON.stringify(archiveCalls[0]));

  // archive：stopActivity 透传
  await bridge.dispatch({ id: "a-arch2", type: "session.archive", ts: Date.now(), payload: { sessionId: "sess-new", stopActivity: true } });
  check("archive：stopActivity=true 透传", archiveCalls[1]?.options?.stopActivity === true, JSON.stringify(archiveCalls[1]));

  // 宿主错误原样回传
  await bridge.dispatch({ id: "a-busy", type: "session.archive", ts: Date.now(), payload: { sessionId: "sess-busy" } });
  const busy = lastResult(relay.sent, "a-busy");
  check("archive：宿主错误原样回传（code+message）", busy?.error?.code === "workspace/active-session" && busy?.error?.message === "session is active", JSON.stringify(busy));

  // unarchive
  await bridge.dispatch({ id: "a-un", type: "session.unarchive", ts: Date.now(), payload: { sessionId: "sess-old" } });
  const un = lastResult(relay.sent, "a-un");
  check("unarchive：回 {sessionId,archived:false}", un?.value?.sessionId === "sess-old" && un?.value?.archived === false, JSON.stringify(un));
  check("unarchive：调 workspaceRegistry.unarchiveSession(sid)", unarchiveCalls[0] === "sess-old", JSON.stringify(unarchiveCalls));

  // domain/changed → 广播归档全集
  relay.sent.length = 0;
  ctx.emit("domain/changed", { domain: "workspace", table: "", key: "", operation: "put", value: {} });
  const archives = eventsOf(relay.sent, "session.archives");
  check("domain/changed(workspace,'',put) → 广播 session.archives", archives.length === 1, JSON.stringify(archives));
  check("session.archives 带全集 archivedSessionIds", Array.isArray(archives[0]?.archivedSessionIds) && archives[0].archivedSessionIds.includes("sess-new"), JSON.stringify(archives[0]));

  // 其它 domain/table/operation 不触发
  relay.sent.length = 0;
  ctx.emit("domain/changed", { domain: "other", table: "", operation: "put" });
  ctx.emit("domain/changed", { domain: "workspace", table: "x", operation: "put" });
  ctx.emit("domain/changed", { domain: "workspace", table: "", operation: "deleted" });
  check("非 workspace/''/put 的 domain/changed 不广播", eventsOf(relay.sent, "session.archives").length === 0, JSON.stringify(relay.sent));

  bridge.dispose();
}

// ===========================================================================
// 场景 5（v1.0.7）：没有 Workspace 注册表 → archiveSupported=false + 归档不可用
// ===========================================================================
{
  const relay = makeRelay();
  const sessionController = { async list() { return { items: [{ sessionId: "s1" }] }; } };
  const ctx = makeCtx({ sessionController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  await bridge.dispatch({ id: "n-caps", type: "session.capabilities", ts: Date.now(), payload: {} });
  const caps = lastResult(relay.sent, "n-caps");
  check("无注册表 → archiveSupported=false", caps?.value?.archiveSupported === false, JSON.stringify(caps?.value));

  await bridge.dispatch({ id: "n-list", type: "session.list", ts: Date.now(), payload: {} });
  const list = lastResult(relay.sent, "n-list");
  check("无注册表 → list 不产出 archived 字段", list?.value?.sessions?.[0] !== undefined && !("archived" in list.value.sessions[0]), JSON.stringify(list?.value?.sessions?.[0]));

  await bridge.dispatch({ id: "n-arch", type: "session.archive", ts: Date.now(), payload: { sessionId: "s1" } });
  const arch = lastResult(relay.sent, "n-arch");
  check("无注册表 → archive 回 service-unavailable", arch?.error?.code === "service-unavailable", JSON.stringify(arch));
  bridge.dispose();
}

// ===========================================================================
// 场景 6（v1.0.7）：模型 —— capabilities models + create 带 model
// ===========================================================================
{
  const relay = makeRelay();
  const selected = [];
  let selectModelFails = false;
  const catalog = {
    default: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "high" },
    groups: [
      {
        id: "deepseek",
        name: "DeepSeek",
        models: [
          { id: "deepseek-chat", name: "DeepSeek Chat", description: "通用", reasoning: { efforts: [{ id: "high" }], defaultEffort: "high" } },
          { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
        ],
      },
      { id: "zai", name: "ZAI", models: [{ id: "glm-4.6", name: "GLM 4.6" }] },
    ],
    failures: [],
  };
  const sessionController = {
    async create() {
      return { sessionId: "sess-m" };
    },
    async modelCatalog() {
      return catalog;
    },
    async selectModel(req) {
      selected.push(req);
      if (selectModelFails) {
        const e = new Error("model not available");
        e.code = "session/model-unavailable";
        throw e;
      }
      return { selected: { provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort } };
    },
  };
  const ctx = makeCtx({ sessionController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  // capabilities：models 拍平
  await bridge.dispatch({ id: "m-caps", type: "session.capabilities", ts: Date.now(), payload: {} });
  const caps = lastResult(relay.sent, "m-caps");
  const models = caps?.value?.models;
  check("capabilities：models 拍平 groups", Array.isArray(models) && models.length === 3, JSON.stringify(models));
  check("ModelOption.id = provider/model", models?.[0]?.id === "deepseek/deepseek-chat", JSON.stringify(models?.[0]));
  check("ModelOption.provider/model 分列", models?.[0]?.provider === "deepseek" && models?.[0]?.model === "deepseek-chat", JSON.stringify(models?.[0]));
  check("ModelOption.name/description", models?.[0]?.name === "DeepSeek Chat" && models?.[0]?.description === "通用", JSON.stringify(models?.[0]));
  check("ModelOption.reasoningEffort 取 reasoning.defaultEffort", models?.[0]?.reasoningEffort === "high", JSON.stringify(models?.[0]));
  check("无 reasoning 的模型不带 reasoningEffort", models?.[1]?.reasoningEffort === undefined, JSON.stringify(models?.[1]));
  check("capabilities：defaultModelId 由 catalog.default 生成", caps?.value?.defaultModelId === "deepseek/deepseek-chat", JSON.stringify(caps?.value?.defaultModelId));

  // create 带 model → selectModel
  await bridge.dispatch({
    id: "m-create",
    type: "session.create",
    ts: Date.now(),
    payload: { model: { provider: "zai", model: "glm-4.6", reasoningEffort: "max" } },
  });
  const created = lastResult(relay.sent, "m-create");
  check("create：回 sessionId", created?.value?.sessionId === "sess-m", JSON.stringify(created));
  check("create：调 selectModel({sessionId,provider,model,reasoningEffort})", selected[0]?.sessionId === "sess-m" && selected[0]?.provider === "zai" && selected[0]?.model === "glm-4.6" && selected[0]?.reasoningEffort === "max", JSON.stringify(selected[0]));
  check("create：回 model=归一化后的 selection", created?.value?.model?.provider === "zai" && created?.value?.model?.model === "glm-4.6", JSON.stringify(created?.value?.model));

  // selectModel 失败：仍回 sessionId + modelError（**绝不能回 error**）
  selectModelFails = true;
  await bridge.dispatch({
    id: "m-fail",
    type: "session.create",
    ts: Date.now(),
    payload: { model: { provider: "deepseek", model: "nope" } },
  });
  const failed = lastResult(relay.sent, "m-fail");
  check("selectModel 失败：仍回 ok + sessionId（手机不得重复创建）", failed?.value?.sessionId === "sess-m" && failed?.error === undefined, JSON.stringify(failed));
  check("selectModel 失败：附 modelError", typeof failed?.value?.modelError === "string" && failed.value.modelError.includes("model not available"), JSON.stringify(failed?.value?.modelError));

  bridge.dispose();
}

// ===========================================================================
// 场景 7（v1.0.7）：思考 —— reasoning-delta 事件 + 历史 reasoning 消息
// ===========================================================================
{
  const relay = makeRelay();
  const events = [
    {
      type: "assistant/message",
      seq: 20,
      time: 3000,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: "reasoning", text: "先想想…" },
            { type: "text", text: "结论如下" },
          ],
        },
      },
    },
    {
      type: "assistant/message",
      seq: 21,
      time: 3100,
      surfaceOp: "append",
      data: { turn: 1, step: 2, message: { content: [{ type: "reasoning", text: "只有思考" }] } },
    },
  ];
  const sessionController = {
    async inspect() {
      return { events };
    },
    async page() {
      return { records: events.map((e) => ({ event: e })), hasMore: false };
    },
  };
  const ctx = makeCtx({ sessionController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  // history：reasoning 独立成条，排在正文之前
  await bridge.dispatch({ id: "r-hist", type: "session.history", ts: Date.now(), payload: { sessionId: "sess-r" } });
  const hist = lastResult(relay.sent, "r-hist");
  const messages = hist?.value?.messages ?? [];
  check("history：reasoning 独立成条且排在正文之前", messages.length === 3 && messages[0]?.role === "reasoning" && messages[1]?.role === "assistant", JSON.stringify(messages));
  check("history：reasoning id = sessionId:seq:reasoning", messages[0]?.id === "sess-r:20:reasoning", JSON.stringify(messages[0]));
  check("history：reasoning 与正文同 seq/ts", messages[0]?.seq === 20 && messages[0]?.ts === 3000 && messages[1]?.seq === 20 && messages[1]?.ts === 3000, JSON.stringify(messages.slice(0, 2)));
  check("history：正文不含思考文本", messages[1]?.text === "结论如下", JSON.stringify(messages[1]));
  check("history：只有思考块也产出 reasoning 消息", messages[2]?.role === "reasoning" && messages[2]?.text === "只有思考", JSON.stringify(messages[2]));

  // live：reasoning-delta → assistant.reasoningDelta；text-delta 仍走 assistant.delta
  relay.sent.length = 0;
  const liveSession = { id: "sess-r" };
  ctx.emit("agent/assistant-stream", {
    agent: { session: { id: liveSession.id } },
    frame: { type: "chunk", chunk: { type: "reasoning-delta", text: "思考中…" } },
  });
  ctx.emit("agent/assistant-stream", {
    agent: { session: { id: liveSession.id } },
    frame: { type: "chunk", chunk: { type: "text-delta", text: "正文" } },
  });
  // 结束 turn → 两个缓冲分别冲刷
  ctx.emit("agent/status", { agent: { session: { id: liveSession.id } }, status: "idle" });
  const reasoningEvents = eventsOf(relay.sent, "assistant.reasoningDelta");
  const textEvents = eventsOf(relay.sent, "assistant.delta");
  check("live：reasoning-delta → assistant.reasoningDelta", reasoningEvents.length === 1 && reasoningEvents[0]?.text === "思考中…" && reasoningEvents[0]?.sessionId === "sess-r", JSON.stringify(reasoningEvents));
  check("live：text-delta 仍走 assistant.delta（分流）", textEvents.length === 1 && textEvents[0]?.text === "正文", JSON.stringify(textEvents));
  check("live：思考不进 assistant.delta", !eventsOf(relay.sent, "assistant.delta").some((d) => (d.text ?? "").includes("思考中")), JSON.stringify(textEvents));

  bridge.dispose();
}

// ===========================================================================
// 场景 7b（v1.1.x）：流式增量的**跨类型全局顺序**
//
// 缺陷：正文与思考原先各有一个 125ms 缓冲，idle/error 固定「先正文后思考」冲刷
// → 宿主给 reasoning→text 时，wire 变成 text→reasoning，手机端按到达顺序渲染，
// 与冷启动历史「思考在前」对不上（用户看到正文跑到思考前面）。
// 修法：每个 session 一条统一保序队列（只合并相邻同类块），idle/error 先统一冲刷。
// ===========================================================================
{
  const relay = makeRelay();
  const ctx = makeCtx({});
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  const SID = "sess-order";
  /** 出站事件的**全局**顺序（topic 序列，跨类型混排）。 */
  const topicOrder = () => relay.sent.filter((m) => m.type === "event").map((m) => m.payload?.topic);
  /** 出站**流式**事件按顺序的文本负载（不含 turn.end 等非流式事件）。 */
  const textOrder = () =>
    relay.sent
      .filter(
        (m) =>
          m.type === "event" &&
          (m.payload?.topic === "assistant.delta" ||
            m.payload?.topic === "assistant.reasoningDelta"),
      )
      .map((m) => m.payload?.data?.text);
  /** 推一个流式 chunk。 */
  const push = (kind, text) =>
    ctx.emit("agent/assistant-stream", {
      agent: { session: { id: SID } },
      frame: { type: "chunk", chunk: { type: kind, text } },
    });

  // --- ① 定时器冲刷（不等 idle）：跨类型顺序必须与原始 chunk 顺序一致 ---
  relay.sent.length = 0;
  push("reasoning-delta", "R1");
  push("text-delta", "T1");
  push("reasoning-delta", "R2");
  push("text-delta", "T2");
  push("text-delta", "T3"); // 与 T2 相邻同类 → 合并成一块
  push("reasoning-delta", "R3");
  await new Promise((r) => setTimeout(r, 300));
  check(
    "流式顺序（定时器冲刷）：topic 序列按原始 chunk 顺序",
    JSON.stringify(topicOrder()) ===
      JSON.stringify([
        "assistant.reasoningDelta",
        "assistant.delta",
        "assistant.reasoningDelta",
        "assistant.delta",
        "assistant.reasoningDelta",
      ]),
    JSON.stringify(topicOrder()),
  );
  check(
    "流式顺序（定时器冲刷）：文本序列按原始 chunk 顺序",
    JSON.stringify(textOrder()) === JSON.stringify(["R1", "T1", "R2", "T2T3", "R3"]),
    JSON.stringify(textOrder()),
  );
  check(
    "流式顺序（定时器冲刷）：相邻同类块合并、异类不合并",
    topicOrder().length === 5 &&
      relay.sent
        .filter((m) => m.type === "event")
        .every((m) => m.payload?.data?.text !== "T2" && m.payload?.data?.text !== "T3"),
    JSON.stringify(textOrder()),
  );

  // --- ② idle：先统一冲刷（保序），再发 turn.end ---
  relay.sent.length = 0;
  push("reasoning-delta", "R1");
  push("text-delta", "T1");
  ctx.emit("agent/status", { agent: { session: { id: SID } }, status: "idle" });
  const idleOrder = topicOrder();
  check(
    "流式顺序（idle 冲刷）：reasoning 在 text 之前（跨 topic 全局顺序）",
    idleOrder[0] === "assistant.reasoningDelta" && idleOrder[1] === "assistant.delta",
    JSON.stringify(idleOrder),
  );
  check(
    "流式顺序（idle 冲刷）：turn.end 是最后一条",
    idleOrder.length === 3 && idleOrder[idleOrder.length - 1] === "turn.end",
    JSON.stringify(idleOrder),
  );
  check(
    "流式顺序（idle 冲刷）：turn.end 之前已冲刷完正文与思考",
    JSON.stringify(textOrder()) === JSON.stringify(["R1", "T1"]),
    JSON.stringify(textOrder()),
  );

  // --- ③ error：同 idle 口径（先统一冲刷保序，再 turn.end） ---
  relay.sent.length = 0;
  push("reasoning-delta", "R1");
  push("text-delta", "T1");
  ctx.emit("agent/error", { agent: { session: { id: SID } }, error: { message: "boom" } });
  const errOrder = topicOrder();
  check(
    "流式顺序（error 冲刷）：reasoning 在 text 之前且 turn.end 最后",
    errOrder[0] === "assistant.reasoningDelta" &&
      errOrder[1] === "assistant.delta" &&
      errOrder[errOrder.length - 1] === "turn.end",
    JSON.stringify(errOrder),
  );
  const errEnd = eventsOf(relay.sent, "turn.end")[0];
  check("流式顺序（error 冲刷）：turn.end 带 status=error", errEnd?.status === "error", JSON.stringify(errEnd));

  // --- ④ 内存上限：正文 + 思考**合计**有界（统一队列，不是各 64KiB） ---
  relay.sent.length = 0;
  const bigR = "r".repeat(40_000);
  const bigT = "t".repeat(40_000);
  push("reasoning-delta", bigR);
  push("text-delta", bigT);
  ctx.emit("agent/status", { agent: { session: { id: SID } }, status: "idle" });
  const bigTexts = textOrder();
  check(
    "流式缓冲：正文+思考合计 ≤64KiB（统一上限，不各自一份）",
    bigTexts.join("").length <= 65_536,
    String(bigTexts.join("").length),
  );
  check(
    "流式缓冲：超限时丢最旧的、保留最新的（且顺序不变）",
    bigTexts.length === 2 &&
      bigTexts[0]?.length === 25_536 &&
      bigTexts[0]?.startsWith("r") &&
      bigTexts[1] === bigT,
    JSON.stringify(bigTexts.map((t) => t.length)),
  );

  // --- ⑤ assistant 流 end：后续事件不得越过仍在缓冲里的正文 ---
  relay.sent.length = 0;
  push("text-delta", "T-before-end");
  ctx.emit("agent/assistant-stream", {
    agent: { session: { id: SID } },
    frame: { type: "end", attemptId: "attempt-order", turn: 1, step: 1, index: 0, outcome: { seq: 30, messageId: "m-order" } },
  });
  check(
    "流式顺序（assistant end）：立即冲刷待发正文",
    JSON.stringify(topicOrder()) === JSON.stringify(["assistant.delta"]),
    JSON.stringify(topicOrder()),
  );

  // --- ⑥ 即时工具事件：先冲刷之前的文本，再发 tool.call ---
  relay.sent.length = 0;
  push("text-delta", "T-before-tool");
  ctx.emit("session/event", { id: SID }, {
    type: "tool/call",
    seq: 31,
    time: 4000,
    data: { turn: 1, step: 2, callId: "call-order", name: "read", arguments: "{}" },
  });
  const toolOrder = topicOrder();
  check(
    "流式顺序（tool.call）：正文先于工具事件，不越过缓冲",
    toolOrder.length === 2 && toolOrder[0] === "assistant.delta" && toolOrder[1] === "tool.call",
    JSON.stringify(toolOrder),
  );

  // --- ⑦ dispose：定时器与队列都清掉，之后不得再出站 ---
  relay.sent.length = 0;
  push("reasoning-delta", "RX");
  push("text-delta", "TX");
  bridge.dispose();
  await new Promise((r) => setTimeout(r, 300));
  check(
    "dispose：待发块不再冲刷（无出站）",
    relay.sent.filter((m) => m.type === "event").length === 0,
    JSON.stringify(relay.sent),
  );
  // dispose 后再来的 chunk 也不得产生任何出站
  push("reasoning-delta", "RY");
  push("text-delta", "TY");
  ctx.emit("agent/status", { agent: { session: { id: SID } }, status: "idle" });
  await new Promise((r) => setTimeout(r, 50));
  check(
    "dispose：之后不再产生任何出站",
    relay.sent.filter((m) => m.type === "event").length === 0,
    JSON.stringify(relay.sent),
  );
}

// ===========================================================================
// 纯函数：mapModelCatalog / normalizeModelSelection / mapHistoryMessages
// ===========================================================================
{
  const cat = mapModelCatalog({
    default: { provider: "p", model: "m" },
    groups: [{ id: "p", name: "P", models: [{ id: "m", name: "M", reasoning: { defaultEffort: "low" } }] }],
  });
  check("mapModelCatalog：id=provider/model", cat.models[0]?.id === "p/m", JSON.stringify(cat.models[0]));
  check("mapModelCatalog：defaultModelId", cat.defaultModelId === "p/m", JSON.stringify(cat.defaultModelId));
  check("mapModelCatalog：空目录", mapModelCatalog({}).models.length === 0 && mapModelCatalog({}).defaultModelId === "", JSON.stringify(mapModelCatalog({})));
  check("mapModelCatalog：非法输入不抛", mapModelCatalog(null).models.length === 0, "null");

  check("normalizeModelSelection：正常", JSON.stringify(normalizeModelSelection({ provider: "a", model: "b", reasoningEffort: "high" })) === JSON.stringify({ provider: "a", model: "b", reasoningEffort: "high" }), JSON.stringify(normalizeModelSelection({ provider: "a", model: "b" })));
  check("normalizeModelSelection：缺字段回 null", normalizeModelSelection({ provider: "a" }) === null && normalizeModelSelection(null) === null, "null");
  check("normalizeModelSelection：不从 id 反拆", normalizeModelSelection({ id: "a/b" }) === null, "null");

  check("reasoningText：只取 reasoning 块", reasoningText([{ type: "reasoning", text: "a" }, { type: "text", text: "b" }]) === "a", reasoningText([{ type: "reasoning", text: "a" }]));
  check("contentText 不含 reasoning", contentText([{ type: "reasoning", text: "a" }, { type: "text", text: "b" }]) === "b", contentText([{ type: "reasoning", text: "a" }]));

  const msgs = mapHistoryMessages("s", {
    event: { type: "assistant/message", seq: 3, time: 9, surfaceOp: "append", data: { message: { content: [{ type: "reasoning", text: "r" }, { type: "text", text: "t" }] } } },
  });
  check("mapHistoryMessages：两条（reasoning 在前）", msgs.length === 2 && msgs[0].role === "reasoning" && msgs[1].role === "assistant", JSON.stringify(msgs));
  check("mapHistoryMessages：非对话事件回空数组", mapHistoryMessages("s", { event: { type: "tool/call", seq: 1 } }).length === 0, "[]");
}

// ===========================================================================
// 场景 8（v1.0.8）：思考强度目录 + 会话中切换模型
// ===========================================================================
{
  const relay = makeRelay();
  const selected = [];
  let selectFails = false;
  const catalog = {
    default: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "high" },
    groups: [
      {
        id: "deepseek",
        name: "DeepSeek",
        models: [
          {
            id: "deepseek-chat",
            name: "DeepSeek Chat",
            description: "通用",
            reasoning: {
              efforts: [
                { id: "minimal", name: "最少" },
                { id: "low", name: "低", description: "更快" },
                { id: "high", name: "高" },
              ],
              defaultEffort: "high",
            },
          },
          { id: "deepseek-plain", name: "Plain" }, // 无 reasoning → 不产出 efforts
        ],
      },
    ],
  };
  const sessionController = {
    async modelCatalog() {
      return catalog;
    },
    async selectModel(req) {
      selected.push(req);
      if (selectFails) {
        const e = new Error("model is not available");
        e.code = "session/model-unavailable";
        throw e;
      }
      return { selected: { provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort } };
    },
  };
  const ctx = makeCtx({ sessionController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  // capabilities：efforts 目录
  await bridge.dispatch({ id: "v-caps", type: "session.capabilities", ts: Date.now(), payload: {} });
  const caps = lastResult(relay.sent, "v-caps");
  const opt = caps?.value?.models?.[0];
  check("capabilities：ModelOption.efforts 拍平 reasoning.efforts", Array.isArray(opt?.efforts) && opt.efforts.length === 3, JSON.stringify(opt));
  check("efforts 字段：id/name/description", opt?.efforts?.[1]?.id === "low" && opt?.efforts?.[1]?.name === "低" && opt?.efforts?.[1]?.description === "更快", JSON.stringify(opt?.efforts?.[1]));
  check("efforts：name 回退 id", opt?.efforts?.[0]?.name === "最少" && opt?.efforts?.[0]?.description === "", JSON.stringify(opt?.efforts?.[0]));
  check("无 reasoning 的模型不产出 efforts", caps?.value?.models?.[1]?.efforts === undefined, JSON.stringify(caps?.value?.models?.[1]));
  check("capabilities：reasoningEffort 仍取 defaultEffort", opt?.reasoningEffort === "high", JSON.stringify(opt?.reasoningEffort));

  // session.model：初始为 null（内存态为空）
  await bridge.dispatch({ id: "v-model0", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-v" } });
  const m0 = lastResult(relay.sent, "v-model0");
  check("session.model：未追踪到时回 null（不臆造）", m0?.value?.model === null && m0?.error === undefined, JSON.stringify(m0));

  // session.selectModel：成功
  await bridge.dispatch({
    id: "v-sel",
    type: "session.selectModel",
    ts: Date.now(),
    payload: { sessionId: "sess-v", model: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "low" } },
  });
  const sel = lastResult(relay.sent, "v-sel");
  check("selectModel：成功回 {model}", sel?.value?.model?.provider === "deepseek" && sel?.value?.model?.model === "deepseek-chat" && sel?.value?.model?.reasoningEffort === "low", JSON.stringify(sel));
  check("selectModel：调宿主 selectModel({sessionId,...selection})", selected[0]?.sessionId === "sess-v" && selected[0]?.provider === "deepseek" && selected[0]?.model === "deepseek-chat" && selected[0]?.reasoningEffort === "low", JSON.stringify(selected[0]));

  // session.selectModel：无效 selection → result.error
  await bridge.dispatch({ id: "v-bad", type: "session.selectModel", ts: Date.now(), payload: { sessionId: "sess-v", model: { id: "a/b" } } });
  const bad = lastResult(relay.sent, "v-bad");
  check("selectModel：无效 selection 回 error", bad?.error?.code === "bad-params" && bad?.value === undefined, JSON.stringify(bad));

  // session.selectModel：宿主拒绝 → 原文带出（不假成功）
  selectFails = true;
  await bridge.dispatch({
    id: "v-reject",
    type: "session.selectModel",
    ts: Date.now(),
    payload: { sessionId: "sess-v", model: { provider: "deepseek", model: "nope" } },
  });
  const rej = lastResult(relay.sent, "v-reject");
  check("selectModel：宿主拒绝回原文 error", rej?.error?.code === "session/model-unavailable" && rej?.error?.message === "model is not available" && rej?.value === undefined, JSON.stringify(rej));
  selectFails = false;

  // model/selection 事件 → 内存态 + session.modelChanged 广播
  relay.sent.length = 0;
  ctx.emit("session/event", { id: "sess-v" }, { type: "model/selection", seq: 30, time: 4000, data: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "minimal" } });
  const changed = eventsOf(relay.sent, "session.modelChanged");
  check("model/selection → 广播 session.modelChanged", changed.length === 1, JSON.stringify(changed));
  check("session.modelChanged 字段", changed[0]?.sessionId === "sess-v" && changed[0]?.model?.provider === "deepseek" && changed[0]?.model?.model === "deepseek-chat" && changed[0]?.model?.reasoningEffort === "minimal", JSON.stringify(changed[0]));

  await bridge.dispatch({ id: "v-model1", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-v" } });
  const m1 = lastResult(relay.sent, "v-model1");
  check("session.model：追踪到后回当前 selection", m1?.value?.model?.reasoningEffort === "minimal", JSON.stringify(m1));

  // 无 reasoningEffort 的事件 → 省略该字段
  relay.sent.length = 0;
  ctx.emit("session/event", { id: "sess-v2" }, { type: "model/selection", seq: 31, time: 4100, data: { provider: "zai", model: "glm-4.6" } });
  const changed2 = eventsOf(relay.sent, "session.modelChanged");
  check("model/selection 无 reasoningEffort → 省略该字段", changed2[0]?.model?.provider === "zai" && changed2[0]?.model?.reasoningEffort === undefined, JSON.stringify(changed2[0]));

  await bridge.dispatch({ id: "v-model2", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-v2" } });
  const m2 = lastResult(relay.sent, "v-model2");
  check("session.model：无 reasoningEffort 的 selection", m2?.value?.model?.model === "glm-4.6" && m2?.value?.model?.reasoningEffort === undefined, JSON.stringify(m2));

  // 另一个会话的模型状态不串台
  await bridge.dispatch({ id: "v-model3", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-other" } });
  const m3 = lastResult(relay.sent, "v-model3");
  check("session.model：未追踪的会话回 null", m3?.value?.model === null, JSON.stringify(m3));

  bridge.dispose();
}

// ===========================================================================
// 场景 8b（v1.1.4）：session.model 走 **modelSelection 持久投影**
//
// 与桌面端 composer 同源（dsh-client-ui-model-selection 的 syncInputs：
//   selection = projected.next ?? catalog.default，
// 投影视图形状 {lastUsed, next}，next = pending ?? lastUsed）。
// 旧实现只认 model/selection 直播事件的内存态 → 从没显式切换过模型的会话
// 永远回 null，手机端就一直显示目录默认模型（与 PC 对不上，用户实测反馈）。
// ===========================================================================
{
  const relay = makeRelay();
  const projectionsBySession = new Map();
  let projectionsThrows = false;
  const sessionController = {
    async projections(req) {
      if (projectionsThrows) {
        const e = new Error("projection read failed");
        e.code = "session/projections-unavailable";
        throw e;
      }
      const view = projectionsBySession.get(req.sessionId);
      if (view === undefined) return null;
      return { kind: "sequenced", asOfSeq: 1, values: { modelSelection: view } };
    },
  };
  const ctx = makeCtx({ sessionController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  // 1) pending（用户显式切换过、尚未被请求消费）优先
  projectionsBySession.set("sess-p", {
    lastUsed: { provider: "deepseek", model: "deepseek-chat" },
    next: { provider: "deepseek", model: "deepseek-reasoner", reasoningEffort: "high" },
  });
  await bridge.dispatch({ id: "v-p1", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-p" } });
  const p1 = lastResult(relay.sent, "v-p1");
  check("session.model：投影 next（pending）优先", p1?.value?.model?.model === "deepseek-reasoner" && p1?.value?.model?.reasoningEffort === "high", JSON.stringify(p1));

  // 2) 没有 pending → 回落 lastUsed（上一个 request/header 实际用的模型）
  projectionsBySession.set("sess-l", {
    lastUsed: { provider: "zai", model: "glm-4.6" },
    next: { provider: "zai", model: "glm-4.6" },
  });
  await bridge.dispatch({ id: "v-p2", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-l" } });
  const p2 = lastResult(relay.sent, "v-p2");
  check("session.model：投影 next 为空时回 lastUsed", p2?.value?.model?.provider === "zai" && p2?.value?.model?.model === "glm-4.6", JSON.stringify(p2));

  // 3) lastUsed 有 reasoningEffort → 原样带出（PC 显示的是同一个值）
  projectionsBySession.set("sess-e", {
    lastUsed: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "low" },
    next: null,
  });
  await bridge.dispatch({ id: "v-p3", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-e" } });
  const p3 = lastResult(relay.sent, "v-p3");
  check("session.model：投影带出 reasoningEffort", p3?.value?.model?.reasoningEffort === "low", JSON.stringify(p3));

  // 4) 空白会话（投影两项都空）→ null（客户端回退目录默认 = PC 的 catalog.default 回退）
  projectionsBySession.set("sess-empty", { lastUsed: null, next: null });
  await bridge.dispatch({ id: "v-p4", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-empty" } });
  const p4 = lastResult(relay.sent, "v-p4");
  check("session.model：空白会话回 null（不臆造）", p4?.value?.model === null && p4?.error === undefined, JSON.stringify(p4));

  // 5) 投影读取失败 → 退回直播事件内存态，不报错
  projectionsThrows = true;
  relay.sent.length = 0;
  ctx.emit("session/event", { id: "sess-fb" }, { type: "model/selection", seq: 40, time: 5000, data: { provider: "deepseek", model: "deepseek-chat" } });
  await bridge.dispatch({ id: "v-p5", type: "session.model", ts: Date.now(), payload: { sessionId: "sess-fb" } });
  const p5 = lastResult(relay.sent, "v-p5");
  check("session.model：投影读取失败退回内存态", p5?.value?.model?.model === "deepseek-chat" && p5?.error === undefined, JSON.stringify(p5));
  projectionsThrows = false;

  bridge.dispose();
}

// ===========================================================================
// 场景 8c（v1.1.7）：会话权限查询 / 切换 / 跨端变更
//
// 桌面端权威口径 = permissions.currentValue 持久投影（三类 knob 事件折叠）。
// 查询必须能冷读 subagent；select 则由 App 限制入口，Host 不额外禁止。
// ===========================================================================
{
  const relay = makeRelay();
  const projected = new Map();
  const sessions = new Map([
    ["sess-root", { id: "sess-root", permission: "workspace-write" }],
    ["sess-child", { id: "sess-child", permission: "workspace-write" }],
  ]);
  const resolveCalls = [];
  const selectCalls = [];
  let projectionThrows = false;
  let selectRejects = false;
  const sessionController = {
    async projections(req) {
      if (projectionThrows) throw new Error("projection read failed");
      if (!projected.has(req.sessionId)) return null;
      const currentValue = projected.get(req.sessionId);
      return {
        kind: "sequenced",
        asOfSeq: 1,
        values: currentValue === null ? {} : { permissions: { currentValue } },
      };
    },
    async inspect(sessionId) {
      return {
        meta: sessionId === "sess-cold-child"
          ? { origin: "subagent", parentSessionId: "sess-root" }
          : { origin: "user" },
      };
    },
    async resolveAgent(sessionId) {
      resolveCalls.push(sessionId);
      if (sessionId === "sess-cold-child" || sessionId === "sess-tracked") {
        throw new Error("cold subagent must not need activation");
      }
      if (sessionId === "sess-old-error") {
        const error = new Error("old host session refusal");
        error.code = "session/not-found";
        return { error }; // 旧版 {error} 形状：必须原样回错。
      }
      // 新版宿主直接返回 Agent。
      return { session: sessions.get(sessionId) };
    },
  };
  const permissionPresets = {
    current(session) {
      return session.permission;
    },
    set(session, name) {
      selectCalls.push({ sessionId: session.id, name });
      if (selectRejects) {
        const e = new Error(`permission: unknown preset "${name}"`);
        e.code = "permission/unknown-preset";
        throw e;
      }
      session.permission = name;
    },
  };
  const ctx = makeCtx({ sessionController, permissionPresets });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  projected.set("sess-root", "workspace-write");
  await bridge.dispatch({ id: "perm-q1", type: "session.permission", ts: Date.now(), payload: { sessionId: "sess-root" } });
  const q1 = lastResult(relay.sent, "perm-q1");
  check("session.permission：读 permissions.currentValue 投影", q1?.value?.permission === "workspace-write" && q1?.error === undefined, JSON.stringify(q1));

  projected.set("sess-custom", "custom");
  await bridge.dispatch({ id: "perm-q2", type: "session.permission", ts: Date.now(), payload: { sessionId: "sess-custom" } });
  const q2 = lastResult(relay.sent, "perm-q2");
  check("session.permission：派生 custom 是合法当前态", q2?.value?.permission === "custom", JSON.stringify(q2));

  projected.set("sess-cold-child", "read-only");
  await bridge.dispatch({ id: "perm-child", type: "session.permission", ts: Date.now(), payload: { sessionId: "sess-cold-child" } });
  const childQuery = lastResult(relay.sent, "perm-child");
  check("session.permission：subagent 冷读成功", childQuery?.value?.permission === "read-only", JSON.stringify(childQuery));
  check("session.permission：subagent 查询不 resolveAgent/不激活", !resolveCalls.includes("sess-cold-child"), JSON.stringify(resolveCalls));
  projectionThrows = true;
  await bridge.dispatch({ id: "perm-child-fallback", type: "session.permission", ts: Date.now(), payload: { sessionId: "sess-cold-child" } });
  const childFallback = lastResult(relay.sent, "perm-child-fallback");
  check("session.permission：投影故障时 subagent 也只回冷读/内存态", childFallback?.value?.permission === "read-only", JSON.stringify(childFallback));
  check("session.permission：投影故障也不激活 subagent", !resolveCalls.includes("sess-cold-child"), JSON.stringify(resolveCalls));
  projectionThrows = false;

  await bridge.dispatch({
    id: "perm-select",
    type: "session.selectPermission",
    ts: Date.now(),
    payload: { sessionId: "sess-root", permission: "danger-full-access" },
  });
  const selected = lastResult(relay.sent, "perm-select");
  check("session.selectPermission：调 permissionPresets.set(session,name)", selectCalls[0]?.sessionId === "sess-root" && selectCalls[0]?.name === "danger-full-access", JSON.stringify(selectCalls));
  check("session.selectPermission：成功回宿主有效值", selected?.value?.permission === "danger-full-access" && selected?.error === undefined, JSON.stringify(selected));

  await bridge.dispatch({
    id: "perm-select-child",
    type: "session.selectPermission",
    ts: Date.now(),
    payload: { sessionId: "sess-child", permission: "read-only" },
  });
  const selectedChild = lastResult(relay.sent, "perm-select-child");
  check("session.selectPermission：Host 不额外禁止 subagent", selectedChild?.value?.permission === "read-only" && selectCalls[1]?.sessionId === "sess-child", JSON.stringify(selectedChild));

  selectRejects = true;
  await bridge.dispatch({
    id: "perm-reject",
    type: "session.selectPermission",
    ts: Date.now(),
    payload: { sessionId: "sess-root", permission: "missing" },
  });
  const rejected = lastResult(relay.sent, "perm-reject");
  check("session.selectPermission：宿主拒绝原样回错", rejected?.error?.code === "permission/unknown-preset" && rejected?.error?.message === 'permission: unknown preset "missing"' && rejected?.value === undefined, JSON.stringify(rejected));
  selectRejects = false;

  await bridge.dispatch({
    id: "perm-old-reject",
    type: "session.selectPermission",
    ts: Date.now(),
    payload: { sessionId: "sess-old-error", permission: "read-only" },
  });
  const oldRejected = lastResult(relay.sent, "perm-old-reject");
  check("session.selectPermission：旧版 resolveAgent {error} 也原样回错", oldRejected?.error?.code === "session/not-found" && oldRejected?.error?.message === "old host session refusal", JSON.stringify(oldRejected));

  await bridge.dispatch({ id: "perm-bad1", type: "session.selectPermission", ts: Date.now(), payload: { sessionId: "sess-root", permission: " " } });
  await bridge.dispatch({ id: "perm-bad2", type: "session.permission", ts: Date.now(), payload: {} });
  check("权限请求：非法参数回 bad-params", lastResult(relay.sent, "perm-bad1")?.error?.code === "bad-params" && lastResult(relay.sent, "perm-bad2")?.error?.code === "bad-params", "bad-params");

  // 三类 knob 都影响有效权限；不能只桥接 permission/preset。
  relay.sent.length = 0;
  const live = { id: "sess-events", permission: "danger-full-access" };
  ctx.emit("session/event", live, { type: "permission/preset", seq: 50, time: 6000, data: { preset: "danger-full-access" } });
  live.permission = "custom";
  ctx.emit("session/event", live, { type: "sandbox/mode", seq: 51, time: 6001, data: { mode: "read-only" } });
  live.permission = "read-only";
  ctx.emit("session/event", live, { type: "approval/policy", seq: 52, time: 6002, data: { policy: "ask" } });
  const permissionEvents = eventsOf(relay.sent, "session.permissionChanged");
  check("permission/preset + sandbox/mode + approval/policy 均广播", permissionEvents.length === 3, JSON.stringify(permissionEvents));
  check("session.permissionChanged：按 Host 顺序携带有效值（含 custom）", permissionEvents.map((e) => e.permission).join(",") === "danger-full-access,custom,read-only" && permissionEvents.every((e) => e.sessionId === "sess-events"), JSON.stringify(permissionEvents));

  // 投影故障：先退 live current，再退直播内存态，均不向客户端报错。
  projectionThrows = true;
  await bridge.dispatch({ id: "perm-live-fallback", type: "session.permission", ts: Date.now(), payload: { sessionId: "sess-root" } });
  const liveFallback = lastResult(relay.sent, "perm-live-fallback");
  check("session.permission：投影故障退回 permissionPresets.current", liveFallback?.value?.permission === "danger-full-access" && liveFallback?.error === undefined, JSON.stringify(liveFallback));
  ctx.emit("session/event", { id: "sess-tracked", permission: "workspace-write" }, { type: "permission/preset", seq: 53, time: 6003, data: { preset: "workspace-write" } });
  await bridge.dispatch({ id: "perm-memory-fallback", type: "session.permission", ts: Date.now(), payload: { sessionId: "sess-tracked" } });
  const memoryFallback = lastResult(relay.sent, "perm-memory-fallback");
  check("session.permission：live 不可用再退直播内存态", memoryFallback?.value?.permission === "workspace-write" && memoryFallback?.error === undefined, JSON.stringify(memoryFallback));

  bridge.dispose();

  const noServiceRelay = makeRelay();
  const noServiceCtx = makeCtx({ sessionController: {} });
  const noServiceBridge = makeBridge(noServiceCtx, noServiceRelay);
  noServiceBridge.attach();
  await noServiceBridge.dispatch({ id: "perm-none", type: "session.permission", ts: Date.now(), payload: { sessionId: "sess-none" } });
  await noServiceBridge.dispatch({ id: "perm-none-select", type: "session.selectPermission", ts: Date.now(), payload: { sessionId: "sess-none", permission: "read-only" } });
  check("session.permission：无权限服务 fail-open 回 null", lastResult(noServiceRelay.sent, "perm-none")?.value?.permission === null, JSON.stringify(lastResult(noServiceRelay.sent, "perm-none")));
  check("session.selectPermission：无权限服务明确回 service-unavailable", lastResult(noServiceRelay.sent, "perm-none-select")?.error?.code === "service-unavailable", JSON.stringify(lastResult(noServiceRelay.sent, "perm-none-select")));
  noServiceBridge.dispose();
}

// ===========================================================================
// 纯函数：modelCatalogToWire / mapReasoningEfforts / parseModelSelection
// ===========================================================================
{
  const cat = modelCatalogToWire({
    default: { provider: "p", model: "m" },
    groups: [
      {
        id: "p",
        name: "P",
        models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "high", name: "高" }], defaultEffort: "high" } }],
      },
    ],
  });
  check("modelCatalogToWire：efforts 拍平", cat.models[0]?.efforts?.[0]?.id === "high", JSON.stringify(cat.models[0]));
  check("modelCatalogToWire：无 efforts 的模型不带该字段", modelCatalogToWire({ groups: [{ id: "p", models: [{ id: "x" }] }] }).models[0]?.efforts === undefined, "undefined");
  check("mapReasoningEfforts：跳过非法项", mapReasoningEfforts([{ id: "" }, { id: "a", name: "A" }]).length === 1, JSON.stringify(mapReasoningEfforts([{ id: "" }, { id: "a" }])));
  check("mapReasoningEfforts：name 回退 id + description 空串", mapReasoningEfforts([{ id: "a" }])[0]?.name === "a" && mapReasoningEfforts([{ id: "a" }])[0]?.description === "", JSON.stringify(mapReasoningEfforts([{ id: "a" }])));
  check("parseModelSelection：无效回 null", parseModelSelection({ provider: "a" }) === null && parseModelSelection("x") === null, "null");
  check("mapModelSelection：省略空 reasoningEffort", mapModelSelection({ provider: "a", model: "b", reasoningEffort: "" })?.reasoningEffort === undefined, JSON.stringify(mapModelSelection({ provider: "a", model: "b" })));
}

// ===========================================================================
// 场景 9（v1.0.9）：会话消息里的图片（契约 §5.10 / §5.1 image.fetch）
//
// 用桩数据（假 attachments 服务 + 假 sharp）驱动真正的 HostBridge 与
// lib/images.mjs，不依赖真机/真宿主。覆盖：
//   1. image 块识别（imageBlocksOf）与 ImageRef 形状；
//   2. mapHistoryMessages 不再产生 "[图片]" 占位符（图片单独渲染）；
//   3. 缩略图超限降级（降质/降尺寸），压不进则只发元数据（thumb 留空）；
//   4. sharp 不可用时降级（不抛异常）；
//   5. assistant.image 直播事件（带内联缩略图）；
//   6. image.fetch 校验（非法/未知 imageId 回 error）与缩放缓存。
// ===========================================================================
{
  const refA = { attachmentId: "sha256:aaa", mediaType: "image/png", bytes: 1234, width: 800, height: 600, name: "a.png" };
  const refB = { attachmentId: "sha256:bbb", mediaType: "image/jpeg", bytes: 42, width: 20, height: 10 };
  const mixedContent = [
    { type: "text", text: "看图" },
    { type: "image", attachment: refA },
    { type: "reasoning", text: "r" },
    { type: "image", attachment: refB },
    { type: "file", attachment: { attachmentId: "sha256:fff", name: "a.txt", bytes: 3 } },
  ];

  // --- 1. image 块识别 ---
  const blocks = imageBlocksOf(mixedContent);
  check("imageBlocksOf：取出全部 image 块的 attachment 引用", blocks.length === 2 && blocks[0] === refA && blocks[1] === refB, JSON.stringify(blocks.map((b) => b.attachmentId)));
  check("imageBlocksOf：非数组回空数组", imageBlocksOf(null).length === 0 && imageBlocksOf("x").length === 0 && imageBlocksOf(undefined).length === 0, "[]");
  check("imageBlocksOf：没有 attachment 的 image 块跳过", imageBlocksOf([{ type: "image" }, { type: "text", text: "t" }]).length === 0, "[]");
  check("imageBlocksOf：非 image 块不误判", imageBlocksOf([{ type: "file", attachment: { attachmentId: "x" } }]).length === 0, "[]");
  check("IMAGE_MEDIA_TYPES：四种宿主图片类型", IMAGE_MEDIA_TYPES.length === 4 && IMAGE_MEDIA_TYPES.includes("image/webp") && IMAGE_MEDIA_TYPES.includes("image/gif"), JSON.stringify(IMAGE_MEDIA_TYPES));

  // --- 2. ChatMessage.images[]（ImageRef 形状）+ 正文不再有 "[图片]" ---
  const imgMsgs = mapHistoryMessages("s", {
    event: { type: "assistant/message", seq: 5, time: 11, surfaceOp: "append", data: { message: { content: mixedContent } } },
  });
  check("mapHistoryMessages：图片消息带 images[]", imgMsgs.length === 2 && Array.isArray(imgMsgs[1].images) && imgMsgs[1].images.length === 2, JSON.stringify(imgMsgs));
  const ir = imgMsgs[1]?.images?.[0];
  check(
    "ImageRef 形状（imageId/mediaType/width/height/bytes/thumb）",
    ir?.imageId === "sha256:aaa" && ir?.mediaType === "image/png" && ir?.width === 800 &&
      ir?.height === 600 && ir?.bytes === 1234 && ir?.thumb === "",
    JSON.stringify(ir),
  );
  check("ImageRef：附件引用不进 wire JSON", !JSON.stringify(imgMsgs[1]).includes("attachmentId"), JSON.stringify(imgMsgs[1]));
  check("mapHistoryMessages：正文不再出现 [图片] 占位符", !imgMsgs[1]?.text?.includes("[图片]"), JSON.stringify(imgMsgs[1]?.text));
  check("mapHistoryMessages：正文与文件块都不占位（v1.2.0）", imgMsgs[1]?.text === "看图", JSON.stringify(imgMsgs[1]?.text));
  check("mapHistoryMessages：文件块进 files[]", Array.isArray(imgMsgs[1]?.files) && imgMsgs[1].files.length === 1 && imgMsgs[1].files[0].name === "a.txt", JSON.stringify(imgMsgs[1]?.files));
  check("messageText：图片/文件块都不占位", messageText(mixedContent) === "看图", messageText(mixedContent));
  check("contentText：工具结果口径仍给图片占位符（§5.7 不变）", contentText([{ type: "image" }]) === "[图片]", contentText([{ type: "image" }]));

  // 纯图片消息（无正文）也要成条，否则手机端看不到这张图
  const onlyImg = mapHistoryMessages("s", {
    event: { type: "user/message", seq: 6, time: 12, surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "image", attachment: refA }] } },
  });
  check("mapHistoryMessages：纯图片消息也成条", onlyImg.length === 1 && onlyImg[0].text === "" && onlyImg[0].images?.length === 1, JSON.stringify(onlyImg));
  const noImg = mapHistoryMessages("s", {
    event: { type: "user/message", seq: 7, time: 13, surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "hi" }] } },
  });
  check("mapHistoryMessages：无图片不产 images 字段", noImg.length === 1 && noImg[0].images === undefined, JSON.stringify(noImg));

  // --- 3./4. 真实 sharp（有就用，没有就跳过；不依赖） ---
  const realSharp = loadSharp();
  if (realSharp) {
    try {
      const png = await realSharp({ create: { width: 900, height: 600, channels: 3, background: { r: 20, g: 120, b: 200 } } }).png().toBuffer();
      const thumb = await makeThumb(png, "image/png");
      check(
        "真实 sharp：缩略图是 JPEG data URI 且 ≤96KB base64",
        thumb.startsWith("data:image/jpeg;base64,") && thumb.length - "data:image/jpeg;base64,".length <= THUMB_MAX_BASE64,
        thumb.slice(0, 48),
      );
      const big = await makeLarge(png, "image/png", 1600);
      check(
        "真实 sharp：大图 data URI、长边不放大、≤1MiB",
        big.data.startsWith("data:image/jpeg;base64,") && big.width === 900 && big.height === 600 && big.data.length <= 1024 * 1024,
        JSON.stringify({ w: big.width, h: big.height, len: big.data.length }),
      );
    } catch (e) {
      check("真实 sharp：图片往返", false, String(e && e.message));
    }
  }

  // --- 假 sharp：可控输出尺寸，用来验证降级阶梯 ---
  const fakeCalls = [];
  const fakeSharp = (sizeFor) => (input, opts) => {
    const state = { edge: 0, quality: 0, animated: opts?.animated === true };
    const api = {
      rotate() { return api; },
      resize(o) { state.edge = Math.min(o.width, o.height); return api; },
      jpeg(o) { state.quality = o.quality; return api; },
      async toBuffer(o) {
        fakeCalls.push({ ...state });
        const bytes = Math.max(1, Math.floor(sizeFor(state)));
        const data = Buffer.alloc(bytes, 0x41);
        if (o?.resolveWithObject) {
          return { data, info: { width: state.edge, height: state.edge, format: "jpeg", size: bytes } };
        }
        return data;
      },
    };
    return api;
  };

  // 缩略图：q75 压不进 96KB → 自动降质到 q60
  fakeCalls.length = 0;
  setSharpResolver(() => fakeSharp((s) => s.quality * 1000));
  const thumb2 = await makeThumb(Buffer.from("raw"), "image/png");
  check(
    "makeThumb：超 96KB 自动降质重压",
    thumb2.startsWith("data:image/jpeg;base64,") && thumb2.length - "data:image/jpeg;base64,".length <= THUMB_MAX_BASE64 &&
      fakeCalls.length === 2 && fakeCalls[0].quality === 75 && fakeCalls[1].quality === 60,
    JSON.stringify(fakeCalls),
  );
  check("makeThumb：长边 ≤480", fakeCalls[0].edge === 480, JSON.stringify(fakeCalls[0]));

  // 缩略图：怎么压都超限 → 返回 ''（只发元数据）
  fakeCalls.length = 0;
  setSharpResolver(() => fakeSharp(() => 5_000_000));
  const thumb3 = await makeThumb(Buffer.from("raw"), "image/png");
  check("makeThumb：压不进 96KB 返回空串（只发元数据）", thumb3 === "", JSON.stringify(thumb3));

  // sharp 不可用 → 降级不抛
  setSharpResolver(() => null);
  const thumb4 = await makeThumb(Buffer.from("raw"), "image/png");
  check("makeThumb：sharp 不可用返回空串（不抛）", thumb4 === "", JSON.stringify(thumb4));
  let largeThrew = false;
  try {
    await makeLarge(Buffer.from("raw"), "image/png", 1600);
  } catch {
    largeThrew = true;
  }
  check("makeLarge：sharp 不可用抛错（上层回 error）", largeThrew, "no throw");

  // 大图：先降质
  fakeCalls.length = 0;
  setSharpResolver(() => fakeSharp((s) => s.quality * 10000));
  const big2 = await makeLarge(Buffer.from("raw"), "image/png", 1600);
  check(
    "makeLarge：超预算自动降质且 ≤1MiB 预算",
    big2.data.startsWith("data:image/jpeg;base64,") && big2.data.length - "data:image/jpeg;base64,".length <= LARGE_MAX_BASE64,
    JSON.stringify(fakeCalls),
  );
  // 大图：只降质压不进去 → 降尺寸
  fakeCalls.length = 0;
  setSharpResolver(() => fakeSharp((s) => s.edge * 1000));
  const big3 = await makeLarge(Buffer.from("raw"), "image/png", 1600);
  check(
    "makeLarge：降质无用时降尺寸且 ≤1MiB 预算",
    big3.data.startsWith("data:image/jpeg;base64,") && big3.data.length - "data:image/jpeg;base64,".length <= LARGE_MAX_BASE64,
    JSON.stringify(fakeCalls),
  );
  // 大图：怎么都压不进去 → 抛错
  setSharpResolver(() => fakeSharp(() => 50_000_000));
  let largeThrew2 = false;
  try {
    await makeLarge(Buffer.from("raw"), "image/png", 1600);
  } catch {
    largeThrew2 = true;
  }
  check("makeLarge：实在压不进去抛错（上层回 error）", largeThrew2, "no throw");

  // maxEdge 归一化（缺省 1600、上限 4096）
  fakeCalls.length = 0;
  setSharpResolver(() => fakeSharp(() => 1000));
  await makeLarge(Buffer.from("raw"), "image/png", 999999);
  check("makeLarge：maxEdge 上限 4096", fakeCalls[0].edge === LARGE_MAX_EDGE, JSON.stringify(fakeCalls[0]));
  fakeCalls.length = 0;
  await makeLarge(Buffer.from("raw"), "image/png", undefined);
  check("makeLarge：maxEdge 缺省 1600", fakeCalls[0].edge === 1600, JSON.stringify(fakeCalls[0]));

  // --- 5./6. 桥接层：历史内联缩略图 + assistant.image 事件 + image.fetch ---
  const imgCalls = [];
  const attachments = {
    async readImage(ref) {
      imgCalls.push(ref.attachmentId);
      return { ref, data: Buffer.from("raw-image-bytes") };
    },
    imageHostPath() {
      return undefined;
    },
  };
  const imgEvents = [
    {
      type: "user/message",
      seq: 1,
      time: 100,
      surfaceOp: "append",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "看图" }, { type: "image", attachment: refA }] },
    },
  ];
  const imgRelay = makeRelay();
  const imgCtx = makeCtx({
    attachments,
    sessionController: {
      async inspect() { return { events: imgEvents }; },
      async page() { return { records: imgEvents.map((e) => ({ event: e })), hasMore: false }; },
      async list() { return { items: [] }; },
    },
  });
  const imgBridge = makeBridge(imgCtx, imgRelay);
  imgBridge.attach();

  // 缩略图走假 sharp（可控体积）
  setSharpResolver(() => fakeSharp(() => 1000));

  await imgBridge.dispatch({ id: "img-hist", type: "session.history", ts: Date.now(), payload: { sessionId: "s-img" } });
  const hist = lastResult(imgRelay.sent, "img-hist");
  const hImg = hist?.value?.messages?.[0]?.images?.[0];
  check("session.history：消息带 images[] 且缩略图已内联", typeof hImg?.thumb === "string" && hImg.thumb.startsWith("data:image/jpeg;base64,"), JSON.stringify(hImg));
  check("session.history：缩略图 ≤96KB base64", (hImg?.thumb?.length ?? 0) - "data:image/jpeg;base64,".length <= THUMB_MAX_BASE64, String(hImg?.thumb?.length));
  check("session.history：正文没有 [图片] 占位符", !JSON.stringify(hist?.value?.messages).includes("[图片]"), JSON.stringify(hist?.value?.messages));

  // 整页缩略图预算：一页很多图时不能顶爆中继的 1MiB 帧
  const manyMessages = [];
  for (let i = 0; i < 5; i++) {
    const one = mapHistoryMessages("s", {
      event: { type: "user/message", seq: 100 + i, time: 1, surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "image", attachment: { ...refA, attachmentId: "sha256:page" + i } }] } },
    })[0];
    manyMessages.push(one);
  }
  setSharpResolver(() => fakeSharp(() => 50_000)); // 每张 ~66KB base64（单张合格，但一页装不下）
  await attachThumbs(manyMessages, imgCtx, { budgetBytes: 100_000 });
  const inlined = manyMessages.filter((m) => m.images[0].thumb !== "").length;
  check("attachThumbs：整页预算用尽后只发元数据（不顶爆中继帧）", inlined === 1, JSON.stringify(inlined));
  check("attachThumbs：没有附件服务时不抛（只发元数据）", (await attachThumbs(manyMessages, makeCtx({}))).length === 5, "n/a");

  // image.fetch：非法 imageId
  await imgBridge.dispatch({ id: "img-bad", type: "image.fetch", ts: Date.now(), payload: { imageId: "" } });
  check("image.fetch：空 imageId 回 bad-params", lastResult(imgRelay.sent, "img-bad")?.error?.code === "bad-params", JSON.stringify(lastResult(imgRelay.sent, "img-bad")));

  // image.fetch：未知 imageId（插件重启后缓存为空）
  await imgBridge.dispatch({ id: "img-miss", type: "image.fetch", ts: Date.now(), payload: { imageId: "sha256:nope" } });
  const miss = lastResult(imgRelay.sent, "img-miss");
  check("image.fetch：未知 imageId 回 image-not-found 且文案明确", miss?.error?.code === "image-not-found" && String(miss?.error?.message).length > 0, JSON.stringify(miss));

  // image.fetch：命中已知图片
  const readsBefore = imgCalls.length;
  await imgBridge.dispatch({ id: "img-ok", type: "image.fetch", ts: Date.now(), payload: { imageId: "sha256:aaa" } });
  const ok = lastResult(imgRelay.sent, "img-ok");
  check(
    "image.fetch：回 {imageId,mediaType,width,height,data}",
    ok?.value?.imageId === "sha256:aaa" && ok?.value?.mediaType === "image/jpeg" &&
      typeof ok?.value?.width === "number" && typeof ok?.value?.height === "number" &&
      String(ok?.value?.data).startsWith("data:image/jpeg;base64,"),
    JSON.stringify({ ...ok?.value, data: String(ok?.value?.data).slice(0, 32) }),
  );
  check("image.fetch：大图 base64 ≤1MiB", String(ok?.value?.data).length <= 1024 * 1024, String(ok?.value?.data?.length));

  // image.fetch：同 (imageId,maxEdge) 命中缓存 → 不再读附件
  const readsAfter = imgCalls.length;
  await imgBridge.dispatch({ id: "img-ok2", type: "image.fetch", ts: Date.now(), payload: { imageId: "sha256:aaa" } });
  check("image.fetch：同 imageId+maxEdge 命中缓存（不再读附件）", imgCalls.length === readsAfter && readsAfter > readsBefore, JSON.stringify({ readsBefore, readsAfter, now: imgCalls.length }));

  // image.fetch：maxEdge 超上限 → 钳到 4096
  fakeCalls.length = 0;
  await imgBridge.dispatch({ id: "img-edge", type: "image.fetch", ts: Date.now(), payload: { imageId: "sha256:aaa", maxEdge: 999999 } });
  check("image.fetch：maxEdge 钳到 4096", fakeCalls[0]?.edge === LARGE_MAX_EDGE, JSON.stringify(fakeCalls[0]));

  // 直播：assistant/message 里的图片 → assistant.image 事件（带内联缩略图）
  imgRelay.sent.length = 0;
  imgCtx.emit("session/event", { id: "s-img" }, {
    type: "assistant/message",
    seq: 9,
    time: 200,
    surfaceOp: "append",
    data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "图来了" }, { type: "image", attachment: refB }] } },
  });
  await new Promise((r) => setTimeout(r, 30));
  const imgEventsOut = eventsOf(imgRelay.sent, "assistant.image");
  check(
    "assistant.image：直播推送且缩略图内联",
    imgEventsOut.length === 1 && imgEventsOut[0]?.sessionId === "s-img" &&
      imgEventsOut[0]?.image?.imageId === "sha256:bbb" &&
      String(imgEventsOut[0]?.image?.thumb).startsWith("data:image/jpeg;base64,"),
    JSON.stringify(imgEventsOut),
  );
  check("assistant.image：ImageRef 字段齐全", imgEventsOut[0]?.image?.mediaType === "image/jpeg" && imgEventsOut[0]?.image?.width === 20 && imgEventsOut[0]?.image?.height === 10 && imgEventsOut[0]?.image?.bytes === 42, JSON.stringify(imgEventsOut[0]?.image));
  check("assistant.image：附件引用不进 wire JSON", !JSON.stringify(imgEventsOut).includes("attachmentId"), JSON.stringify(imgEventsOut));

  // 日志里绝不出现 base64 / data URI
  const logBlob = logs.join("\n");
  check("日志不含 base64 / data URI", !logBlob.includes("base64") && !logBlob.includes("data:image"), "leak");

  imgBridge.dispose();
  setSharpResolver(null);
}

// ===========================================================================
// 场景 10（宿主 API 分代）：DSH 0.2.2-rc.1 移除了 inspect()，历史读取改走 events()
//
// 这组用例是**本次真实故障的防回归资产**：旧宿主形状（inspect+page）的 mock 让
// 门禁全绿，插件却在新宿主上因为 "sc.inspect is not a function" 完全加载不了历史。
// 故这里**严格照新宿主的真实语义**搭 mock：
//   - 只有 events()，**没有** inspect() / page()；
//   - events(request) 的 request = {address, maxMessages?, beforeSeq?, throughSeq?}；
//   - 省略 throughSeq → 宿主自己取日志末尾（observation.cursor）；
//   - beforeSeq 是「更早一页」的开区间上界；
//   - 地址校验：kind:'session' 打到 subagent 会话 → 抛 session/agent-busy；
//     kind:'subagent' 必须带上父会话 id（mode:'unknown' 免 mode 比对）。
// ===========================================================================
{
  // 模拟宿主的会话日志（seq 从 1 连续递增）与地址校验
  const logs2 = [];
  const events2 = [];
  for (let i = 1; i <= 6; i++) {
    events2.push({
      type: "user/message",
      seq: i,
      time: 1000 + i,
      surfaceOp: "append",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "消息" + i }] },
    });
  }
  const SESSION_ID = "sess-new";
  const PARENT_ID = "sess-parent";
  const CHILD_ID = "sess-child";
  // 宿主视角：会话 → {parentSessionId?, origin?}
  const hostSessions = new Map([
    [SESSION_ID, {}],
    [CHILD_ID, { parentSessionId: PARENT_ID, origin: "subagent" }],
  ]);
  const eventCalls = [];
  const listCalls = [];

  const newHostController = {
    // 新宿主没有 inspect() —— 插件若还调它就会抛 TypeError（历史加载失败的根因）
    async list(_req, _sig) {
      listCalls.push(true);
      return {
        items: [...hostSessions.entries()].map(([id, meta]) => ({
          sessionId: id,
          updatedAt: 1,
          agentAvailable: false,
          running: false,
          blank: false,
          ...(meta.origin ? { origin: meta.origin } : {}),
          ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
        })),
      };
    },
    async events(request, _sig) {
      eventCalls.push(request);
      const address = request?.address ?? {};
      const sessionId = address.kind === "session" ? address.sessionId : address.childSessionId;
      const meta = hostSessions.get(sessionId);
      if (meta === undefined) {
        const e = new Error(`session "${sessionId}" not found`);
        e.code = "session/not-found";
        throw e;
      }
      // 宿主校验：普通地址不能打到 subagent 会话
      if (address.kind === "session" && meta.origin === "subagent") {
        const e = new Error("subagent Sessions require their durable parent address");
        e.code = "session/agent-busy";
        throw e;
      }
      // 宿主校验：subagent 地址必须对得上父会话
      if (address.kind === "subagent" && meta.parentSessionId !== address.parentSessionId) {
        const e = new Error("subagent does not belong to the supplied parent");
        e.code = "subagent/unauthorized";
        throw e;
      }
      // 宿主语义：省略 throughSeq → 取日志末尾；beforeSeq 是更早一页的开区间上界
      const cursor = events2.length > 0 ? events2[events2.length - 1].seq : -1;
      const throughSeq = request.throughSeq === undefined ? cursor : request.throughSeq;
      const end = Math.min(throughSeq + 1, request.beforeSeq ?? throughSeq + 1);
      const maxMessages = request.maxMessages ?? 50;
      // 宿主是「消息对齐」的：从末尾往回数 maxMessages 条消息，取它们的区间
      let cut = 0;
      let count = 0;
      for (let index = end - 1; index >= 0; index--) {
        count++;
        if (count >= maxMessages) {
          cut = index;
          break;
        }
      }
      const slice = events2.slice(cut, end);
      return {
        cursor,
        records: slice.map((e) => ({ type: "event", event: e })),
        hasMore: cut > 0,
      };
    },
  };

  const newRelay = makeRelay();
  const newCtx = makeCtx({ sessionController: newHostController });
  const newBridge = makeBridge(newCtx, newRelay);
  newBridge.attach();

  // ① 普通会话：历史能加载出来（这就是手机上「加载不了历史」的那条路径）
  await newBridge.dispatch({ id: "nh-1", type: "session.history", ts: Date.now(), payload: { sessionId: SESSION_ID } });
  const nh1 = lastResult(newRelay.sent, "nh-1");
  check(
    "新宿主：session.history 走 events() 且能取到消息（不再调 inspect）",
    nh1?.value?.messages?.length === 6 && nh1?.value?.messages?.[0]?.text === "消息1",
    JSON.stringify(nh1),
  );
  check("新宿主：历史请求没有落到已移除的 inspect() 上", typeof newHostController.inspect !== "function", "n/a");
  check(
    "新宿主：events() 请求省略 throughSeq（宿主自己取日志末尾）",
    eventCalls.length === 1 && eventCalls[0].throughSeq === undefined,
    JSON.stringify(eventCalls),
  );
  check(
    "新宿主：普通会话用 kind:'session' 地址",
    eventCalls[0]?.address?.kind === "session" && eventCalls[0]?.address?.sessionId === SESSION_ID,
    JSON.stringify(eventCalls[0]?.address),
  );
  check(
    "新宿主：回包含 oldestSeq / hasMore（向前翻页游标）",
    nh1?.value?.oldestSeq === 1 && nh1?.value?.hasMore === false,
    JSON.stringify({ oldestSeq: nh1?.value?.oldestSeq, hasMore: nh1?.value?.hasMore }),
  );

  // ② 向前翻页：客户端回传上一页的 oldestSeq 作 beforeSeq
  await newBridge.dispatch({
    id: "nh-2",
    type: "session.history",
    ts: Date.now(),
    payload: { sessionId: SESSION_ID, beforeSeq: 4 },
  });
  const nh2 = lastResult(newRelay.sent, "nh-2");
  check(
    "新宿主：向前翻页把 beforeSeq 透传给宿主",
    eventCalls[1]?.beforeSeq === 4,
    JSON.stringify(eventCalls[1]),
  );
  check(
    "新宿主：向前翻页取更早的一页（beforeSeq 是开区间上界 → seq < 4）",
    nh2?.value?.messages?.length === 4 && nh2?.value?.messages?.[0]?.text === "消息1",
    JSON.stringify(nh2?.value?.messages?.map((m) => m.text)),
  );

  // ③ 子代理会话：必须用 durable subagent 地址（父会话 id 从 list 冷读）
  await newBridge.dispatch({ id: "nh-3", type: "session.history", ts: Date.now(), payload: { sessionId: CHILD_ID } });
  const nh3 = lastResult(newRelay.sent, "nh-3");
  const childAddr = eventCalls.find((c) => c.address?.kind === "subagent")?.address;
  check(
    "新宿主：子代理会话用 kind:'subagent'  durable 地址",
    childAddr?.kind === "subagent" && childAddr?.parentSessionId === PARENT_ID && childAddr?.childSessionId === CHILD_ID,
    JSON.stringify(childAddr),
  );
  check("新宿主：子代理地址 mode 固定 'unknown'（免 mode 比对）", childAddr?.mode === "unknown", JSON.stringify(childAddr));
  check("新宿主：子代理历史能加载（不报 agent-busy）", nh3?.value?.messages?.length === 6, JSON.stringify(nh3));

  // ④ 会话不存在 → 宿主错误原样回，不静默吞掉
  await newBridge.dispatch({ id: "nh-4", type: "session.history", ts: Date.now(), payload: { sessionId: "sess-missing" } });
  const nh4 = lastResult(newRelay.sent, "nh-4");
  check(
    "新宿主：会话不存在回 session-history-failed（错误不被吞）",
    nh4?.error?.code === "session-history-failed",
    JSON.stringify(nh4),
  );

  // ⑤ 权限查询的 subagent 冷读：新宿主无 inspect → 走 list 判定，不得激活子代理
  let resolveAgentCalls = 0;
  const permRelay = makeRelay();
  const permCtx = makeCtx({
    sessionController: {
      ...newHostController,
      async resolveAgent() {
        resolveAgentCalls++;
        return { agent: { session: { id: CHILD_ID } } };
      },
    },
    permissionPresets: {
      catalog() {
        return { options: [{ value: "read-only", name: "只读" }], defaultOptions: [{ value: "read-only" }], defaultPreset: "read-only" };
      },
      current() {
        return "read-only";
      },
      set() {},
    },
  });
  const permBridge = makeBridge(permCtx, permRelay);
  permBridge.attach();
  await permBridge.dispatch({ id: "perm-sub", type: "session.permission", ts: Date.now(), payload: { sessionId: CHILD_ID } });
  check(
    "新宿主：子代理权限查询**不** resolveAgent 激活它（v1.1.7 规则）",
    resolveAgentCalls === 0,
    String(resolveAgentCalls),
  );
  check(
    "新宿主：子代理权限查询用 list 冷读身份",
    listCalls.length > 0,
    String(listCalls.length),
  );

  newBridge.dispose();
  permBridge.dispose();
}

// ===========================================================================
// 场景 11（DSH 0.3.0 兼容）：模型目录改走 modelController.catalog()；
// 子代理取消改走 interruptByUser（新宿主已移除 interruptByParent）
// ===========================================================================
{
  // ① 新宿主：sessionController 没有 modelCatalog → 读 ctx.modelController.catalog()
  const relay = makeRelay();
  const catalogCalls = [];
  const sessionController = { async list() { return { items: [] }; } };
  const modelController = {
    async catalog() {
      catalogCalls.push(1);
      return {
        default: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "high" },
        routableProviders: ["deepseek"],
        groups: [
          {
            id: "deepseek",
            name: "DeepSeek",
            models: [
              {
                id: "deepseek-chat",
                name: "DeepSeek Chat",
                reasoning: { efforts: [{ id: "high", name: "高" }], defaultEffort: "high" },
              },
            ],
          },
        ],
        failures: [],
      };
    },
  };
  const ctx = makeCtx({ sessionController, modelController });
  const bridge = makeBridge(ctx, relay);
  bridge.attach();

  await bridge.dispatch({ id: "mc-caps", type: "session.capabilities", ts: Date.now(), payload: {} });
  const caps = lastResult(relay.sent, "mc-caps");
  check(
    "新宿主：无 sessionController.modelCatalog → 改读 modelController.catalog()",
    catalogCalls.length === 1,
    String(catalogCalls.length),
  );
  check(
    "新宿主：模型目录拍平结果不变（id/efforts）",
    caps?.value?.models?.[0]?.id === "deepseek/deepseek-chat" && caps?.value?.models?.[0]?.efforts?.[0]?.id === "high",
    JSON.stringify(caps?.value?.models),
  );
  check(
    "新宿主：defaultModelId 由 modelController 目录的 default 生成",
    caps?.value?.defaultModelId === "deepseek/deepseek-chat",
    JSON.stringify(caps?.value?.defaultModelId),
  );
  bridge.dispose();

  // ② 旧方法存在时优先用它（不回退 modelController）
  {
    const r2 = makeRelay();
    const mc2 = [];
    const ctx2 = makeCtx({
      sessionController: {
        async modelCatalog() {
          return { default: { provider: "p", model: "m" }, groups: [{ id: "p", models: [{ id: "m", name: "M" }] }] };
        },
      },
      modelController: {
        async catalog() {
          mc2.push(1);
          return { groups: [] };
        },
      },
    });
    const b2 = makeBridge(ctx2, r2);
    b2.attach();
    await b2.dispatch({ id: "mc-old", type: "session.capabilities", ts: Date.now(), payload: {} });
    const c2 = lastResult(r2.sent, "mc-old");
    check(
      "旧宿主：sessionController.modelCatalog 仍优先（不调 modelController）",
      mc2.length === 0 && c2?.value?.models?.[0]?.id === "p/m",
      JSON.stringify(c2?.value?.models) + " calls=" + mc2.length,
    );
    b2.dispose();
  }

  // ③ 两条路都没有 / catalog 抛错 → 空目录，不报错
  {
    const r3 = makeRelay();
    const b3 = makeBridge(makeCtx({ sessionController: { async list() { return { items: [] }; } } }), r3);
    b3.attach();
    await b3.dispatch({ id: "mc-none", type: "session.capabilities", ts: Date.now(), payload: {} });
    const c3 = lastResult(r3.sent, "mc-none");
    check(
      "两条路都没有 → models 空目录（不报错）",
      Array.isArray(c3?.value?.models) && c3.value.models.length === 0 && c3?.error === undefined,
      JSON.stringify(c3),
    );
    b3.dispose();

    const r4 = makeRelay();
    const b4 = makeBridge(
      makeCtx({
        sessionController: { async list() { return { items: [] }; } },
        modelController: {
          async catalog() {
            throw new Error("llm registry unavailable");
          },
        },
      }),
      r4,
    );
    b4.attach();
    await b4.dispatch({ id: "mc-throw", type: "session.capabilities", ts: Date.now(), payload: {} });
    const c4 = lastResult(r4.sent, "mc-throw");
    check(
      "modelController.catalog 抛错 → 空目录（capabilities 仍 ok）",
      Array.isArray(c4?.value?.models) && c4.value.models.length === 0 && c4?.error === undefined,
      JSON.stringify(c4),
    );
    b4.dispose();
  }

  // ④ 子代理取消：新宿主走 interruptByUser(childSessionId)，不再需要父会话
  {
    const r = makeRelay();
    const calls = [];
    const b = makeBridge(
      makeCtx({
        subagents: {
          interruptByUser(childSessionId) {
            calls.push(childSessionId);
            return { accepted: true };
          },
        },
      }),
      r,
    );
    b.attach();
    await b.dispatch({
      id: "sc-new",
      type: "session.subagentCancel",
      ts: Date.now(),
      payload: { parentSessionId: "p1", childSessionId: "c1" },
    });
    const res = lastResult(r.sent, "sc-new");
    check("新宿主：subagentCancel 调 interruptByUser(childSessionId)", calls.length === 1 && calls[0] === "c1", JSON.stringify(calls));
    check("新宿主：subagentCancel 回 accepted:true", res?.value?.accepted === true && res?.error === undefined, JSON.stringify(res));
    b.dispose();
  }

  // ⑤ 旧宿主：interruptByParent(childSessionId, parentSessionId, mode)——子会话在前
  {
    const r = makeRelay();
    const calls = [];
    const b = makeBridge(
      makeCtx({
        subagents: {
          async interruptByParent(childSessionId, parentSessionId, mode) {
            calls.push([childSessionId, parentSessionId, mode]);
            return { accepted: true };
          },
        },
      }),
      r,
    );
    b.attach();
    await b.dispatch({
      id: "sc-old",
      type: "session.subagentCancel",
      ts: Date.now(),
      payload: { parentSessionId: "p1", childSessionId: "c1" },
    });
    const res = lastResult(r.sent, "sc-old");
    check(
      "旧宿主：subagentCancel 调 interruptByParent(child, parent, 'continuable')",
      calls.length === 1 && calls[0][0] === "c1" && calls[0][1] === "p1" && calls[0][2] === "continuable",
      JSON.stringify(calls),
    );
    check("旧宿主：subagentCancel 回 accepted:true", res?.value?.accepted === true, JSON.stringify(res));
    b.dispose();
  }

  // ⑥ 两个面都没有 → service-unavailable；interruptByUser 抛错 → accepted:false + 原因
  {
    const r = makeRelay();
    const b = makeBridge(makeCtx({ subagents: {} }), r);
    b.attach();
    await b.dispatch({
      id: "sc-none",
      type: "session.subagentCancel",
      ts: Date.now(),
      payload: { parentSessionId: "p1", childSessionId: "c1" },
    });
    const res = lastResult(r.sent, "sc-none");
    check("两个中断面都没有 → service-unavailable", res?.error?.code === "service-unavailable", JSON.stringify(res));
    b.dispose();

    const r2 = makeRelay();
    const b2 = makeBridge(
      makeCtx({
        subagents: {
          interruptByUser() {
            throw new Error("gateway/internal");
          },
        },
      }),
      r2,
    );
    b2.attach();
    await b2.dispatch({
      id: "sc-throw",
      type: "session.subagentCancel",
      ts: Date.now(),
      payload: { parentSessionId: "p1", childSessionId: "c1" },
    });
    const res2 = lastResult(r2.sent, "sc-throw");
    check(
      "interruptByUser 抛错 → accepted:false + 原因",
      res2?.value?.accepted === false && String(res2?.value?.message).includes("gateway/internal"),
      JSON.stringify(res2),
    );
    b2.dispose();
  }
}

console.log("");
console.log(fail === 0 ? "VERIFY-STEPS RESULT: PASS (" + pass + " checks)" : "VERIFY-STEPS RESULT: FAIL (" + fail + "/" + (pass + fail) + ")");
process.exit(fail === 0 ? 0 : 1);
