/*
 * Copyright (c) 2026 dukedsh.
 * dsh-remote-control-app「网页遥控」协调器（契约 §5.15.6，v1.4.0）。
 *
 * 组合 WebTunnelClient + LoopbackProxy，并管理前台/页面生命周期：
 *  - 页面显示且 App 在前台：启动回环代理并 web.session；成功后输出 entryUrl 供 WebView 加载。
 *  - 页面隐藏 / App 退后台：拆全部流、发 web.close、停代理；回前台重新 web.session 并重载页面。
 *  - 链路断开/重连/配对轮换（link reset）：立即静默销毁全部流、停代理，页面显示「连接已断开」；
 *    链路重新 online 后自动重新 web.session。
 *  - web-unavailable（六种原因）或 401 重放仍 unauthorized：本链路代次标记不可用 → 首页隐藏入口，
 *    页面回落原生 UI；仅新链路代次（link reset）重置该判定。
 */
import { EventPost } from 'eventpost';
import { common } from '@kit.AbilityKit';
import { connectionStore, RemoteProfile } from './connections';
import { dshrcLink } from './link';
import { EVT_LINK_PEERS, EVT_LINK_STATE, postWebRemoteState } from './events';
import { logDshrc } from './logger';
import { LoopbackProxy, LoopbackProxyStats } from './loopbackproxy';
import { WebAssetCache, WebAssetCacheStats } from './webassetcache';
import { isWebUnavailableMessage, WebTunnelClient, WebTunnelSession } from './webtunnel';

const TAG: string = 'dshrc-webremote';

export type WebRemoteState = 'idle' | 'starting' | 'ready' | 'failed' | 'disconnected' | 'unavailable' | 'stopped';

/** 页面/首页读取的快照（值拷贝；不暴露 bearer/prefix/headers）。 */
export interface WebRemoteSnapshot {
  state: WebRemoteState;
  reason: string;
  url: string;
  /** 不可用事件序号：首页用它只在状态新变化时 toast 一次。 */
  unavailableSeq: number;
}

/** 把不可用/失败 reason 映射为中文提示（原始六种 reason 仍由调用方一并显示便于排障）。 */
export function describeWebRemoteReason(raw: string): string {
  if (raw === 'no-webserver') {
    return '主机未开启可用的 Web 服务';
  }
  if (raw === 'no-connection') {
    return '主机的 connection 服务不可用';
  }
  if (raw === 'disabled') {
    return '主机已禁用网页隧道';
  }
  if (raw === 'no-auth-provider') {
    return '主机鉴权提供者不可用';
  }
  if (raw === 'not-ready') {
    return '主机链路尚未就绪';
  }
  if (raw === 'relay-no-volatile') {
    return '当前中继不支持 Web 隧道（旧版中继）';
  }
  if (raw === 'unauthorized') {
    return '网页会话鉴权失败（401）';
  }
  if (raw === 'request-timeout') {
    return '建立网页会话超时';
  }
  if (raw === 'host-offline') {
    return '主机尚未上线或链路未就绪';
  }
  if (raw === 'link-offline') {
    return '与主机的连接已断开';
  }
  if (raw === 'proxy-bind-failed') {
    return '本机回环代理启动失败';
  }
  if (raw === 'web-session-failed' || raw === 'web-session-invalid') {
    return '建立网页会话失败';
  }
  return '网页遥控暂时不可用';
}

function logToken(s: string): string {
  if (/^[A-Za-z0-9_.:-]{1,80}$/.test(s)) {
    return s;
  }
  return 'other';
}

export class WebRemoteController {
  private tunnel: WebTunnelClient = new WebTunnelClient(dshrcLink);
  /** 不可变静态资源内存缓存：跨页面会话持有，key 含宿主身份（远程档案 channel）。 */
  private assetCache: WebAssetCache = new WebAssetCache();
  private proxy: LoopbackProxy | null = null;
  /** 最近一个代理实例（已停止也可读安全计数；供 page-end/失败/重试/重开日志使用）。 */
  private lastStatsProxy: LoopbackProxy | null = null;
  private state: WebRemoteState = 'idle';
  private reason: string = '';
  private url: string = '';
  /** 本链路代次被判不可用的原因（空串 = 可用）；新链路代次（link reset）清空。 */
  private unavailableReason: string = '';
  private unavailableSeq: number = 0;
  private pageActive: boolean = false;
  private appForeground: boolean = true;
  /** 启动/停止代次：迟到的异步 start 结果一律丢弃，不得改写新状态或关掉新会话。 */
  private runToken: number = 0;

  constructor() {
    // 先注册 link 重置监听（TunnelClient 已在其构造时注册，负责先静默清流）。
    dshrcLink.addResetListener((reason: string): void => {
      this.handleLinkReset(reason);
    });
    // 非组件单例订阅链路状态；sticky 补收最近一次（初始化早于链路时也能拿到状态）。
    EventPost.getDefault().on(EVT_LINK_STATE, (s: string): void => {
      this.handleLinkState(s);
    }, true);
    // host 重新上线（peer-left/peer-joined 会触发 link reset）：页面处于断线态时自动重开会话。
    EventPost.getDefault().on(EVT_LINK_PEERS, (hostOnline: boolean): void => {
      const hostOfflineRetry: boolean = this.state === 'failed' && this.reason === 'host-offline';
      if (hostOnline === true && this.pageActive && this.appForeground &&
        (this.state === 'disconnected' || hostOfflineRetry) && this.unavailableReason.length === 0) {
        this.start();
      }
    }, false);
  }

  /**
   * 绑定应用上下文（EntryAbility.onCreate 调用一次）：把 filesDir 下的持久化目录交给缓存。
   * 未调用/取不到目录/初始化失败时缓存保持纯内存；本方法绝不抛出。
   */
  attachContext(context: common.Context): void {
    try {
      const filesDir: string = context.filesDir;
      if (filesDir.length > 0) {
        this.assetCache.attachStorage(filesDir + '/web-asset-cache');
      }
    } catch (e) {
      // 拿不到沙箱目录：保持纯内存缓存，不影响网页遥控主链路。
    }
  }

  snapshot(): WebRemoteSnapshot {
    return {
      state: this.state,
      reason: this.reason,
      url: this.url,
      unavailableSeq: this.unavailableSeq
    };
  }

  /**
   * 首页入口显隐：仅当链路在线、中继 caps 含 volatile、且本链路代次未被判不可用时显示。
   * 原生 UI 始终保留为兜底；入口不在「不可用」状态后靠新链路代次重新判定。
   */
  entryVisible(): boolean {
    if (dshrcLink.getState() !== 'online') {
      return false;
    }
    if (dshrcLink.getRelayCaps().indexOf('volatile') < 0) {
      return false;
    }
    return this.unavailableReason.length === 0;
  }

  /** 页面显示（hrouter onAppear/onShown，可重复触发；幂等）。 */
  onPageShown(): void {
    this.pageActive = true;
    if (!this.appForeground) {
      return;
    }
    if (this.state === 'ready' || this.state === 'starting') {
      postWebRemoteState(this.state);
      return;
    }
    if (this.unavailableReason.length > 0 && this.state === 'unavailable') {
      postWebRemoteState(this.state);
      return;
    }
    this.start();
  }

  /** 页面隐藏 / 退出：拆全部流、发 web.close、停代理。 */
  onPageHidden(): void {
    this.pageActive = false;
    this.runToken += 1;
    this.logSafeStats('page-hidden');
    this.stopTransport(true);
    this.url = '';
    const keepUnavailable: boolean = this.unavailableReason.length > 0;
    this.state = keepUnavailable ? 'unavailable' : 'idle';
    this.reason = keepUnavailable ? this.unavailableReason : '';
    postWebRemoteState(this.state);
    this.logState('page-hidden');
  }

  /** 页面「重试」（链路断开状态）：重新启动代理并 web.session。 */
  retry(): void {
    if (!this.pageActive || !this.appForeground) {
      return;
    }
    if (this.unavailableReason.length > 0) {
      postWebRemoteState(this.state);
      return;
    }
    this.logSafeStats('retry');
    this.runToken += 1;
    this.stopTransport(false);
    this.start();
  }

  /** App 退后台（EntryAbility.onBackground）：拆全部流、web.close、停代理。 */
  onAppBackground(): void {
    if (!this.appForeground) {
      return;
    }
    this.appForeground = false;
    if (!this.pageActive) {
      return;
    }
    this.runToken += 1;
    this.logSafeStats('app-background');
    this.stopTransport(true);
    this.url = '';
    if (this.unavailableReason.length === 0) {
      this.state = 'stopped';
      this.reason = '';
      postWebRemoteState(this.state);
      this.logState('app-background');
    }
  }

  /** App 回前台（EntryAbility.onForeground）：重新 web.session；页面收到新 url 后重载。 */
  onAppForeground(): void {
    if (this.appForeground) {
      return;
    }
    this.appForeground = true;
    if (!this.pageActive) {
      return;
    }
    if (this.unavailableReason.length > 0) {
      postWebRemoteState(this.state);
      return;
    }
    if (dshrcLink.getState() !== 'online') {
      this.url = '';
      this.state = 'disconnected';
      this.reason = 'link-offline';
      postWebRemoteState(this.state);
      this.logState('app-foreground-offline');
      return;
    }
    this.start();
  }

  /** App 启动/重连后链路 online：非页面态刷新入口显隐；页面态自动重启。 */
  private handleLinkState(state: string): void {
    if (typeof state !== 'string') {
      return;
    }
    if (state !== 'online') {
      // link reset 监听已负责停代理/清不可用标记；这里只确保页面极早收到断开提示。
      if (this.pageActive && this.appForeground && this.proxy !== null) {
        this.runToken += 1;
        this.stopTransport(false);
        this.url = '';
        this.state = 'disconnected';
        this.reason = 'link-offline';
        postWebRemoteState(this.state);
      }
      return;
    }
    if (!this.pageActive || !this.appForeground) {
      this.refreshIdleAvailability();
      postWebRemoteState(this.state);
      return;
    }
    if (this.unavailableReason.length > 0) {
      postWebRemoteState(this.state);
      return;
    }
    if (this.state === 'ready' || this.state === 'starting') {
      return;
    }
    this.start();
  }

  /** 非页面态（首页）按当前链路代次判定：中继无 volatile 直接判 relay-no-volatile 并隐藏入口。 */
  private refreshIdleAvailability(): void {
    if (dshrcLink.getState() !== 'online') {
      return;
    }
    if (dshrcLink.getRelayCaps().indexOf('volatile') < 0) {
      if (this.unavailableReason !== 'relay-no-volatile' || this.state !== 'unavailable') {
        this.markUnavailable('relay-no-volatile');
      }
    }
  }

  /** 链路代次失效 / 重连 / peer-left / host 重连：立即静默销毁全部流并停代理。 */
  private handleLinkReset(reason: string): void {
    const hadPage: boolean = this.pageActive;
    this.runToken += 1;
    this.stopTransport(false);
    this.url = '';
    // 不可用判定只对「本链路代次」有效；新代次重新判定（契约 §5.15.6 入口与回落）。
    this.unavailableReason = '';
    if (hadPage && this.appForeground) {
      this.state = 'disconnected';
      this.reason = 'link-offline';
    } else if (hadPage) {
      this.state = 'stopped';
      this.reason = '';
    } else {
      this.state = 'idle';
      this.reason = '';
    }
    postWebRemoteState(this.state);
    // 契约可观测性要求：链路 reset 只记一条原因字符串（不带统计/请求内容/query）。
    logDshrc(TAG, 'info', 'link reset reason=' + logToken(reason));
  }

  private logState(where: string): void {
    logDshrc(TAG, 'info', 'web remote ' + where + ' state=' + this.state +
      ' reason=' + logToken(this.reason));
  }

  private stopTransport(sendClose: boolean): void {
    const p: LoopbackProxy | null = this.proxy;
    this.proxy = null;
    if (p !== null) {
      this.lastStatsProxy = p;
      p.stop(sendClose);
    } else if (sendClose && this.tunnel.hasSession()) {
      this.tunnel.closeSession();
    } else if (!sendClose) {
      this.tunnel.reset('stopped');
    }
  }

  private markUnavailable(reason: string): void {
    this.unavailableReason = reason;
    this.unavailableSeq += 1;
    this.state = 'unavailable';
    this.reason = reason;
    this.url = '';
    postWebRemoteState(this.state);
    // 契约可观测性要求：unavailable 只记一条原因字符串（六种 web-unavailable / unauthorized）。
    logDshrc(TAG, 'warn', 'web unavailable reason=' + logToken(reason));
  }

  /**
   * 可观测性（v1.4.0 补订）：把回环代理安全计数写入 App 日志。
   * 只输出计数/流数与 gate 拒绝的 pathname 前缀（? 之前）；绝不输出 bearer、请求头、请求体、
   * 响应体、query。页面在首次/每次主文档加载成功与加载失败时调用；控制器在重试/重开会话时调用。
   */
  logSafeStats(where: string): void {
    const p: LoopbackProxy | null = this.proxy !== null ? this.proxy : this.lastStatsProxy;
    if (p === null) {
      const cs: WebAssetCacheStats = this.assetCache.stats();
      logDshrc(TAG, 'info', 'webstats where=' + logToken(where) +
        ' requests=0 responses=0 wsUpgrades=0 gateRejected=0 replays=0' +
        ' aborts=client-abort:0,client-reset:0,client-stall:0,client-idle:0,seq-gap:0,unknown-stream:0,other:0' +
        ' bytesUp=0 bytesDown=0 activeStreams=0 queued=0 bufferOverflows=0' +
        ' cacheHits=' + cs.hits.toString() + ' cacheStores=' + cs.stores.toString() +
        ' cacheBytes=' + cs.bytes.toString() + ' gateRejectedPaths=[]');
      return;
    }
    if (this.proxy !== null) {
      this.lastStatsProxy = p;
    }
    this.logProxyStats(p, where);
  }

  private logProxyStats(proxy: LoopbackProxy, where: string): void {
    const s: LoopbackProxyStats = proxy.stats();
    const ab = s.abortsByReason;
    const aborts: string = 'client-abort:' + ab.clientAbort.toString() +
      ',client-reset:' + ab.clientReset.toString() +
      ',client-stall:' + ab.clientStall.toString() +
      ',client-idle:' + ab.clientIdle.toString() +
      ',seq-gap:' + ab.seqGap.toString() +
      ',unknown-stream:' + ab.unknownStream.toString() +
      ',other:' + ab.other.toString();
    // gateRejectedPaths 仅 pathname（? 之前），不含 header/body/query/bearer。
    logDshrc(TAG, 'info', 'webstats where=' + logToken(where) +
      ' requests=' + s.requests.toString() +
      ' responses=' + s.responses.toString() +
      ' wsUpgrades=' + s.wsUpgrades.toString() +
      ' gateRejected=' + s.gateRejected.toString() +
      ' replays=' + s.replays.toString() +
      ' aborts=' + aborts +
      ' bytesUp=' + s.bytesUp.toString() +
      ' bytesDown=' + s.bytesDown.toString() +
      ' activeStreams=' + s.activeStreams.toString() +
      ' queued=' + s.queued.toString() +
      ' bufferOverflows=' + s.bufferOverflows.toString() +
      ' cacheHits=' + s.cacheHits.toString() +
      ' cacheStores=' + s.cacheStores.toString() +
      ' cacheBytes=' + s.cacheBytes.toString() +
      ' gateRejectedPaths=' + JSON.stringify(s.gateRejectedPaths));
  }

  private start(): void {
    if (!this.pageActive || !this.appForeground) {
      return;
    }
    if (dshrcLink.getState() !== 'online') {
      this.url = '';
      this.state = 'disconnected';
      this.reason = 'link-offline';
      postWebRemoteState(this.state);
      return;
    }
    if (dshrcLink.getRelayCaps().indexOf('volatile') < 0) {
      this.markUnavailable('relay-no-volatile');
      return;
    }
    const token: number = this.runToken + 1;
    this.runToken = token;
    // 每次（重）开会话前记录上一实例的安全计数（信息不含任何请求内容）。
    this.logSafeStats('session-start');
    // 清掉可能残留的上一轮代理/会话（静默；旧 token 已失效）。
    this.stopTransport(false);
    this.url = '';
    this.reason = '';
    this.state = 'starting';
    postWebRemoteState(this.state);
    this.logState('starting');
    this.tunnel.openSession().then((session: WebTunnelSession): Promise<void> => {
      if (token !== this.runToken) {
        // 旧启动已过期：仅当该会话仍是当前会话时才发 web.close（不误关新启动建立的会话）。
        this.tunnel.closeSessionIf(session);
        return Promise.resolve();
      }
      // 宿主身份 = 当前远程档案的配对 channel（真实配对 API）；拿不到则空串 → 缓存禁用。
      const profile: RemoteProfile | undefined = connectionStore.activeProfile();
      const hostIdentity: string = profile !== undefined ? profile.channel.trim() : '';
      // 首次使用（代理构造）才懒加载磁盘缓存；未绑定 context 时为无操作。
      this.assetCache.ensureLoaded();
      const proxy: LoopbackProxy = new LoopbackProxy(this.tunnel, (r: string): void => {
        this.onProxyFatal(token, r);
      }, this.assetCache, hostIdentity);
      this.proxy = proxy;
      return proxy.start().then((): void => {
        if (token !== this.runToken || this.proxy !== proxy) {
          // 过期结果：只丢弃本实例的监听/连接，绝不触碰共享 TunnelClient（可能已属于新会话）。
          proxy.discard();
          return;
        }
        this.url = proxy.entryUrl();
        this.reason = '';
        this.state = 'ready';
        postWebRemoteState(this.state);
        this.logState('ready');
      });
    }).catch((e: Error): void => {
      if (token !== this.runToken) {
        return;
      }
      const msg: string = e !== null && e !== undefined && e.message !== undefined && e.message.length > 0 ?
        e.message : 'web-session-failed';
      this.stopTransport(false);
      this.logSafeStats('session-failed');
      this.url = '';
      if (isWebUnavailableMessage(msg)) {
        this.markUnavailable(msg);
      } else {
        this.state = 'failed';
        this.reason = msg;
        postWebRemoteState(this.state);
        this.logState('failed');
      }
    });
  }

  private onProxyFatal(token: number, reason: string): void {
    if (token !== this.runToken) {
      return;
    }
    // 代理在自己内部已完成拆流/关监听；这里只清引用并更新页面/入口状态。
    const deadProxy: LoopbackProxy | null = this.proxy;
    if (deadProxy !== null) {
      this.lastStatsProxy = deadProxy;
      this.logProxyStats(deadProxy, 'fatal');
    }
    this.proxy = null;
    this.url = '';
    if (reason === 'unauthorized' || isWebUnavailableMessage(reason)) {
      this.markUnavailable(reason);
    } else {
      this.state = 'failed';
      this.reason = reason;
      postWebRemoteState(this.state);
      this.logState('proxy-fatal');
    }
  }
}

/** 全局单例（首页入口、网页遥控页、EntryAbility 前台生命周期共用）。 */
export const webRemote: WebRemoteController = new WebRemoteController();
