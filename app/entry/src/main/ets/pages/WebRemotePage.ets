/*
 * Copyright (c) 2026 dukedsh.
 * dsh-remote-control-app 网页遥控页（契约 §5.15.6，v1.4.0）。
 *
 * WebView 只加载 `http://127.0.0.1:<port>/<prefix>/`（由回环代理提供），
 * 把 DSH Web 壳原样渲染到手机；原生界面始终保留为兜底。
 *
 * 安全（§5.15.7）：
 *  - 显式 setWebDebuggingAccess(false)（后台不可远程调试）；
 *  - 不注入任何 JavaScriptProxy / JS 桥；fileAccess(false)；
 *  - 仅开启 JS 与 DOM storage；
 *  - 日志绝不输出请求头原文、响应体、bearer、页面 URL/query；console 只记级别/行号/长度。
 *
 * 外观：Web 必须 `.darkMode(WebDarkMode.Auto)`。ArkWeb 默认是 Off —— 页面的
 * `prefers-color-scheme` 恒为 light，DSH 壳「外观 → 跟随系统」在手机上就永远不生效。
 * **不开** forceDarkAccess：DSH 壳自带深色主题（body[data-ds-dark-theme]），强制反色只会弄坏配色。
 *
 * 顶栏：本页**不画原生标题栏**——DSH Web 壳自带头部，再画一条就是双标题栏。
 * 返回原生界面用系统返回键（onBackPress：先 WebView 后退，栈底退页面）；
 * 加载失败/断开时由覆盖层给「重试 / 返回原生界面」。
 *
 * 网络状态：DSH 壳的连接指示器只看 `navigator.onLine` 与 `online`/`offline` 事件——WebView
 * 自报离线（或误发 `offline`）时壳会停在「连接异常，刷新重试」等用户手点，而此时隧道其实是
 * 通的。故页面加载完成后定期用**固定常量脚本**读页面网络状态（在线布尔 + online/offline 事件
 * 计数），在「隧道就绪」时向页面派发 `online` 事件把状态纠正回以隧道为准：首次无条件一次
 * （幂等）、每出现新的 `offline` 事件必纠正、自报离线按启动窗口/安全网纠正。不是 JS 桥：
 * 脚本是编译期常量，无任何动态内容/用户数据，只计数、不读写页面数据。
 *
 * 底色：根容器在状态栏/导航条区域铺 `web_shell_bg`（与 DSH 壳 body 底色一致），避免色带；
 * 加载中/失败/断开浮层显示时回落 `bg_base`。
 *
 * 生命周期：页面显示启动代理 + web.session；隐藏/退后台拆流停代理；回前台重新开会话并重载。
 * API 20 ArkWeb 平台回调名为 onErrorReceive / onConsole（无 onRequestFailed /
 * onConsoleMessage）；页面用 onRequestFailed / onConsoleMessage 包装函数统一处理，
 * onHttpErrorReceive 同名。标题回调不再使用（无原生顶栏）。
 */
import { webview } from '@kit.ArkWeb';
import { EventPost } from 'eventpost';
import { HRouter } from 'hrouter';
import { EVT_WEB_REMOTE_STATE } from '../model/events';
import { goBack } from '../model/routes';
import { logDshrc } from '../model/logger';
import {
  FS_BODY,
  FS_CAPTION,
  FS_SMALL,
  FS_SUBTITLE,
  RADIUS_CTRL,
  SP_2,
  SP_3,
  SP_4,
  SP_5
} from '../model/theme';
import { describeWebRemoteReason, webRemote } from '../model/webremote';

const TAG: string = 'dshrc-webremote-page';

/**
 * 固定常量脚本：装一次 online/offline 计数监听（只计数），返回
 * `navigator.onLine|offline 事件数|online 事件数`（无动态内容、无用户数据）。
 */
const JS_NET_PROBE: string = '(window.__dshrcNet=window.__dshrcNet||{offline:0,online:0,t:0},' +
  'window.__dshrcNet.t||(window.__dshrcNet.t=1,' +
  'window.addEventListener("offline",function(){window.__dshrcNet.offline++}),' +
  'window.addEventListener("online",function(){window.__dshrcNet.online++})),' +
  'String(navigator.onLine)+"|"+window.__dshrcNet.offline+"|"+window.__dshrcNet.online)';
/** 固定常量脚本：向页面派发 online 事件（仅在隧道就绪而 WebView 自报离线时用）。 */
const JS_DISPATCH_ONLINE: string = 'window.dispatchEvent(new Event("online"))';
/** 在线状态轮询间隔（ms）。 */
const ONLINE_POLL_MS: number = 2000;
/** 页面加载后多久内视为「壳连接模块启动窗口」，自报离线就纠正（ms）。 */
const ONLINE_BOOT_WINDOW_MS: number = 20000;
/** 启动窗口之后的安全网间隔：仍自报离线则至少隔这么久再纠正一次（ms）。 */
const ONLINE_SAFETY_GAP_MS: number = 30000;

// hrouter 编译期扫描标记（注释形式；页面是普通 @ComponentV2 组件，wrapper 由编译器生成）。
// @Route({ name: 'web_remote' })
@ComponentV2
export struct WebRemotePage {
  private webCtrl: webview.WebviewController = new webview.WebviewController();
  @Local remoteState: string = 'idle';
  @Local reason: string = '';
  @Local webUrl: string = '';
  @Local loading: boolean = true;
  @Local loadError: string = '';
  /** Web 组件是否已挂上 controller（决定能否调用 refresh/backward）。 */
  private webAttached: boolean = false;
  /** 最近一次请求 WebView 加载的代理 URL（不写日志；用于判断是否需要 loadUrl）。 */
  private requestedUrl: string = '';
  /** 前台恢复后若 URL 恰好相同（极低概率），需显式 refresh 而不是等 src 变化。 */
  private needsReload: boolean = false;
  /** onLoadIntercept 拦截计数（只记计数/类别，绝不记 URL/port/prefix）。 */
  private blockedLoads: number = 0;
  /** navigator.onLine 轮询定时器（-1 = 未启动）。 */
  private onlineTimer: number = -1;
  /** 本次页面加载完成的时刻（ms）。 */
  private pageEndedAt: number = 0;
  /** 最近一次向页面派发 online 的时刻（ms，0 = 本次加载从未派发）。 */
  private lastOnlineDispatchAt: number = 0;
  /** 本次加载是否已记过 navigator.onLine 诊断行。 */
  private onlineLogged: boolean = false;
  /** 本次加载已成功探测的次数（每 15 次记一条心跳，证明轮询活着）。 */
  private probeCount: number = 0;
  /** 本次加载已发起的探测次数（前 3 次记详细诊断，避免刷屏）。 */
  private probeCallCount: number = 0;
  /** 上次探测看到的 offline 事件计数（增大 = 页面又收到了 offline）。 */
  private lastOfflineEvents: number = 0;
  /** 本次加载是否已记过「探测失败」告警（只记一次，不刷屏）。 */
  private probeFailedLogged: boolean = false;

  aboutToAppear(): void {
    // 安全硬要求：显式关闭 ArkWeb 远程调试（静态全局开关，必须在 Web 创建前调用）。
    try {
      webview.WebviewController.setWebDebuggingAccess(false);
    } catch (e) {
      logDshrc(TAG, 'warn', 'setWebDebuggingAccess(false) failed');
    }
    EventPost.getDefault().onFromComponent(EVT_WEB_REMOTE_STATE, this, (): void => {
      this.applySnapshot();
    });
    HRouter.registerLifecycle(this, {
      onAppear: (): void => {
        this.applySnapshot();
        webRemote.onPageShown();
      },
      onShown: (): void => {
        this.applySnapshot();
        webRemote.onPageShown();
      },
      onHidden: (): void => {
        this.handleHidden();
      },
      onDisappear: (): void => {
        this.handleHidden();
      },
      onBackPress: (): boolean => {
        return this.handleBackPress();
      }
    });
    this.applySnapshot();
  }

  aboutToDisappear(): void {
    // hrouter 的 onDisappear 会触发；这里兜底确保离开页面必定停代理/拆流。
    this.handleHidden();
  }

  private handleHidden(): void {
    webRemote.onPageHidden();
    this.loading = true;
    this.stopOnlineWatch();
  }

  /** 把控制器快照搬进页面 @Local（V2：渲染只依赖本页 @Local，保证刷新）。 */
  private applySnapshot(): void {
    const snap = webRemote.snapshot();
    const prevState: string = this.remoteState;
    this.remoteState = snap.state;
    this.reason = snap.reason;
    if (snap.state === 'ready' && snap.url.length > 0) {
      if (this.webUrl.length === 0) {
        // 首次就绪：用 src 挂载 WebView（之后重载一律显式 loadUrl，不依赖 src 响应式重载）。
        this.webUrl = snap.url;
        this.requestedUrl = snap.url;
        this.loadError = '';
        this.loading = true;
        this.needsReload = false;
      } else if (this.requestedUrl !== snap.url || this.needsReload) {
        // 回前台/重连后重新 web.session 得到新 URL：显式 loadUrl 让页面重载。
        this.requestedUrl = snap.url;
        if (!this.webAttached) {
          this.webUrl = snap.url;
        }
        this.loadError = '';
        this.loading = true;
        this.needsReload = false;
        if (this.webAttached) {
          this.loadWebUrl(snap.url);
        }
      } else if (prevState !== 'ready') {
        this.loading = true;
        this.loadError = '';
      }
      return;
    }
    if (snap.state === 'starting' || snap.state === 'stopped' || snap.state === 'disconnected' ||
      snap.state === 'failed' || snap.state === 'unavailable' || snap.state === 'idle') {
      if (this.webUrl.length > 0) {
        this.needsReload = true;
      }
      if (snap.state !== 'failed' && snap.state !== 'unavailable') {
        this.loading = true;
        this.loadError = '';
      }
    }
  }

  private reloadWeb(): void {
    if (!this.webAttached) {
      return;
    }
    this.loadWebUrl(this.requestedUrl);
  }

  private loadWebUrl(url: string): void {
    if (!this.webAttached || url.length === 0) {
      return;
    }
    // S7：新 loadUrl 前清掉旧错误，避免上一次 ERR_ABORTED/加载错误覆盖新页面状态。
    this.loadError = '';
    this.loading = true;
    try {
      this.webCtrl.loadUrl(url);
    } catch (e) {
      logDshrc(TAG, 'warn', 'web loadUrl failed');
    }
  }

  /** 返回键：先 WebView 后退，栈底返回 false 交给 hrouter 弹出页面（退出到原生）。 */
  private handleBackPress(): boolean {
    if (this.webAttached && this.webUrl.length > 0) {
      try {
        if (this.webCtrl.accessBackward()) {
          this.webCtrl.backward();
          return true;
        }
      } catch (e) {
        // controller 未就绪时按栈底处理。
      }
    }
    return false;
  }

  private retry(): void {
    this.loadError = '';
    this.loading = true;
    webRemote.retry();
  }

  private retryLoad(): void {
    if (this.webUrl.length === 0) {
      this.retry();
      return;
    }
    webRemote.logSafeStats('retry');
    this.loadError = '';
    this.loading = true;
    this.applySnapshot();
    this.reloadWeb();
  }

  /** 失败浮层「重试」：controller 失败走 webRemote.retry()；本地加载失败走重新加载。 */
  private retryFailed(): void {
    if (this.remoteState === 'failed') {
      this.loadError = '';
      this.loading = true;
      webRemote.retry();
      return;
    }
    this.retryLoad();
  }

  /**
   * S5：onLoadIntercept 只放行当前回环代理 `http://127.0.0.1:<port>/<prefix>…`。
   * 只记录拦截计数与粗类别，不记录 URL（URL 含代理 port/prefix/query）。
   */
  private onLoadIntercept(url: string): boolean {
    let base: string = this.requestedUrl;
    if (base.endsWith('/')) {
      base = base.substring(0, base.length - 1);
    }
    let allowed: boolean = false;
    if (base.length > 0 && url.length > 0) {
      allowed = url === base || url.startsWith(base + '/') ||
        url.startsWith(base + '?') || url.startsWith(base + '#');
    }
    if (allowed) {
      return false; // 放行
    }
    this.blockedLoads += 1;
    const category: string = this.urlCategory(url);
    logDshrc(TAG, 'warn', 'web load intercepted category=' + category +
      ' count=' + this.blockedLoads.toString());
    return true; // 拦截/阻止加载
  }

  private urlCategory(url: string): string {
    const u: string = url.trim().toLowerCase();
    if (u.startsWith('http://')) {
      return 'http-other';
    }
    if (u.startsWith('https://')) {
      return 'https';
    }
    if (u.startsWith('about:')) {
      return 'about';
    }
    if (u.startsWith('data:')) {
      return 'data';
    }
    if (u.startsWith('file:')) {
      return 'file';
    }
    if (u.startsWith('blob:')) {
      return 'blob';
    }
    if (u.startsWith('javascript:')) {
      return 'javascript';
    }
    return 'other';
  }

  // ---- ArkWeb 回调统一处理（实际平台回调见 build 中的绑定）----

  private onPageBegin(): void {
    this.loading = true;
    this.loadError = '';
    this.stopOnlineWatch();
    this.onlineLogged = false;
    this.probeCount = 0;
    this.probeCallCount = 0;
    this.lastOfflineEvents = 0;
    this.probeFailedLogged = false;
    // 安全：不记录 URL / query / 请求头 / 响应体。
    logDshrc(TAG, 'info', 'web page begin');
  }

  private onPageEnd(): void {
    if (this.loadError.length === 0) {
      this.loading = false;
      // 可观测性：主文档成功加载完成时输出代理安全计数（无 bearer/头/体/query）。
      webRemote.logSafeStats('page-end');
      this.pageEndedAt = Date.now();
      this.lastOnlineDispatchAt = 0;
      this.syncNavigatorOnline();
      this.startOnlineWatch();
    }
    logDshrc(TAG, 'info', 'web page end');
  }

  // ---- 网络状态：以隧道为准纠正 WebView 自报的离线 ----

  private startOnlineWatch(): void {
    this.stopOnlineWatch();
    this.onlineTimer = setInterval((): void => {
      this.syncNavigatorOnline();
    }, ONLINE_POLL_MS);
  }

  private stopOnlineWatch(): void {
    if (this.onlineTimer !== -1) {
      clearInterval(this.onlineTimer);
      this.onlineTimer = -1;
    }
  }

  /**
   * 读一次页面网络状态；隧道就绪时把页面纠正回「在线」：
   * 首次无条件一次（幂等）、每出现新的 offline 事件必纠正、自报离线按启动窗口/安全网纠正。
   */
  private syncNavigatorOnline(): void {
    const verbose: boolean = this.probeCallCount < 3;
    this.probeCallCount += 1;
    if (!this.webAttached || this.remoteState !== 'ready') {
      if (verbose) {
        logDshrc(TAG, 'info', 'web navigator probe skipped attached=' + this.webAttached.toString() +
          ' state=' + this.remoteState);
      }
      return;
    }
    if (verbose) {
      logDshrc(TAG, 'info', 'web navigator probe call');
    }
    try {
      this.webCtrl.runJavaScript(JS_NET_PROBE).then((raw: string | null): void => {
        if (!this.webAttached || this.remoteState !== 'ready') {
          return;
        }
        let online: boolean = true;
        let offlineEvents: number = 0;
        let onlineEvents: number = 0;
        try {
          if (raw === null) {
            if (verbose) {
              logDshrc(TAG, 'info', 'web navigator probe resolved null');
            }
            return;
          }
          // runJavaScript 的结果按 JSON 文本回传：字符串值带外层双引号（实测 `"true|0|0"`），
          // 不剥掉就会把 `"false"` 误判成「不是 false」——曾因此一直以为页面在线。
          let text: string = raw.trim();
          if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
            text = text.substring(1, text.length - 1);
          }
          const parts: string[] = text.split('|');
          if (parts.length !== 3) {
            if (verbose) {
              logDshrc(TAG, 'info', 'web navigator probe bad shape len=' + raw.length.toString());
            }
            return;
          }
          online = parts[0] === 'true';
          offlineEvents = Number(parts[1]);
          onlineEvents = Number(parts[2]);
          if (!Number.isFinite(offlineEvents) || !Number.isFinite(onlineEvents)) {
            if (verbose) {
              logDshrc(TAG, 'info', 'web navigator probe bad numbers');
            }
            return;
          }
        } catch (e) {
          if (verbose) {
            logDshrc(TAG, 'info', 'web navigator probe parse failed');
          }
          return; // 页面正在导航/已销毁：结果不可用。
        }
        this.probeCount += 1;
        const first: boolean = !this.onlineLogged;
        if (first || this.probeCount % 15 === 0) {
          this.onlineLogged = true;
          // 诊断：只记布尔与计数，绝不记 URL/页面数据。
          logDshrc(TAG, 'info', 'web navigator online=' + online.toString() + ' offlineEvents=' +
            offlineEvents.toString() + ' onlineEvents=' + onlineEvents.toString() +
            (first ? '' : ' (heartbeat)'));
        }
        const newOffline: boolean = offlineEvents > this.lastOfflineEvents;
        this.lastOfflineEvents = offlineEvents;
        const now: number = Date.now();
        const inBoot: boolean = now - this.pageEndedAt <= ONLINE_BOOT_WINDOW_MS;
        const safetyDue: boolean = this.lastOnlineDispatchAt === 0 ||
          now - this.lastOnlineDispatchAt >= ONLINE_SAFETY_GAP_MS;
        let reason: string = '';
        if (first) {
          reason = 'first';
        } else if (newOffline) {
          reason = 'offline-event';
        } else if (!online && (inBoot || safetyDue)) {
          reason = 'reported-offline';
        }
        if (reason.length > 0) {
          this.lastOnlineDispatchAt = now;
          this.dispatchOnline(reason);
        }
      }).catch((): void => {
        if (!this.probeFailedLogged) {
          this.probeFailedLogged = true;
          logDshrc(TAG, 'warn', 'web navigator probe rejected');
        }
      });
    } catch (e) {
      if (verbose) {
        logDshrc(TAG, 'info', 'web navigator probe threw');
      }
    }
  }

  private dispatchOnline(reason: string): void {
    try {
      this.webCtrl.runJavaScript(JS_DISPATCH_ONLINE).then((): void => {
        logDshrc(TAG, 'info', 'web navigator synced online with tunnel reason=' + reason);
      }).catch((): void => {
        // ignore
      });
    } catch (e) {
      // ignore
    }
  }

  /** 根容器底色：网页已铺满且无浮层时对齐 DSH 壳底色，否则回落 bg_base。 */
  private rootBackground(): Resource {
    if (this.showLoading() || this.remoteState === 'disconnected' || this.remoteState === 'stopped' ||
      this.hasControllerFailure() || this.hasLocalLoadFailure()) {
      return $r('app.color.bg_base');
    }
    return $r('app.color.web_shell_bg');
  }

  private onConsoleMessage(msg: ConsoleMessage): void {
    // 只记级别与行号/长度，不记 console 文本与 sourceId（可能含页面数据/URL）。
    let level: string = 'log';
    let line: number = 0;
    let len: number = 0;
    try {
      level = msg.getMessageLevel().toString();
      line = msg.getLineNumber();
      len = msg.getMessage().length;
    } catch (e) {
      // ignore
    }
    logDshrc(TAG, 'info', 'web console level=' + level + ' line=' + line.toString() + ' len=' + len.toString());
  }

  private onRequestFailed(code: number): void {
    // 平台 onErrorReceive 的主帧失败统一入口；不记录原始 info（可能带 URL）。
    if (code === -3) {
      // S7：ERR_ABORTED（新 loadUrl 打断旧加载）不是页面失败。
      logDshrc(TAG, 'info', 'web main frame load aborted (ignored)');
      return;
    }
    if (this.remoteState === 'disconnected' || this.remoteState === 'stopped') {
      // 链路断开导致的加载失败由「连接已断开 + 重试」浮层表达，避免被页面失败浮层覆盖。
      logDshrc(TAG, 'info', 'web request failed while disconnected code=' + code.toString());
      webRemote.logSafeStats('page-failed');
      return;
    }
    webRemote.logSafeStats('page-failed');
    this.loading = false;
    this.loadError = '页面加载失败（错误码 ' + code.toString() + '）';
    logDshrc(TAG, 'warn', 'web request failed code=' + code.toString());
  }

  private describeFailure(raw: string): string {
    return describeWebRemoteReason(raw);
  }

  private failureDetail(raw: string): string {
    const desc: string = this.describeFailure(raw);
    if (raw.length > 0 && raw.length <= 80) {
      return desc + '（' + raw + '）';
    }
    return desc;
  }

  private hasControllerFailure(): boolean {
    return this.remoteState === 'failed' || this.remoteState === 'unavailable';
  }

  private hasLocalLoadFailure(): boolean {
    if (this.remoteState === 'disconnected' || this.remoteState === 'stopped') {
      return false;
    }
    return this.loadError.length > 0 && !this.hasControllerFailure();
  }

  private showLoading(): boolean {
    if (this.hasControllerFailure() || this.hasLocalLoadFailure()) {
      return false;
    }
    if (this.remoteState === 'disconnected' || this.remoteState === 'stopped') {
      return false;
    }
    if (this.remoteState === 'ready' && !this.loading) {
      return false;
    }
    return true;
  }

  private loadingText(): string {
    if (this.remoteState === 'starting' || this.remoteState === 'idle') {
      return '正在建立网页会话…';
    }
    return '正在加载 DSH 网页…';
  }

  private failureTitle(): string {
    if (this.remoteState === 'unavailable') {
      return '无法使用网页遥控';
    }
    if (this.remoteState === 'failed') {
      return '网页遥控暂时不可用';
    }
    return '页面加载失败';
  }

  private failureDetailText(): string {
    if (this.remoteState === 'unavailable' || this.remoteState === 'failed') {
      return this.failureDetail(this.reason);
    }
    return this.loadError;
  }

  @Builder
  loadingOverlay() {
    Column() {
      LoadingProgress()
        .width(36)
        .height(36)
        .color($r('app.color.brand_label'))
      Text(this.loadingText())
        .fontSize(FS_BODY)
        .fontColor($r('app.color.label_secondary'))
        .margin({ top: SP_3 })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .backgroundColor($r('app.color.bg_base'))
  }

  @Builder
  disconnectedOverlay() {
    Column() {
      Text('连接已断开')
        .fontSize(FS_SUBTITLE)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('app.color.label_primary'))
      Text('与主机的网页隧道已断开。恢复连接后点击重试，将重新打开网页会话并载入页面。')
        .fontSize(FS_SMALL)
        .fontColor($r('app.color.label_secondary'))
        .textAlign(TextAlign.Center)
        .margin({ top: SP_2 })
        .padding({ left: SP_4, right: SP_4 })
      Button('重试')
        .width(180)
        .height(44)
        .fontSize(FS_BODY)
        .fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.label_on_brand'))
        .backgroundColor($r('app.color.brand_fill'))
        .borderRadius(RADIUS_CTRL)
        .margin({ top: SP_5 })
        .onClick((): void => {
          this.retry();
        })
      Button('返回原生界面')
        .width(180)
        .height(44)
        .fontSize(FS_BODY)
        .fontColor($r('app.color.brand_label'))
        .backgroundColor($r('app.color.bg_layer_2'))
        .borderRadius(RADIUS_CTRL)
        .margin({ top: SP_2 })
        .onClick((): void => {
          goBack();
        })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .backgroundColor($r('app.color.bg_base'))
  }

  @Builder
  failureOverlay() {
    Column() {
      Text(this.failureTitle())
        .fontSize(FS_SUBTITLE)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('app.color.label_primary'))
      Text(this.failureDetailText())
        .fontSize(FS_SMALL)
        .fontColor($r('app.color.label_secondary'))
        .textAlign(TextAlign.Center)
        .margin({ top: SP_2 })
        .padding({ left: SP_4, right: SP_4 })
      Text('网页遥控不可用时，原生会话列表与会话操作仍可正常使用。')
        .fontSize(FS_CAPTION)
        .fontColor($r('app.color.label_tertiary'))
        .textAlign(TextAlign.Center)
        .margin({ top: SP_2 })
        .padding({ left: SP_4, right: SP_4 })
      if (this.remoteState !== 'unavailable') {
        Button('重试')
          .width(180)
          .height(44)
          .fontSize(FS_BODY)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.label_on_brand'))
          .backgroundColor($r('app.color.brand_fill'))
          .borderRadius(RADIUS_CTRL)
          .margin({ top: SP_5 })
          .onClick((): void => {
            this.retryFailed();
          })
        Button('返回原生界面')
          .width(180)
          .height(44)
          .fontSize(FS_BODY)
          .fontColor($r('app.color.brand_label'))
          .backgroundColor($r('app.color.bg_layer_2'))
          .borderRadius(RADIUS_CTRL)
          .margin({ top: SP_2 })
          .onClick((): void => {
            goBack();
          })
      } else {
        Button('返回原生界面')
          .width(180)
          .height(44)
          .fontSize(FS_BODY)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.label_on_brand'))
          .backgroundColor($r('app.color.brand_fill'))
          .borderRadius(RADIUS_CTRL)
          .margin({ top: SP_5 })
          .onClick((): void => {
            goBack();
          })
      }
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .backgroundColor($r('app.color.bg_base'))
  }

  build() {
    Column() {
      Stack() {
        if (this.webUrl.length > 0) {
          // 安全：不注入 JSBridge / JavaScriptProxy；关闭文件访问；仅开 JS + DOM storage。
          Web({ src: this.webUrl, controller: this.webCtrl })
            .width('100%')
            .height('100%')
            .backgroundColor($r('app.color.bg_base'))
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .fileAccess(false)
            // 外观：跟随系统深浅色（默认 Off 会让 prefers-color-scheme 恒为 light，
            // DSH 壳「外观 → 跟随系统」在手机上就不生效）。不开强制深色。
            .darkMode(WebDarkMode.Auto)
            .onControllerAttached((): void => {
              this.webAttached = true;
            })
            .onPageBegin((event: OnPageBeginEvent): void => {
              this.onPageBegin();
            })
            .onPageEnd((event: OnPageEndEvent): void => {
              this.onPageEnd();
            })
            .onHttpErrorReceive((event: OnHttpErrorReceiveEvent): void => {
              // HTTP 4xx/5xx：只把主帧失败映射成页面失败提示；不记录头/响应体。
              try {
                const code: number = event.response.getResponseCode();
                if (event.request.isMainFrame() && code >= 400) {
                  this.onRequestFailed(code);
                } else {
                  logDshrc(TAG, 'info', 'web http error code=' + code.toString() +
                    ' main=' + event.request.isMainFrame().toString());
                }
              } catch (e) {
                // response 对象异常时忽略。
              }
            })
            .onErrorReceive((event: OnErrorReceiveEvent): void => {
              // API 20 的 onErrorReceive 对应「请求失败」回调；仅主帧失败才切换页面失败态。
              let code: number = -1;
              try {
                code = event.error.getErrorCode();
              } catch (e) {
                // ignore
              }
              if (event.request.isMainFrame()) {
                if (code === -3) {
                  // S7：ERR_ABORTED（例如被新的 loadUrl 打断）忽略。
                  logDshrc(TAG, 'info', 'web main frame load aborted (ignored)');
                } else {
                  this.onRequestFailed(code);
                }
              } else {
                logDshrc(TAG, 'info', 'web subresource error code=' + code.toString());
              }
            })
            .onLoadIntercept((event: OnLoadInterceptEvent): boolean => {
              // S5：只放行当前回环代理前缀 URL；只记计数/类别，不记 URL/port/prefix。
              let url: string = '';
              try {
                url = event.data.getRequestUrl();
              } catch (e) {
                // URL 不可读按拦截处理。
              }
              return this.onLoadIntercept(url);
            })
            .onConsole((event: OnConsoleEvent): boolean => {
              this.onConsoleMessage(event.message);
              // S5：返回 true 抑制系统默认 console 输出；只保留本页脱敏的 level/line/len 日志。
              return true;
            })
        }

        if (this.showLoading()) {
          this.loadingOverlay()
        }
        if (this.remoteState === 'disconnected' || this.remoteState === 'stopped') {
          this.disconnectedOverlay()
        }
        if (this.hasControllerFailure() || this.hasLocalLoadFailure()) {
          this.failureOverlay()
        }
      }
      .width('100%')
      .layoutWeight(1)
      .backgroundColor($r('app.color.bg_base'))
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.rootBackground())
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
