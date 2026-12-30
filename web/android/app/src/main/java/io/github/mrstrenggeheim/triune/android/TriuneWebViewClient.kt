// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * Only the selected origin can load a page in the bridged WebView.
 * User-initiated external links leave the app. Foreign redirects signal [onLoginRequired].
 *
 * The facade is normally registered with `addDocumentStartJavaScript` in
 * `MainActivity`. Older WebViews that support the message listener but not
 * document-start scripts inject it after the pinned page finishes.
 *
 * Claims renderer-process death ([onRenderProcessGone]) and hands recovery to
 * [onRendererGone], so the host can rebuild the WebView instead of letting
 * Android kill the whole app.
 */
internal class TriuneWebViewClient(
    private val pinnedOrigin: () -> String?,
    private val shouldInjectBridgeAtPageReady: () -> Boolean,
    private val onPageReady: (url: String?) -> Unit,
    private val onLoginRequired: () -> Unit,
    private val onRendererGone: (view: WebView, didCrash: Boolean) -> Unit,
    private val onNavigationStarted: () -> Unit = {},
    private val onMainFrameHttpError: (statusCode: Int) -> Unit = {},
    /** True when the shell took over a pinned-origin page load (a native OIDC auth route). */
    private val handlesNavigation: (url: String?) -> Boolean = { false },
    /** Every main-frame URL the page reaches, including in-page `pushState` navigations. */
    private val onHistoryUpdated: (url: String?) -> Unit = {},
) : WebViewClient() {
    override fun onPageStarted(
        view: WebView,
        url: String?,
        favicon: Bitmap?,
    ) {
        super.onPageStarted(view, url, favicon)

        val origin = originOf(url)
        val scheme = url?.let { Uri.parse(it).scheme?.lowercase() }
        if (scheme == "http" && (BuildConfig.STORE_RELEASE || !isDevelopmentServer(url))) {
            view.stopLoading()
            return
        }
        val pinned = pinnedOrigin()
        // A native OIDC session handles its own auth routes; loads the shell starts
        // itself skip shouldOverrideUrlLoading, so they are caught here too.
        if (isHttpScheme(scheme) && origin == pinned && handlesNavigation(url)) {
            view.stopLoading()
            return
        }

        // Ignore transitional pages such as about:blank and chrome-error://.
        if (isHttpScheme(scheme) && origin != pinned) {
            // Log origin only, never the full URL (carries OAuth state/PKCE).
            authLog("off-origin landing $origin -> login")
            view.stopLoading()
            onLoginRequired()
            return
        }

        if (isHttpScheme(scheme)) onNavigationStarted()
    }

    override fun doUpdateVisitedHistory(
        view: WebView,
        url: String?,
        isReload: Boolean,
    ) {
        super.doUpdateVisitedHistory(view, url, isReload)
        onHistoryUpdated(url)
    }

    override fun onPageFinished(
        view: WebView,
        url: String?,
    ) {
        super.onPageFinished(view, url)
        val onPinnedOrigin = originOf(url) == pinnedOrigin()
        if (onPinnedOrigin && shouldInjectBridgeAtPageReady()) {
            view.evaluateJavascript(NativeBridgeScript.source) { onPageReady(url) }
            return
        }
        onPageReady(url)
    }

    override fun shouldOverrideUrlLoading(
        view: WebView,
        request: WebResourceRequest,
    ): Boolean {
        val url = request.url
        val scheme = url.scheme?.lowercase()

        // Subframes (cross-origin iframes: web previews, embeds) load inline.
        if (!request.isForMainFrame) return false
        if (scheme == "http" &&
            (BuildConfig.STORE_RELEASE || !isDevelopmentServer(url.toString()))
        ) {
            return true
        }

        // Only deliberate external links from the selected page may launch another app.
        val pinned = pinnedOrigin() ?: return true
        val externalLink = request.hasGesture() && originOf(view.url) == pinned
        if (!isHttpScheme(scheme)) {
            if (externalLink && scheme in setOf("mailto", "tel", "sms")) {
                openExternal(view, url)
            }
            return true
        }

        val origin = originOf(url.toString()) ?: return true
        if (origin == pinned) return handlesNavigation(url.toString())

        authLog("off-origin nav $origin gesture=${request.hasGesture()}")

        if (externalLink) {
            openExternal(view, url)
        } else if (!request.hasGesture()) {
            onLoginRequired()
        }
        return true
    }

    override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse,
    ) {
        super.onReceivedHttpError(view, request, errorResponse)
        if (!request.isForMainFrame) return
        if (originOf(request.url.toString()) != pinnedOrigin()) return
        onMainFrameHttpError(errorResponse.statusCode)
    }

    private fun openExternal(
        view: WebView,
        url: Uri,
    ) {
        try {
            val intent = Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            view.context.startActivity(intent)
        } catch (_: android.content.ActivityNotFoundException) {
            authLog("no application available to open external link")
        } catch (_: SecurityException) {
            authLog("external link blocked by system policy")
        }
    }

    /**
     * The renderer process died — crashed, or reclaimed by the system under
     * memory pressure (routine while backgrounded). Returning the inherited
     * `false` would tell the framework the event is unhandled and Android would
     * terminate the hosting process, so claim it and let the host discard this
     * (now unusable) WebView and rebuild a fresh one.
     */
    override fun onRenderProcessGone(
        view: WebView,
        detail: RenderProcessGoneDetail,
    ): Boolean {
        // didCrash() separates a real crash from a benign system reclaim; the
        // host budgets recovery on it so a crashing page can't loop forever.
        onRendererGone(view, detail.didCrash())
        return true
    }
}
