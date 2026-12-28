/*
 * Copyright (c) 2026 dukedsh.
 * Web 隧道回环代理纯规划逻辑（契约 §5.15.6，v1.4.0；2026-12-25 设备验证补订）。
 *
 * 本文件是**纯 TypeScript**（不依赖 @kit.* / 平台 API），同时被：
 *  - entry/src/main/ets/model/loopbackproxy.ets（ArkTS 生产路径）
 *  - app/web-tunnel-contract-test.mjs（Node 行为回归 + 与 e2e/loopback-proxy.mjs 对拍）
 * 引用。规则改动必须两侧同步，不要把逻辑复制回 loopbackproxy.ets。
 *
 * 覆盖：
 *  1) gateHttpRequest：Host 精确匹配、前缀规则、CONNECT/`//`/绝对形式归一化、CL/TE 解析 →
 *     400/404 门禁结果（含只到 `?` 之前的诊断 path）或上游 tunnel.head 与请求体计划。
 *  2) parseResponseHead / rewriteResponseHead：响应头逐字回传 + 仅三处允许改动
 *     （删 Set-Cookie/Set-Cookie2 含 obs-fold 续行、绝对 Location 改写、Connection: close 兜底）。
 *  3) TunnelChunkedParser：chunked 请求体原始分帧边界状态机（只判界，不重编码）。
 */

/** 401/unknown-stream 重放请求体的最大捕获字节数（契约 §5.15.6）。 */
export const REPLAY_BODY_LIMIT: number = 256 * 1024;

/**
 * 回环侧缓冲硬上限（契约 §5.15.6 补订 / 审查 S4）：
 * 排队请求体 `pendingBody` + `WebTunnelStream.queue` + keep-alive `headerBuf`
 * 三者合计不得超过 8MiB；超限即 abort(client-abort) + 浏览器 502/断连并计一次超限统计。
 */
export const MAX_BUFFERED_BYTES: number = 8 * 1024 * 1024;

/** gateRejectedPaths 单条路径最大字符数（与 e2e 参考实现一致）。 */
export const MAX_GATE_PATH_CHARS: number = 256;

/** chunked 分块大小行 / trailer 行最大长度（协议防御上限）。 */
export const MAX_CHUNK_LINE_BYTES: number = 65536;

const TOKEN_RE: RegExp = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEX_RE: RegExp = /^[0-9a-fA-F]+$/;
const CTL_RE: RegExp = /[\x00-\x20\x7f]/;
const STATUS_LINE_RE: RegExp = /^HTTP\/1\.[01] ([0-9]{3})(?: .*)?$/;

/** 门禁结果（成功与拒绝共用一张扁平结构，ArkTS 不使用联合返回类型）。 */
export interface TunnelGateDecision {
  ok: boolean;
  status: number;
  reason: string;
  /** 拒绝时：诊断用 pathname（只到 `?` 之前、≤256 字符）；成功时 = 剥前缀后的 path。 */
  path: string;
  method: string;
  /** 归一化后的 origin-form target（含 query）。 */
  target: string;
  strippedPath: string;
  strippedTarget: string;
  tunnelHead: string;
  headerLines: string[];
  isWs: boolean;
  connClose: boolean;
  bodyMode: string; // none | length | chunked
  bodyRemaining: number;
  bodyComplete: boolean;
}

interface ParsedRequestLine {
  method: string;
  rawTarget: string;
  version: string;
  headerLines: string[];
  headerMap: Map<string, string[]>;
}

function emptyDecision(ok: boolean, status: number, reason: string, path: string): TunnelGateDecision {
  return {
    ok: ok,
    status: status,
    reason: reason,
    path: path,
    method: '',
    target: '',
    strippedPath: '',
    strippedTarget: '',
    tunnelHead: '',
    headerLines: [],
    isWs: false,
    connClose: false,
    bodyMode: 'none',
    bodyRemaining: 0,
    bodyComplete: false
  };
}

function rejectDecision(status: number, reason: string, path: string): TunnelGateDecision {
  return emptyDecision(false, status, reason, path);
}

/** 单值头是否包含指定 token（逗号分隔、大小写不敏感）。 */
export function headerHasToken(values: string[], token: string): boolean {
  const want: string = token.toLowerCase();
  for (let i: number = 0; i < values.length; i++) {
    const parts: string[] = values[i].split(',');
    for (let k: number = 0; k < parts.length; k++) {
      if (parts[k].trim().toLowerCase() === want) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 从 target 提取诊断 path：绝对形式取 pathname，其余截到 `?` 之前；≤256 字符。
 * 绝不包含 query / header / body / bearer。
 */
export function gatePathOfTarget(rawTarget: string): string {
  let raw: string = typeof rawTarget === 'string' ? rawTarget : '';
  if (raw === '') {
    return '';
  }
  let path: string = raw;
  if (/^https?:\/\//i.test(raw)) {
    const schemeEnd: number = raw.indexOf('://');
    const after: string = raw.substring(schemeEnd + 3);
    let end: number = after.length;
    for (let i: number = 0; i < after.length; i++) {
      const ch: string = after[i];
      if (ch === '/' || ch === '?' || ch === '#') {
        end = i;
        break;
      }
    }
    const rest: string = after.substring(end);
    if (rest.length === 0) {
      path = '/';
    } else if (rest.startsWith('/')) {
      const q: number = rest.indexOf('?');
      const hash: number = rest.indexOf('#');
      let cut: number = rest.length;
      if (q >= 0 && q < cut) {
        cut = q;
      }
      if (hash >= 0 && hash < cut) {
        cut = hash;
      }
      path = rest.substring(0, cut);
    } else {
      path = '/';
    }
  } else {
    const q: number = raw.indexOf('?');
    path = q >= 0 ? raw.substring(0, q) : raw;
  }
  if (path.length > MAX_GATE_PATH_CHARS) {
    path = path.substring(0, MAX_GATE_PATH_CHARS);
  }
  return path;
}

/** 畸形请求头无法完整解析时，从首行尽量提取 target 的诊断 path（不含 query）。 */
export function bestEffortGatePath(rawHead: string): string {
  const text: string = typeof rawHead === 'string' ? rawHead : '';
  const firstLine: string = text.split('\r\n')[0];
  if (!firstLine) {
    return '';
  }
  const parts: string[] = firstLine.split(' ');
  return parts.length >= 2 ? gatePathOfTarget(parts[1]) : '';
}

/** 绝对形式（http/https）归一化成 origin-form；拒绝 `//` 开头、非 http(s) 与怪异形式。 */
export function normalizeTarget(raw: string): string | null {
  if (typeof raw !== 'string' || raw === '') {
    return null;
  }
  if (raw.startsWith('//')) {
    return null;
  }
  if (raw.startsWith('/')) {
    return raw;
  }
  if (!/^https?:\/\//i.test(raw)) {
    return null;
  }
  const schemeEnd: number = raw.indexOf('://');
  const after: string = raw.substring(schemeEnd + 3);
  if (after.length === 0) {
    return null;
  }
  let authEnd: number = after.length;
  for (let i: number = 0; i < after.length; i++) {
    const ch: string = after[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      authEnd = i;
      break;
    }
  }
  const authority: string = after.substring(0, authEnd);
  if (authority.length === 0 || CTL_RE.test(authority)) {
    return null;
  }
  let rest: string = after.substring(authEnd);
  if (rest.length === 0) {
    rest = '/';
  } else if (rest.startsWith('?') || rest.startsWith('#')) {
    rest = '/' + rest;
  }
  const hash: number = rest.indexOf('#');
  if (hash >= 0) {
    rest = rest.substring(0, hash); // URL.pathname + URL.search 不含 hash
  }
  if (!rest.startsWith('/') || rest.startsWith('//')) {
    return null;
  }
  return rest;
}

function parseRequestHead(rawHead: string): ParsedRequestLine | null {
  if (typeof rawHead !== 'string' || !rawHead.endsWith('\r\n\r\n')) {
    return null;
  }
  const body: string = rawHead.substring(0, rawHead.length - 4);
  const lines: string[] = body.split('\r\n');
  if (lines.length === 0) {
    return null;
  }
  const reqLine: string = lines[0];
  const m: RegExpExecArray | null = /^([^ ]+) ([^ ]+) ([^ ]+)$/.exec(reqLine);
  if (m === null) {
    return null;
  }
  const method: string = m[1];
  const rawTarget: string = m[2];
  const version: string = m[3];
  if (!TOKEN_RE.test(method)) {
    return null;
  }
  if (CTL_RE.test(rawTarget)) {
    return null;
  }
  const headerLines: string[] = lines.slice(1);
  const headerMap: Map<string, string[]> = new Map<string, string[]>();
  for (let i: number = 0; i < headerLines.length; i++) {
    const line: string = headerLines[i];
    // obs-fold（以 SP/HTAB 开头）在请求头中非法；头名与冒号之间不得有空白（RFC 9110）。
    if (line.startsWith(' ') || line.startsWith('\t')) {
      return null;
    }
    const colon: number = line.indexOf(':');
    if (colon <= 0) {
      return null;
    }
    const rawName: string = line.substring(0, colon);
    if (!TOKEN_RE.test(rawName)) {
      return null;
    }
    const name: string = rawName.toLowerCase();
    const value: string = line.substring(colon + 1).trim();
    if (value.indexOf('\0') >= 0) {
      return null;
    }
    const arr: string[] | undefined = headerMap.get(name);
    if (arr === undefined) {
      headerMap.set(name, [value]);
    } else {
      arr.push(value);
    }
  }
  return {
    method: method,
    rawTarget: rawTarget,
    version: version,
    headerLines: headerLines,
    headerMap: headerMap
  };
}

/**
 * 门禁判定 + 上游 tunnel.head 构造（契约 §5.15.6，2026-12-25 状态码统一补订）：
 *  - 畸形请求头 / 非 HTTP/1.1 / 非法 CL / 非 chunked 的 TE → 400；
 *  - CONNECT（大小写不敏感）、Host 不符、target 非法、无前缀、`//` → 404；
 *  - 全部拒绝都不开流、路径只记到 `?` 之前（≤256 字符）。
 */
export function gateHttpRequest(rawHead: string, port: number, prefix: string): TunnelGateDecision {
  const parsed: ParsedRequestLine | null = parseRequestHead(rawHead);
  if (parsed === null) {
    return rejectDecision(400, 'malformed-head', bestEffortGatePath(rawHead));
  }
  const method: string = parsed.method;
  const rawTarget: string = parsed.rawTarget;
  const diagPath: string = gatePathOfTarget(rawTarget);
  if (method.toUpperCase() === 'CONNECT') {
    return rejectDecision(404, 'connect', diagPath);
  }
  if (parsed.version !== 'HTTP/1.1') {
    return rejectDecision(400, 'bad-version', diagPath);
  }
  const hostVals: string[] = parsed.headerMap.get('host') ?? [];
  if (hostVals.length !== 1 || hostVals[0] !== ('127.0.0.1:' + port.toString())) {
    return rejectDecision(404, 'host-mismatch', diagPath);
  }
  const target: string | null = normalizeTarget(rawTarget);
  if (target === null) {
    return rejectDecision(404, 'bad-target', diagPath);
  }
  const qIdx: number = target.indexOf('?');
  const pathOnly: string = qIdx >= 0 ? target.substring(0, qIdx) : target;
  const prefixBase: string = '/' + prefix;
  let strippedPath: string;
  if (pathOnly === prefixBase) {
    strippedPath = '/';
  } else if (pathOnly.startsWith(prefixBase + '/')) {
    strippedPath = pathOnly.substring(prefixBase.length);
  } else {
    return rejectDecision(404, 'no-prefix', diagPath);
  }
  if (!strippedPath.startsWith('/') || strippedPath.startsWith('//')) {
    return rejectDecision(404, 'double-slash', diagPath);
  }
  const isWs: boolean = headerHasToken(parsed.headerMap.get('upgrade') ?? [], 'websocket');
  const connClose: boolean = headerHasToken(parsed.headerMap.get('connection') ?? [], 'close');

  let bodyMode: string = 'none';
  let bodyRemaining: number = 0;
  const te: string[] | undefined = parsed.headerMap.get('transfer-encoding');
  if (te !== undefined) {
    // 补订：非 chunked 的 Transfer-Encoding → 400（不能篡改/忽略编码后转发）。
    const tokens: string[] = [];
    for (let i: number = 0; i < te.length; i++) {
      const parts: string[] = te[i].split(',');
      for (let k: number = 0; k < parts.length; k++) {
        const t: string = parts[k].trim().toLowerCase();
        if (t !== '') {
          tokens.push(t);
        }
      }
    }
    if (tokens.length === 0 || tokens[tokens.length - 1] !== 'chunked') {
      return rejectDecision(400, 'bad-transfer-encoding', diagPath);
    }
    bodyMode = 'chunked';
  }
  // Content-Length 逐值校验（允许重复头/逗号列表，但所有数值必须一致且为非负十进制整数）；
  // 与参考实现同口径：无论是否升级请求都校验，TE chunked 优先决定 bodyMode。
  const cl: string[] | undefined = parsed.headerMap.get('content-length');
  if (cl !== undefined) {
    const values: string[] = [];
    for (let i: number = 0; i < cl.length; i++) {
      const parts: string[] = cl[i].split(',');
      for (let k: number = 0; k < parts.length; k++) {
        const trimmed: string = parts[k].trim();
        if (trimmed === '') {
          continue;
        }
        if (!/^\d+$/.test(trimmed)) {
          return rejectDecision(400, 'bad-content-length', diagPath);
        }
        values.push(trimmed);
      }
    }
    if (values.length > 1) {
      for (let i: number = 1; i < values.length; i++) {
        if (values[i] !== values[0]) {
          return rejectDecision(400, 'bad-content-length', diagPath);
        }
      }
    }
    if (bodyMode === 'none') {
      bodyMode = 'length';
      bodyRemaining = values.length > 0 ? Number(values[0]) : 0;
      if (!Number.isSafeInteger(bodyRemaining) || bodyRemaining < 0) {
        return rejectDecision(400, 'bad-content-length', diagPath);
      }
    }
  }
  const bodyComplete: boolean = isWs || bodyMode === 'none' ||
    (bodyMode === 'length' && bodyRemaining === 0);
  const query: string = qIdx >= 0 ? target.substring(qIdx) : '';
  const strippedTarget: string = strippedPath + query;
  let tunnelHead: string = method + ' ' + strippedTarget + ' HTTP/1.1\r\n';
  if (parsed.headerLines.length > 0) {
    tunnelHead += parsed.headerLines.join('\r\n') + '\r\n';
  }
  tunnelHead += '\r\n';
  return {
    ok: true,
    status: 0,
    reason: '',
    path: strippedPath,
    method: method,
    target: target,
    strippedPath: strippedPath,
    strippedTarget: strippedTarget,
    tunnelHead: tunnelHead,
    headerLines: parsed.headerLines.slice(),
    isWs: isWs,
    connClose: connClose,
    bodyMode: bodyMode,
    bodyRemaining: bodyRemaining,
    bodyComplete: bodyComplete
  };
}

// ---------------------------------------------------------------------------
// 2) 响应头解析 / 三处允许改动
// ---------------------------------------------------------------------------

export interface TunnelResponseHeader {
  raw: string;
  name: string;
  lower: string;
  value: string;
  continuation: boolean;
}

export interface TunnelResponseHeadParsed {
  statusLine: string;
  status: number;
  headers: TunnelResponseHeader[];
}

/** 解析响应头（行保持原样；obs-fold 续行保留标记）。格式非法返回 null。 */
export function parseResponseHead(rawHead: string): TunnelResponseHeadParsed | null {
  if (typeof rawHead !== 'string' || !rawHead.endsWith('\r\n\r\n')) {
    return null;
  }
  const lines: string[] = rawHead.substring(0, rawHead.length - 4).split('\r\n');
  if (lines.length === 0) {
    return null;
  }
  const m: RegExpExecArray | null = STATUS_LINE_RE.exec(lines[0]);
  if (m === null) {
    return null;
  }
  const headers: TunnelResponseHeader[] = [];
  for (let i: number = 1; i < lines.length; i++) {
    const line: string = lines[i];
    if (line.startsWith(' ') || line.startsWith('\t')) {
      headers.push({
        raw: line,
        name: '',
        lower: '',
        value: '',
        continuation: true
      });
      continue;
    }
    const colon: number = line.indexOf(':');
    if (colon <= 0) {
      return null;
    }
    const name: string = line.substring(0, colon).trim();
    const value: string = line.substring(colon + 1).trim();
    headers.push({
      raw: line,
      name: name,
      lower: name.toLowerCase(),
      value: value,
      continuation: false
    });
  }
  return {
    statusLine: lines[0],
    status: Number.parseInt(m[1], 10),
    headers: headers
  };
}

function parseAbsoluteUrl(value: string): ParsedAbsoluteUrl | null {
  if (typeof value !== 'string') {
    return null;
  }
  const m: RegExpExecArray | null = /^(https?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(value);
  if (m === null) {
    return null;
  }
  const scheme: string = m[1].toLowerCase();
  let authority: string = m[2];
  if (authority.length === 0) {
    return null;
  }
  let host: string = authority;
  const at: number = authority.lastIndexOf('@');
  if (at >= 0) {
    host = authority.substring(at + 1);
  }
  host = host.toLowerCase();
  if ((scheme === 'http' && host.endsWith(':80')) || (scheme === 'https' && host.endsWith(':443'))) {
    host = host.substring(0, host.lastIndexOf(':'));
  }
  const pathname: string = m[3].length > 0 ? m[3] : '/';
  return {
    origin: scheme + '://' + host,
    pathname: pathname,
    search: m[4] !== undefined ? m[4] : '',
    hash: m[5] !== undefined ? m[5] : ''
  };
}

interface ParsedAbsoluteUrl {
  origin: string;
  pathname: string;
  search: string;
  hash: string;
}

/** 指向 sessionOrigin 的绝对 Location → 代理前缀 URL `http://127.0.0.1:<proxyPort>/<prefix>/...`。 */
export function rewriteLocationValue(value: string, sessionOrigin: string, proxyPort: number,
  prefix: string): string {
  if (sessionOrigin === '') {
    return value;
  }
  const u: ParsedAbsoluteUrl | null = parseAbsoluteUrl(value);
  const o: ParsedAbsoluteUrl | null = parseAbsoluteUrl(sessionOrigin);
  if (u === null || o === null || u.origin !== o.origin) {
    return value;
  }
  return 'http://127.0.0.1:' + proxyPort.toString() + '/' + prefix +
    u.pathname + u.search + u.hash;
}

export interface TunnelResponseRewriteResult {
  status: number;
  /** 已按允许改动重建的完整响应头（含末尾 CRLFCRLF）。 */
  text: string;
  /** 是否应在本响应结束后关闭浏览器连接（请求 Connection: close 或无 CL/TE 且非 HEAD）。 */
  mustClose: boolean;
  hasContentLength: boolean;
  hasTransferEncoding: boolean;
  connectionClose: boolean;
}

/**
 * 响应头三处允许改动（其余逐字回传）：
 *  ① 删 Set-Cookie / Set-Cookie2 及其 obs-fold 续行；
 *  ② 指向 sessionOrigin 的绝对 Location 改写为代理前缀 URL；
 *  ③ 无 CL 且无 TE 且非 HEAD → mustClose=true，若无 Connection: close 则去掉旧 Connection 行并追加。
 */
export function rewriteResponseHead(rawHead: string, sessionOrigin: string, proxyPort: number,
  prefix: string, method: string, requestClose: boolean, interim: boolean = false): TunnelResponseRewriteResult | null {
  const parsed: TunnelResponseHeadParsed | null = parseResponseHead(rawHead);
  if (parsed === null) {
    return null;
  }
  const outLines: string[] = [];
  let dropContinuation: boolean = false;
  let hasCL: boolean = false;
  let hasTE: boolean = false;
  let connectionClose: boolean = false;
  for (let i: number = 0; i < parsed.headers.length; i++) {
    const h: TunnelResponseHeader = parsed.headers[i];
    if (h.continuation) {
      if (!dropContinuation) {
        outLines.push(h.raw);
      }
      continue;
    }
    dropContinuation = false;
    if (h.lower === 'set-cookie' || h.lower === 'set-cookie2') {
      dropContinuation = true;
      continue;
    }
    if (h.lower === 'content-length') {
      hasCL = true;
    }
    if (h.lower === 'transfer-encoding') {
      hasTE = true;
    }
    if (h.lower === 'connection') {
      if (headerHasToken([h.value], 'close')) {
        connectionClose = true;
      }
    }
    if (h.lower === 'location') {
      const next: string = rewriteLocationValue(h.value, sessionOrigin, proxyPort, prefix);
      if (next !== h.value) {
        outLines.push(h.name + ': ' + next);
      } else {
        outLines.push(h.raw);
      }
      continue;
    }
    outLines.push(h.raw);
  }
  let mustClose: boolean = requestClose === true;
  if (interim !== true && !hasCL && !hasTE && method.toUpperCase() !== 'HEAD') {
    mustClose = true;
    if (!connectionClose) {
      for (let i: number = outLines.length - 1; i >= 0; i--) {
        if (/^connection\s*:/i.test(outLines[i])) {
          outLines.splice(i, 1);
        }
      }
      outLines.push('Connection: close');
    }
  }
  const text: string = parsed.statusLine + '\r\n' + outLines.join('\r\n') + '\r\n\r\n';
  return {
    status: parsed.status,
    text: text,
    mustClose: mustClose,
    hasContentLength: hasCL,
    hasTransferEncoding: hasTE,
    connectionClose: connectionClose
  };
}

// ---------------------------------------------------------------------------
// 3) chunked 请求体原始分帧边界状态机
// ---------------------------------------------------------------------------

export interface TunnelChunkStep {
  /** 本次 feed 消耗的原始字节数（调用方原样转发前 consumed 字节）。 */
  consumed: number;
  complete: boolean;
  invalid: boolean;
}

/**
 * chunked 边界状态机：只判定边界，不改写字节。
 *  - 1 字节逐字节喂入、块大小行跨包、chunk 扩展、trailer 都支持；
 *  - 非法 chunk size / 非法 CRLF / trailer 超长 → invalid 终止（consumed 含已检查字节）。
 */
export class TunnelChunkedParser {
  private state: string = 'size'; // size | data | data-crlf | trailers | done | invalid
  private chunkRemaining: number = 0;
  private line: number[] = [];
  private crlfPos: number = 0;
  private crlfFirst: number = 0;

  reset(): void {
    this.state = 'size';
    this.chunkRemaining = 0;
    this.line = [];
    this.crlfPos = 0;
    this.crlfFirst = 0;
  }

  isDone(): boolean {
    return this.state === 'done';
  }

  isInvalid(): boolean {
    return this.state === 'invalid';
  }

  feed(data: Uint8Array): TunnelChunkStep {
    if (this.state === 'done') {
      return { consumed: 0, complete: true, invalid: false };
    }
    if (this.state === 'invalid') {
      return { consumed: 0, complete: false, invalid: true };
    }
    const n: number = data.byteLength;
    let off: number = 0;
    while (off < n && this.state !== 'done' && this.state !== 'invalid') {
      if (this.state === 'size') {
        let lineDone: boolean = false;
        while (off < n) {
          const b: number = data[off];
          off += 1;
          this.line.push(b);
          if (this.line.length > MAX_CHUNK_LINE_BYTES) {
            this.state = 'invalid';
            break;
          }
          if (b === 10) {
            lineDone = true;
            break;
          }
        }
        if (this.state === 'invalid' || !lineDone) {
          break;
        }
        const len: number = this.line.length;
        if (len < 2 || this.line[len - 2] !== 13) {
          this.state = 'invalid';
          break;
        }
        let line: string = '';
        for (let i: number = 0; i < len - 2; i++) {
          line += String.fromCharCode(this.line[i]);
        }
        this.line = [];
        const semi: number = line.indexOf(';');
        const sizeText: string = (semi >= 0 ? line.substring(0, semi) : line).trim();
        if (!HEX_RE.test(sizeText)) {
          this.state = 'invalid';
          break;
        }
        const size: number = Number.parseInt(sizeText, 16);
        if (!Number.isSafeInteger(size) || size < 0) {
          this.state = 'invalid';
          break;
        }
        if (size === 0) {
          this.state = 'trailers';
        } else {
          this.state = 'data';
          this.chunkRemaining = size;
        }
      } else if (this.state === 'data') {
        const take: number = Math.min(this.chunkRemaining, n - off);
        off += take;
        this.chunkRemaining -= take;
        if (this.chunkRemaining === 0) {
          this.state = 'data-crlf';
          this.crlfPos = 0;
          this.crlfFirst = 0;
        }
      } else if (this.state === 'data-crlf') {
        while (off < n && this.crlfPos < 2) {
          const b: number = data[off];
          off += 1;
          if (this.crlfPos === 0) {
            this.crlfFirst = b;
          }
          this.crlfPos += 1;
          if (this.crlfPos === 2) {
            if (this.crlfFirst !== 13 || b !== 10) {
              this.state = 'invalid';
              break;
            }
            this.state = 'size';
            this.crlfPos = 0;
            break; // 一对 CRLF 完成即交回外层状态机，不能把后续字节继续当 data-crlf 消费
          }
        }
      } else if (this.state === 'trailers') {
        let lineDone: boolean = false;
        while (off < n) {
          const b: number = data[off];
          off += 1;
          this.line.push(b);
          if (this.line.length > MAX_CHUNK_LINE_BYTES) {
            this.state = 'invalid';
            break;
          }
          if (b === 10) {
            lineDone = true;
            break;
          }
        }
        if (this.state === 'invalid' || !lineDone) {
          break;
        }
        const len: number = this.line.length;
        if (len < 2 || this.line[len - 2] !== 13) {
          this.state = 'invalid';
          break;
        }
        this.line = [];
        if (len === 2) {
          this.state = 'done';
          break;
        }
      }
    }
    return {
      consumed: off,
      complete: this.state === 'done',
      invalid: this.state === 'invalid'
    };
  }
}
