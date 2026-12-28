/*
 * Copyright (c) 2026 dukedsh.
 * DSH Pocket for Android —— 「网页遥控」页（契约 §5.15.6 / §5.15.7，v1.4.0）。
 *
 * 手机把 DSH Web 壳原样放进 WebView：
 *   WebView ─http─▶ 127.0.0.1 回环代理（LoopbackProxy，core）─tunnel.*（E2E，volatile）─▶ 中继 ─▶ 插件 ─▶ DSH Web
 *
 * 本文件只负责「容器 + 安全设置 + 状态展示」：
 *  - WebView 实例只创建一次并复用；状态 Ready 且 URL 变化时才 loadUrl。
 *  - 状态机由 PocketViewModel 的 StateFlow<WebRemoteState> 驱动（Idle/Starting/Ready/Failed/Disconnected）。
 *  - 生命周期（§5.15.6「仅前台运行」）：LifecycleEventObserver ON_START → 重新 openSession + proxy.start；
 *    ON_STOP → proxy.stop + closeSession，页面置 Disconnected；onDispose → vm.webRemoteLeave()。
 *  - 安全（§5.15.7）：setWebContentsDebuggingEnabled(false)；不注入任何 JS 桥；allowFileAccess=false；
 *    allowContentAccess=false；mixedContentMode=MIXED_CONTENT_NEVER_ALLOW；只加载回环代理前缀下的 URL。
 *  - 容器：WebView 必须先包进一个经典 FrameLayout 再交给 AndroidView（直接当 AndroidView 的子节点会让
 *    Blink 主框架的布局视口高度变成 0 → 页面塌成白屏；见 factory 处的注释）。
 *  - 外观：WebView 深浅色跟随系统（isSystemInDarkTheme）；API 33+ 用 setAlgorithmicDarkeningAllowed，
 *    API 29-32 用 setForceDark（只影响页面 prefers-color-scheme，不强制反色，壳自带深色主题）；
 *    API < 29 无平台能力，恒 light。根容器 / WebView 底色用 webShellBg（与壳 body 底色一致），
 *    避免状态栏区域露色带；有覆盖层时回落 bgBase（对齐 HarmonyOS rootBackground 口径）。
 *  - 顶栏：本页不画原生标题栏（壳自带头部）；返回走系统返回键（先 WebView 后退，栈底退页面），
 *    加载失败 / 断开由覆盖层给按钮。
 *  - 网络状态以隧道为准（§5.15.6）：页面加载完成后每 2s 用编译期固定常量脚本读页面网络状态
 *    （在线布尔 + online/offline 事件计数），隧道就绪时向页面派发 online 事件纠正 WebView 自报离线：
 *    首次无条件一次（幂等）、每出现新的 offline 事件必纠正、持续自报离线按启动窗口 20s / 安全网 30s 纠正。
 *    不是 JS 桥：脚本是编译期常量，不含任何动态内容或用户数据；evaluateJavascript 的返回值是 JSON
 *    编码文本（字符串带外层双引号），比较前必须解码，否则会把 "false" 误判成在线。
 *  - 日志：绝不记录 bearer / 请求头原文 / 请求体 / 响应体 / query；console 只在 ERROR/WARNING 记
 *    level + 截断 200 字符消息（可能含用户内容）；错误只记类别/状态码；网络状态日志只记布尔与计数。
 */
package dsh.rc.pocket.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.ViewGroup
import android.widget.FrameLayout
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dsh.rc.pocket.ui.theme.PocketTheme
import dsh.rc.pocket.ui.theme.Sp
import dsh.rc.pocket.vm.PocketViewModel
import dsh.rc.pocket.vm.WebRemoteState
import dsh.rc.pocket.vm.describeWebRemoteReason
import dsh.rc.pocket.vm.isWebUnavailableReason
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayInputStream

/**
 * 编译期固定常量脚本（契约 §5.15.6「网络状态以隧道为准」）：
 * 装一次 online/offline 计数监听（只计数，不读写页面数据），返回
 * `String(navigator.onLine)|offline 事件数|online 事件数`。无任何动态内容 / 用户数据。
 */
private const val JS_NET_PROBE: String =
    "(window.__dshrcNet=window.__dshrcNet||{offline:0,online:0,t:0}," +
        "window.__dshrcNet.t||(window.__dshrcNet.t=1," +
        "window.addEventListener(\"offline\",function(){window.__dshrcNet.offline++})," +
        "window.addEventListener(\"online\",function(){window.__dshrcNet.online++}))," +
        "String(navigator.onLine)+\"|\"+window.__dshrcNet.offline+\"|\"+window.__dshrcNet.online)"

/** 编译期固定常量脚本：向页面派发 online 事件（仅在隧道就绪时用）。 */
private const val JS_DISPATCH_ONLINE: String = "window.dispatchEvent(new Event(\"online\"))"

/** 在线状态轮询间隔（ms）。 */
private const val ONLINE_POLL_MS: Long = 2_000L

/** 页面加载完成后多久内视为「壳连接模块启动窗口」，自报离线就纠正（ms）。 */
private const val ONLINE_BOOT_WINDOW_MS: Long = 20_000L

/** 启动窗口之后的安全网间隔：仍自报离线则至少隔这么久再纠正一次（ms）。 */
private const val ONLINE_SAFETY_GAP_MS: Long = 30_000L

/**
 * 网页遥控页。
 *
 * @param vm     全局 ViewModel（持有 WebTunnel / LoopbackProxy，暴露 StateFlow）。
 * @param onExit 返回原生界面（退出本页）。
 */
@Composable
fun WebRemoteScreen(
    vm: PocketViewModel,
    onExit: () -> Unit,
) {
    val colors = PocketTheme.colors
    val isDark = isSystemInDarkTheme()
    val state by vm.webRemoteState.collectAsState()
    val pageError by vm.webPageError.collectAsState()
    val pageLoading by vm.webPageLoading.collectAsState()
    val lifecycleOwner = LocalLifecycleOwner.current
    val view = LocalView.current

    var webView by remember { mutableStateOf<WebView?>(null) }
    var lastLoadedUrl by remember { mutableStateOf<String?>(null) }
    // 新会话（新端口 / 新前缀）首帧落地后要清空 WebView 前进/后退栈（见 WebRemoteClient.onPageFinished）
    var clearHistoryOnFinish by remember { mutableStateOf(false) }
    // 网络状态轮询（以隧道为准纠正 WebView 自报离线）；随页面复用，WebView 实例只创建一次
    val onlineWatch = remember(vm) { WebOnlineWatch(vm) { webView } }

    // 系统栏图标外观跟随本页深浅色（enableEdgeToEdge 下只影响本页；不改 MainActivity）
    LaunchedEffect(view, isDark) {
        val window = view.context.findActivity()?.window ?: return@LaunchedEffect
        val controller = WindowInsetsControllerCompat(window, view)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    // ---- 生命周期（契约 §5.15.6「仅前台运行」）：ON_START = 前台/可见，ON_STOP = 退后台/离开 ----
    DisposableEffect(lifecycleOwner, vm, onlineWatch) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> vm.webRemoteOnForeground()
                Lifecycle.Event.ON_STOP -> {
                    // 退后台：先停网络状态轮询（代理/隧道由 vm 停）；回前台重开新会话后由 onPageFinished 重启
                    onlineWatch.stop()
                    vm.webRemoteOnBackground()
                }
                else -> {}
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        // 挂上观察者时若已处于 STARTED/RESUMED，立即补一次前台启动（幂等）
        if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            vm.webRemoteOnForeground()
        }
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            onlineWatch.stop()
            // 离开页面：proxy.stop + closeSession + 释放隧道并摘掉监听（不许泄漏）
            vm.webRemoteLeave()
        }
    }

    // 页面销毁时销毁 WebView 实例（实例只创建一次，跨前后台复用；离开页面才释放）
    DisposableEffect(vm) {
        onDispose {
            onlineWatch.stop()
            val wv = webView
            webView = null
            runCatching {
                wv?.stopLoading()
                // 先摘出父容器再 destroy（WebView 已包在 FrameLayout 里；仍挂在父节点上就 destroy 会报错）
                (wv?.parent as? ViewGroup)?.removeView(wv)
                wv?.destroy()
            }
        }
    }

    // Ready 且 URL 变化（新端口 / 新前缀 = 新会话）才 loadUrl；实例复用，URL 不变不重载
    val readyUrl = (state as? WebRemoteState.Ready)?.url
    LaunchedEffect(readyUrl, webView) {
        val url = readyUrl
        val wv = webView
        if (url != null && wv != null && lastLoadedUrl != url) {
            lastLoadedUrl = url
            clearHistoryOnFinish = true
            vm.onWebPageStarted()
            wv.loadUrl(url)
        }
    }
    // 离开 Ready（断开 / 失败 / 停止）后清掉已加载标记并停轮询：回前台重开得到新 URL 时一定会重新 loadUrl
    LaunchedEffect(state) {
        if (state !is WebRemoteState.Ready) {
            lastLoadedUrl = null
            onlineWatch.stop()
        }
    }

    // 返回键：WebView 可后退则 goBack，否则退出页面（回到原生界面）
    BackHandler {
        val wv = webView
        if (state is WebRemoteState.Ready && wv != null && wv.canGoBack()) {
            wv.goBack()
        } else {
            onExit()
        }
    }

    // 覆盖层可见时根容器（含状态栏区域）回落 bgBase（对齐 HarmonyOS rootBackground 口径）
    val showOverlay = when (state) {
        is WebRemoteState.Idle,
        is WebRemoteState.Starting,
        is WebRemoteState.Failed,
        is WebRemoteState.Disconnected -> true
        is WebRemoteState.Ready -> pageError != null || pageLoading
    }

    Scaffold(containerColor = if (showOverlay) colors.bgBase else colors.webShellBg) { padding ->
        // 内容区：WebView 常驻挂载（只创建一次）；状态 / 错误用覆盖层呈现
        Box(modifier = Modifier.fillMaxSize().padding(padding)) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    // 契约 §5.15.7：远程调试必须关闭；必须在创建 WebView 之前设置
                    WebView.setWebContentsDebuggingEnabled(false)
                    val wv = WebView(ctx).apply {
                        configureWebSettings(settings)
                        applyWebDarkMode(settings, isDark)
                        // 不注入任何 JavaScriptInterface（禁止 JS 桥）
                        webViewClient = WebRemoteClient(
                            vm = vm,
                            onPageCommitted = {
                                // 新会话首帧落地后清空前进/后退栈：旧会话的 URL 已随代理停止失效，
                                // 退回它只会得到 404 / 连接失败（2026-12-25 真机复现：回前台重开后按返回键
                                // 退回了旧会话 URL）。同一会话内的页面跳转不清栈，返回键仍可逐级后退。
                                if (clearHistoryOnFinish) {
                                    clearHistoryOnFinish = false
                                    webView?.clearHistory()
                                }
                            },
                            onPageStarted = { onlineWatch.onPageStarted() },
                            onPageFinished = { onlineWatch.onPageFinished() },
                        )
                        webChromeClient = WebRemoteChromeClient(vm)
                        // 底色 = DSH 壳 body 底色（webShellBg），避免白闪 / 状态栏色带；不再用 TRANSPARENT
                        setBackgroundColor(colors.webShellBg.toArgb())
                        webView = this
                    }
                    // ⚠️ 必须再包一层经典 ViewGroup（FrameLayout，MATCH_PARENT）：
                    // WebView 直接作为 Compose AndroidView 的子节点时，Blink 主框架的「布局视口高度」
                    // 会变成 0 —— 100vh、html/body/#root{height:100%}、高度媒体查询全部解析成 0
                    // （页面塌成白屏），而 window.innerHeight / clientHeight / position:fixed 又是
                    // 正确值，iframe 内也正常。2026-12-25 模拟器对照实验定位（Compose AndroidView
                    // 直挂 WebView 复现；中间放一个 FrameLayout 即恢复；纯 View 宿主同样正常），
                    // 另有真机同类报告（WebView 把 CSS 视口高度当 0）。别为了「少一层」把它去掉。
                    FrameLayout(ctx).apply {
                        addView(
                            wv,
                            FrameLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT,
                            ),
                        )
                    }
                },
                update = { container ->
                    // 实例复用：深浅色 / 语义色板变化时重新应用 WebView 外观（不重建实例；URL 由 LaunchedEffect 显式 loadUrl）
                    val wv = (container as? ViewGroup)?.getChildAt(0) as? WebView
                    if (wv != null) {
                        wv.setBackgroundColor(colors.webShellBg.toArgb())
                        applyWebDarkMode(wv.settings, isDark)
                    }
                },
            )

            when (val s = state) {
                is WebRemoteState.Idle, is WebRemoteState.Starting -> {
                    CenterOverlay {
                        CircularProgressIndicator(modifier = Modifier.size(28.dp))
                        Text(
                            text = "正在建立网页会话…",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.labelSecondary,
                            modifier = Modifier.padding(top = Sp.sp3),
                        )
                    }
                }

                is WebRemoteState.Failed -> {
                    CenterOverlay {
                        Text(
                            text = if (isWebUnavailableReason(s.reason)) "无法使用网页遥控" else "网页遥控启动失败",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.labelPrimary,
                            textAlign = TextAlign.Center,
                        )
                        Text(
                            text = describeWebRemoteReason(s.reason),
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.labelSecondary,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(top = Sp.sp2),
                        )
                        Text(
                            text = "原因：${s.reason}",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.labelTertiary,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(top = Sp.sp1),
                        )
                        if (!isWebUnavailableReason(s.reason)) {
                            // 非「不可用」判定（如超时/本机代理启动失败）：允许原地重试
                            Button(
                                onClick = { vm.webRemoteRetry() },
                                modifier = Modifier.padding(top = Sp.sp4),
                            ) { Text("重试") }
                        }
                        OutlinedButton(
                            onClick = onExit,
                            modifier = Modifier.padding(top = Sp.sp2),
                        ) { Text("返回原生界面") }
                    }
                }

                is WebRemoteState.Disconnected -> {
                    CenterOverlay {
                        Text(
                            text = "连接已断开",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.labelPrimary,
                        )
                        Text(
                            text = "与主机的连接已断开，网页会话已停止。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.labelSecondary,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(top = Sp.sp2),
                        )
                        Button(
                            onClick = { vm.webRemoteRetry() },
                            modifier = Modifier.padding(top = Sp.sp4),
                        ) { Text("重试") }
                        OutlinedButton(
                            onClick = onExit,
                            modifier = Modifier.padding(top = Sp.sp2),
                        ) { Text("返回原生界面") }
                    }
                }

                is WebRemoteState.Ready -> {
                    if (pageError != null) {
                        CenterOverlay {
                            Text(
                                text = "页面加载失败",
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.labelPrimary,
                            )
                            Text(
                                text = "无法加载主文档（${pageError}）",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.labelSecondary,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.padding(top = Sp.sp2),
                            )
                            Button(
                                onClick = {
                                    vm.onWebPageStarted()
                                    webView?.reload()
                                },
                                modifier = Modifier.padding(top = Sp.sp4),
                            ) { Text("重新加载") }
                            OutlinedButton(
                                onClick = onExit,
                                modifier = Modifier.padding(top = Sp.sp2),
                            ) { Text("返回原生界面") }
                        }
                    } else if (pageLoading) {
                        CenterOverlay {
                            CircularProgressIndicator(modifier = Modifier.size(28.dp))
                            Text(
                                text = "正在加载 DSH 网页…",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.labelSecondary,
                                modifier = Modifier.padding(top = Sp.sp3),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** 覆盖层容器：不透明底色盖住 WebView；不拦截 WebView 之外的触摸。 */
@Composable
private fun CenterOverlay(content: @Composable () -> Unit) {
    val colors = PocketTheme.colors
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgBase),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
            modifier = Modifier.padding(Sp.sp6),
        ) {
            content()
        }
    }
}

/**
 * 网络状态轮询（契约 §5.15.6「网络状态以隧道为准」）。
 *
 * 页面加载完成后每 [ONLINE_POLL_MS] 用固定常量脚本 [JS_NET_PROBE] 读页面网络状态；
 * 仅当隧道就绪（[PocketViewModel.webRemoteState] 为 Ready）时探测与派发 [JS_DISPATCH_ONLINE]。
 * 派发条件：首次无条件一次（幂等）/ 每出现新的 offline 事件必纠正 / 自报离线按启动窗口与安全网纠正。
 * 只记布尔与计数，不记 URL / query / 页面内容。所有方法都在主线程调用（WebView 回调 / Handler 主 Looper）。
 */
private class WebOnlineWatch(
    private val vm: PocketViewModel,
    private val webViewProvider: () -> WebView?,
) {
    private val handler = Handler(Looper.getMainLooper())
    private var running = false

    /** 本次页面加载完成的时刻（elapsedRealtime，ms）。 */
    private var pageEndedAt = 0L

    /** 最近一次向页面派发 online 的时刻（elapsedRealtime，ms，0 = 本次加载从未派发）。 */
    private var lastOnlineDispatchAt = 0L

    /** 本次加载是否已记过 navigator.onLine 诊断行。 */
    private var onlineLogged = false

    /** 本次加载已成功探测的次数（每 15 次记一条心跳，证明轮询活着）。 */
    private var probeCount = 0

    /** 本次加载已发起的探测次数（前 3 次记详细诊断，避免刷屏）。 */
    private var probeCallCount = 0

    /** 上次探测看到的 offline 事件计数（增大 = 页面又收到了 offline）。 */
    private var lastOfflineEvents = 0L

    private val tick: Runnable = Runnable {
        if (!running) return@Runnable
        syncNavigatorOnline()
        if (running) handler.postDelayed(tick, ONLINE_POLL_MS)
    }

    /** 主文档开始加载（或离开页面）：停轮询并清空本次加载的诊断计数。 */
    fun onPageStarted() {
        stop()
        resetForNewLoad()
    }

    /** 主文档加载完成（无主文档错误）：立即探测一次，此后每 2s 轮询一次。 */
    fun onPageFinished() {
        if (!isTunnelReady() || vm.webPageError.value != null) return
        stop()
        resetForNewLoad()
        pageEndedAt = SystemClock.elapsedRealtime()
        lastOnlineDispatchAt = 0L
        running = true
        syncNavigatorOnline()
        handler.postDelayed(tick, ONLINE_POLL_MS)
    }

    /** 停止轮询（onPageStarted / ON_STOP / 离开页面 / 离开 Ready）。 */
    fun stop() {
        running = false
        handler.removeCallbacks(tick)
    }

    private fun resetForNewLoad() {
        onlineLogged = false
        probeCount = 0
        probeCallCount = 0
        lastOfflineEvents = 0L
        pageEndedAt = 0L
        lastOnlineDispatchAt = 0L
    }

    private fun isTunnelReady(): Boolean = vm.webRemoteState.value is WebRemoteState.Ready

    private fun logInfo(message: String) {
        vm.logWebConsole("INFO", message)
    }

    /**
     * 读一次页面网络状态；隧道就绪时把页面纠正回「在线」。
     * 首次无条件一次（幂等）、每出现新的 offline 事件必纠正、自报离线按启动窗口/安全网纠正。
     */
    private fun syncNavigatorOnline() {
        if (!running) return
        val verbose = probeCallCount < 3
        probeCallCount += 1
        val wv = webViewProvider()
        if (wv == null || !isTunnelReady()) {
            if (verbose) {
                logInfo("web navigator probe skipped attached=${wv != null} ready=${isTunnelReady()}")
            }
            return
        }
        if (verbose) logInfo("web navigator probe call")
        try {
            wv.evaluateJavascript(JS_NET_PROBE) { raw ->
                onProbeResult(raw, verbose)
            }
        } catch (_: Throwable) {
            if (verbose) logInfo("web navigator probe threw")
        }
    }

    /** evaluateJavascript 回调（主线程）：先按 JSON 文本解码，再解析 `online|offline|online`。 */
    private fun onProbeResult(raw: String?, verbose: Boolean) {
        if (!running || !isTunnelReady()) return
        if (raw == null) {
            if (verbose) logInfo("web navigator probe resolved null")
            return
        }
        // evaluateJavascript 回调值是 JSON 编码文本：字符串返回值带外层双引号（如 "false|0|0"），
        // 必须解码后再比较，否则会把 "false" 误判成「不是 false」（鸿蒙端踩过）。
        val decoded: Any? = try {
            JSONTokener(raw).nextValue()
        } catch (_: Throwable) {
            if (verbose) logInfo("web navigator probe parse failed")
            return
        }
        if (decoded == null || decoded == JSONObject.NULL) {
            if (verbose) logInfo("web navigator probe resolved null")
            return
        }
        if (decoded !is String) {
            if (verbose) logInfo("web navigator probe bad shape len=${raw.length}")
            return
        }
        val parts = decoded.split('|')
        if (parts.size != 3) {
            if (verbose) logInfo("web navigator probe bad shape len=${decoded.length}")
            return
        }
        val online = parts[0] == "true"
        val offlineEvents = parts[1].toLongOrNull()
        val onlineEvents = parts[2].toLongOrNull()
        if (offlineEvents == null || onlineEvents == null) {
            if (verbose) logInfo("web navigator probe bad numbers")
            return
        }
        probeCount += 1
        val first = !onlineLogged
        if (first || probeCount % 15 == 0) {
            onlineLogged = true
            // 诊断：只记布尔与计数，绝不记 URL / 页面数据。
            logInfo(
                "web navigator online=$online offlineEvents=$offlineEvents onlineEvents=$onlineEvents" +
                    if (first) "" else " (heartbeat)",
            )
        }
        val newOffline = offlineEvents > lastOfflineEvents
        lastOfflineEvents = offlineEvents
        val now = SystemClock.elapsedRealtime()
        val inBoot = now - pageEndedAt <= ONLINE_BOOT_WINDOW_MS
        val safetyDue = lastOnlineDispatchAt == 0L || now - lastOnlineDispatchAt >= ONLINE_SAFETY_GAP_MS
        val reason = when {
            first -> "first"
            newOffline -> "offline-event"
            !online && (inBoot || safetyDue) -> "reported-offline"
            else -> ""
        }
        if (reason.isNotEmpty()) {
            lastOnlineDispatchAt = now
            dispatchOnline(reason)
        }
    }

    private fun dispatchOnline(reason: String) {
        val wv = webViewProvider() ?: return
        if (!isTunnelReady()) return
        try {
            wv.evaluateJavascript(JS_DISPATCH_ONLINE) { _ ->
                logInfo("web navigator synced online with tunnel reason=$reason")
            }
        } catch (_: Throwable) {
            // 页面正在导航 / 已销毁：忽略本次派发。
        }
    }
}

/**
 * WebView 深浅色（不加依赖，走平台 API；只影响页面的 prefers-color-scheme，不强制反色）：
 *  - API 33+：setAlgorithmicDarkeningAllowed(isDark)（需要应用主题声明 android:isLightTheme）；
 *  - API 29-32：setForceDark(FORCE_DARK_ON / FORCE_DARK_OFF)（33 起 deprecated，版本守卫）；
 *  - API < 29：无平台能力，WebView 恒为 light。
 */
@Suppress("DEPRECATION")
private fun applyWebDarkMode(settings: WebSettings, isDark: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        settings.setAlgorithmicDarkeningAllowed(isDark)
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        settings.setForceDark(if (isDark) WebSettings.FORCE_DARK_ON else WebSettings.FORCE_DARK_OFF)
    }
    // API < 29：无平台能力（恒 light），不处理。
}

/** 从 Compose 的 Context（可能是 ContextThemeWrapper）找到宿主 Activity。 */
private fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

/**
 * WebView 安全设置（契约 §5.15.7）：
 *  - 只开 JS + DOM storage（DSH Web 壳需要）；不允许文件/内容访问；禁止混合内容；
 *  - 禁止 JS 自动开窗 / 多窗口；不启用定位。
 */
@SuppressLint("SetJavaScriptEnabled")
@Suppress("DEPRECATION")
private fun configureWebSettings(settings: WebSettings) {
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = true
    settings.allowFileAccess = false
    settings.allowContentAccess = false
    settings.allowFileAccessFromFileURLs = false
    settings.allowUniversalAccessFromFileURLs = false
    settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    settings.javaScriptCanOpenWindowsAutomatically = false
    settings.setSupportMultipleWindows(false)
    settings.setGeolocationEnabled(false)
}

/** WebViewClient：导航白名单 + 主文档错误上报 + 外部子资源拦截（全部只传类别，不传 URL/头/体）。 */
private class WebRemoteClient(
    private val vm: PocketViewModel,
    private val onPageCommitted: () -> Unit = {},
    private val onPageStarted: () -> Unit = {},
    private val onPageFinished: () -> Unit = {},
) : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        // true = 拦截（不导航、不外跳）；false = 允许（仅回环代理前缀下的 URL）
        return vm.shouldBlockWebNavigation(request?.url?.toString())
    }

    override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
        if (vm.shouldBlockWebSubresource(request?.url?.toString())) {
            // 非回环代理的 http(s) 子资源：直接拒绝（等价于 WebView 只加载回环）
            return WebResourceResponse(
                "text/plain",
                "utf-8",
                403,
                "Forbidden",
                mutableMapOf(),
                ByteArrayInputStream(ByteArray(0)),
            )
        }
        return null
    }

    override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
        // 不记录 URL（可能含随机前缀/query）
        vm.onWebPageStarted()
        onPageStarted()
    }

    override fun onPageFinished(view: WebView?, url: String?) {
        vm.onWebPageFinished()
        onPageCommitted()
        onPageFinished()
    }

    override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
        vm.onWebReceivedError(error?.errorCode ?: 0, request?.isForMainFrame == true)
    }

    override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) {
        vm.onWebReceivedHttpError(errorResponse?.statusCode ?: 0, request?.isForMainFrame == true)
    }
}

/**
 * WebChromeClient：console 日志口径（契约 §5.15.7）。
 *  - 只在 ERROR / WARNING 级别记日志：level + 截断 200 字符的消息；
 *  - 不记 sourceId / 行号（可能含回环 URL 与前缀）；
 *  - 页面 console 可能含用户内容 → 先脱敏 bearer / X-DSH-Pocket-Auth 形态再截断；
 *  - 返回 true：由本客户端接管，阻止系统默认把完整消息 / sourceId 写进 logcat。
 */
private class WebRemoteChromeClient(private val vm: PocketViewModel) : WebChromeClient() {
    override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
        val cm = consoleMessage ?: return true
        val level = when (cm.messageLevel()) {
            ConsoleMessage.MessageLevel.ERROR -> "ERROR"
            ConsoleMessage.MessageLevel.WARNING -> "WARNING"
            else -> return true
        }
        vm.logWebConsole(level, sanitizeConsoleMessage(cm.message().orEmpty()))
        return true
    }
}

/** 页内脚本可能自带的凭据形态（兜底脱敏）与单行化；截断到 200 字符。 */
private val CONSOLE_SECRET_PATTERN =
    Regex("(?i)(bearer\\s+|x-dsh-pocket-auth[\"':=\\s]+)[A-Za-z0-9._~+/=-]+")

internal fun sanitizeConsoleMessage(raw: String): String {
    val oneLine = raw.replace('\n', ' ').replace('\r', ' ').replace('\t', ' ')
    val redacted = CONSOLE_SECRET_PATTERN.replace(oneLine) { m -> m.groupValues[1] + "[redacted]" }
    return redacted.take(200)
}
