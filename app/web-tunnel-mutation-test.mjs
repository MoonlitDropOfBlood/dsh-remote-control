// web-tunnel-contract-test.mjs 的变异自检（Node 可跑，无需设备）：
// 把 app/entry/src/main/ets 复制到临时目录，逐个注入回退变异，再以
// DSH_WEB_TUNNEL_APP_ROOT 指向该副本运行契约脚本——每个变异都必须让脚本变红。
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ETS = join(HERE, "entry/src/main/ets");
const TEST_SCRIPT = join(HERE, "web-tunnel-contract-test.mjs");

function runTest(root) {
  return spawnSync(process.execPath, [TEST_SCRIPT], {
    cwd: HERE,
    env: { ...process.env, DSH_WEB_TUNNEL_APP_ROOT: root },
    encoding: "utf8",
  });
}

function firstError(stderr) {
  const m = /AssertionError[^\n]*: ([^\n]+)/.exec(stderr || "");
  if (m) return m[1];
  const line = (stderr || "").split("\n").find((l) => l.includes("AssertionError"));
  return line ? line.trim() : "(no AssertionError line)";
}

const mutations = [
  {
    name: "M1 B0: attachStream 对 http 请求体收完时重新发 tunnel.eof",
    file: "model/loopbackproxy.ets",
    apply(src) {
      const marker = "    // B0：http 流一律不发 tunnel.eof（请求体边界由 Content-Length / chunked 定界）。\n  }";
      assert.ok(src.includes(marker), "M1 anchor missing");
      return src.replace(
        marker,
        "    if (this.kind === 'http' && this.requestBodyComplete) {\n      this.stream.eof();\n    }\n  }",
      );
    },
  },
  {
    name: "M2 B1: handlePeerJoined 把 emitPeers() 挪回 notifyResetListeners 之前",
    file: "model/link.ets",
    apply(src) {
      const marker = "    this.notifyResetListeners('peer-joined');\n";
      assert.ok(src.includes(marker), "M2 anchor missing");
      // 删除原 reset 调用，并在 emitPeers 后补回 reset（即旧顺序：先 emitPeers 再 reset）。
      let out = src.replace(marker, "");
      const emitMarker = "    this.emitPeers();\n    this.maybeSendBusinessHello();";
      assert.ok(out.includes(emitMarker), "M2 emit anchor missing");
      out = out.replace(
        emitMarker,
        "    this.emitPeers();\n    this.notifyResetListeners('peer-joined');\n    this.maybeSendBusinessHello();",
      );
      return out;
    },
  },
  {
    name: "M3 S5: onConsole 改回返回 false",
    file: "pages/WebRemotePage.ets",
    apply(src) {
      const marker = "              this.onConsoleMessage(event.message);\n              // S5：返回 true 抑制系统默认 console 输出；只保留本页脱敏的 level/line/len 日志。\n              return true;";
      assert.ok(src.includes(marker), "M3 anchor missing");
      return src.replace(marker, "              this.onConsoleMessage(event.message);\n              return false;");
    },
  },
  {
    name: "M4 安全: 把 setWebDebuggingAccess(false) 改成 true",
    file: "pages/WebRemotePage.ets",
    apply(src) {
      const marker = "webview.WebviewController.setWebDebuggingAccess(false)";
      assert.ok(src.includes(marker), "M4 anchor missing");
      return src.replace(marker, "webview.WebviewController.setWebDebuggingAccess(true)");
    },
  },
  {
    name: "M5 V2: 注入一个 V1 @State 装饰器",
    file: "pages/WebRemotePage.ets",
    apply(src) {
      const marker = "@ComponentV2\nexport struct WebRemotePage {";
      assert.ok(src.includes(marker), "M5 anchor missing");
      return src.replace(marker, "@ComponentV2\nexport struct WebRemotePage {\n  @State legacyProbe: number = 0;");
    },
  },
  {
    name: "M6 安全: 去掉 onLoadIntercept 白名单回调名",
    file: "pages/WebRemotePage.ets",
    apply(src) {
      const marker = "private onLoadIntercept(url: string): boolean {";
      assert.ok(src.includes(marker), "M6 anchor missing");
      return src.replace(marker, "private loadAllowedProbe(url: string): boolean {");
    },
  },
  {
    name: "M7 S8: 非 canonical/超 chunk 违例改回 seq-gap",
    file: "model/webtunnel.ets",
    apply(src) {
      const marker = "      // 非 canonical base64 / 超过 chunkBytes：client-abort（与 Kotlin/参考实现一致）。\n      this.localAbortStream(stream, 'client-abort');";
      assert.ok(src.includes(marker), "M7 anchor missing");
      return src.replace(
        marker,
        "      // 非 canonical base64 / 超过 chunkBytes：client-abort（与 Kotlin/参考实现一致）。\n      this.localAbortStream(stream, 'seq-gap');",
      );
    },
  },
  {
    name: "M8 外观: 去掉 darkMode(WebDarkMode.Auto)（网页永远浅色）",
    file: "pages/WebRemotePage.ets",
    apply(src) {
      const marker = "            .darkMode(WebDarkMode.Auto)\n";
      assert.ok(src.includes(marker), "M8 anchor missing");
      return src.replace(marker, "");
    },
  },
  {
    name: "M9 缓存: deriveWebAssetCacheKey 丢掉 host identity（channel）",
    file: "model/webassetcache-plan.ts",
    apply(src) {
      const marker = "  return hostIdentity.length.toString() + ':' + hostIdentity + '|' + target.length.toString() + ':' + target +\n    '|' + ae.length.toString() + ':' + ae;";
      assert.ok(src.includes(marker), "M9 anchor missing");
      return src.replace(marker, "  return target.length.toString() + ':' + target +\n    '|' + ae.length.toString() + ':' + ae;");
    },
  },
  {
    name: "M10 网络状态: 把派发脚本改成 offline（把页面骗成离线）",
    file: "pages/WebRemotePage.ets",
    apply(src) {
      const marker = `const JS_DISPATCH_ONLINE: string = 'window.dispatchEvent(new Event("online"))';`;
      assert.ok(src.includes(marker), "M10 anchor missing");
      return src.replace(marker, `const JS_DISPATCH_ONLINE: string = 'window.dispatchEvent(new Event("offline"))';`);
    },
  },
  {
    name: "M11 缓存持久化: decode 跳过 checksum 校验",
    file: "model/webassetcache-plan.ts",
    apply(src) {
      const marker = "  if (storedChecksum !== computedChecksum) {\n    return null;\n  }";
      assert.ok(src.includes(marker), "M11 anchor missing");
      return src.replace(marker, "  if (false && storedChecksum !== computedChecksum) {\n    return null;\n  }");
    },
  },
];

// 0) 干净副本必须绿。
const cleanRoot = mkdtempSync(join(tmpdir(), "dshrc-arkts-clean-"));
try {
  cpSync(APP_ETS, cleanRoot, { recursive: true });
  const clean = runTest(cleanRoot);
  assert.equal(clean.status, 0, `clean copy contract test must pass:\n${clean.stdout}\n${clean.stderr}`);
  console.log("ok: clean copy passes");
} finally {
  rmSync(cleanRoot, { recursive: true, force: true });
}

let failed = 0;
const results = [];
for (const m of mutations) {
  const root = mkdtempSync(join(tmpdir(), "dshrc-arkts-mut-"));
  try {
    cpSync(APP_ETS, root, { recursive: true });
    const f = join(root, m.file);
    const original = readFileSync(f, "utf8");
    const mutated = m.apply(original);
    assert.notEqual(mutated, original, `${m.name}: mutation did not change source`);
    writeFileSync(f, mutated, "utf8");
    const r = runTest(root);
    if (r.status === 0) {
      failed += 1;
      results.push(`FAIL(MUTANT SURVIVED): ${m.name}`);
      console.log(`FAIL(MUTANT SURVIVED): ${m.name}`);
    } else {
      const why = firstError(r.stderr);
      results.push(`ok(killed): ${m.name} → ${why}`);
      console.log(`ok(killed): ${m.name} → ${why}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

assert.equal(failed, 0, `${failed} mutant(s) survived`);
console.log(`web-tunnel-mutation-test: PASS (${mutations.length} mutations, all killed)`);
