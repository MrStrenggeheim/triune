// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.content.Context
import android.net.Uri
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class TriuneWebViewClientTest {
    @Test
    fun `pinned main-frame client and server errors report their status to the shell`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val reportedStatuses = mutableListOf<Int>()
        val client = client(onMainFrameHttpError = reportedStatuses::add)

        listOf(503, 500, 403, 404).forEach { status ->
            client.onReceivedHttpError(webView, request(PINNED_URL), httpError(status))
        }

        assertEquals(listOf(503, 500, 403, 404), reportedStatuses)
    }

    @Test
    fun `subresource http errors are ignored`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val reportedStatuses = mutableListOf<Int>()
        val client = client(onMainFrameHttpError = reportedStatuses::add)

        client.onReceivedHttpError(
            webView,
            request(PINNED_URL, isForMainFrame = false),
            httpError(503),
        )

        assertTrue(reportedStatuses.isEmpty())
    }

    @Test
    fun `off-origin main-frame http errors are ignored`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val reportedStatuses = mutableListOf<Int>()
        val client = client(onMainFrameHttpError = reportedStatuses::add)

        client.onReceivedHttpError(webView, request(IDP_URL), httpError(503))

        assertTrue(reportedStatuses.isEmpty())
    }

    @Test
    fun `page start notifies the shell without injecting into the outgoing document`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        var navigationStarts = 0
        val client =
            client(
                shouldInjectBridgeAtPageReady = false,
                onNavigationStarted = { navigationStarts++ },
            )

        client.onPageStarted(webView, PINNED_URL, null)
        client.onPageStarted(webView, "about:blank", null)

        assertEquals(1, navigationStarts)
        assertTrue(webView.evaluatedScripts.isEmpty())
    }

    @Test
    fun `fallback injects the facade before declaring the page ready`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        var readyUrl: String? = null
        val client =
            client(
                shouldInjectBridgeAtPageReady = true,
                onPageReady = { url -> readyUrl = url },
            )

        client.onPageFinished(webView, PINNED_URL)

        assertEquals(
            listOf(NativeBridgeScript.source),
            webView.evaluatedScripts,
        )
        assertNull(readyUrl)

        webView.completeEvaluation()
        assertEquals(PINNED_URL, readyUrl)
    }

    @Test
    fun `page finish without bridge fallback injects nothing`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val client = client(shouldInjectBridgeAtPageReady = false)

        client.onPageFinished(webView, PINNED_URL)

        assertTrue(webView.evaluatedScripts.isEmpty())
    }

    @Test
    fun `a cleartext remote redirect is blocked before starting a browser login`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        var logins = 0
        val client = client(onLoginRequired = { logins++ })
        val cleartext = "http://example.test/"

        assertTrue(client.shouldOverrideUrlLoading(webView, request(cleartext)))
        client.onPageStarted(webView, cleartext, null)
        assertTrue(webView.stopLoadingCalled)
        assertEquals(0, logins)
    }

    @Test
    fun `off-origin page finish injects nothing`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val client = client(shouldInjectBridgeAtPageReady = true)

        client.onPageFinished(webView, IDP_URL)

        assertTrue(webView.evaluatedScripts.isEmpty())
    }

    @Test
    fun `idp redirect requests native authentication`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        var logins = 0
        val client = client(onLoginRequired = { logins++ })

        val handled = client.shouldOverrideUrlLoading(webView, request(IDP_URL))

        assertTrue(handled)
        assertEquals(1, logins)
    }

    @Test
    fun `tapped external link on the app page leaves the webview`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        webView.currentUrl = PINNED_URL
        var logins = 0
        val client = client(onLoginRequired = { logins++ })

        val handled =
            client.shouldOverrideUrlLoading(
                webView,
                request("https://example.org/docs", hasGesture = true),
            )

        assertTrue(handled)
        assertEquals(0, logins)
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        assertEquals("https://example.org/docs", shadowOf(app).nextStartedActivity.dataString)
    }

    @Test
    fun `automatic custom links and foreign-page gestures cannot start activities`() {
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        val webView = RecordingWebView(app)
        val client = client()
        webView.currentUrl = PINNED_URL
        for (url in listOf("mailto:person@example.test", "tel:1234", "intent://example")) {
            assertTrue(client.shouldOverrideUrlLoading(webView, request(url)))
        }
        assertTrue(client.shouldOverrideUrlLoading(webView, request("file:///data", true)))
        webView.currentUrl = IDP_URL
        assertTrue(client.shouldOverrideUrlLoading(webView, request("https://example.org", true)))
        assertNull(shadowOf(app).nextStartedActivity)
    }

    @Test
    fun `a foreign page cannot load inline`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        var logins = 0
        val client = client(onLoginRequired = { logins++ })

        client.onPageStarted(webView, IDP_URL, null)

        assertTrue(webView.stopLoadingCalled)
        assertEquals(1, logins)
    }

    @Test
    fun `same-origin root and mounted app routes never change without a navigation`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val client = client()
        for (path in listOf("/", "/app/", "/app/c/abc?tab=files#preview")) {
            val url = "$PINNED_ORIGIN$path"
            assertFalse(client.shouldOverrideUrlLoading(webView, request(url)))
            client.onPageStarted(webView, url, null)
            client.doUpdateVisitedHistory(webView, url, false)
            assertFalse(webView.stopLoadingCalled)
            assertNull(webView.loadedUrl)
        }
    }

    @Test
    fun `renderer death hands the dying WebView and crash flag to the recovery callback`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        var recovered: WebView? = null
        var reportedCrash: Boolean? = null
        val client =
            client(
                onRendererGone = { view, didCrash ->
                    recovered = view
                    reportedCrash = didCrash
                },
            )

        val handled =
            client.onRenderProcessGone(
                webView,
                object : RenderProcessGoneDetail() {
                    override fun didCrash(): Boolean = true

                    override fun rendererPriorityAtExit(): Int = WebView.RENDERER_PRIORITY_IMPORTANT
                },
            )

        assertTrue(handled)
        assertEquals(webView, recovered)
        // The client must forward detail.didCrash() so the host can budget
        // recovery for real crashes distinctly from system reclaims.
        assertEquals(true, reportedCrash)
    }

    @Test
    fun `a native OIDC session takes over its auth routes on the pinned origin`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val client = client(handlesNavigation = { url -> url?.endsWith("/auth/login") == true })

        assertTrue(client.shouldOverrideUrlLoading(webView, request("$PINNED_ORIGIN/auth/login")))
        assertFalse(client.shouldOverrideUrlLoading(webView, request(PINNED_URL)))
        assertFalse(webView.stopLoadingCalled)

        client.onPageStarted(webView, "$PINNED_ORIGIN/auth/login", null)
        assertTrue(webView.stopLoadingCalled)
    }

    @Test
    fun `in-page navigations are reported to the shell`() {
        val webView = RecordingWebView(ApplicationProvider.getApplicationContext())
        val visited = mutableListOf<String?>()
        val client = client(onHistoryUpdated = { url -> visited += url })

        client.doUpdateVisitedHistory(webView, "$PINNED_ORIGIN/c/1", false)

        assertEquals(listOf<String?>("$PINNED_ORIGIN/c/1"), visited)
    }

    private fun client(
        shouldInjectBridgeAtPageReady: Boolean = false,
        pinnedOrigin: String = PINNED_ORIGIN,
        onLoginRequired: () -> Unit = {},
        onRendererGone: (WebView, Boolean) -> Unit = { _, _ -> },
        onPageReady: (String?) -> Unit = {},
        onNavigationStarted: () -> Unit = {},
        onMainFrameHttpError: (Int) -> Unit = {},
        handlesNavigation: (String?) -> Boolean = { false },
        onHistoryUpdated: (String?) -> Unit = {},
    ) = TriuneWebViewClient(
        pinnedOrigin = { pinnedOrigin },
        shouldInjectBridgeAtPageReady = { shouldInjectBridgeAtPageReady },
        onPageReady = onPageReady,
        onNavigationStarted = onNavigationStarted,
        onLoginRequired = onLoginRequired,
        onRendererGone = onRendererGone,
        onMainFrameHttpError = onMainFrameHttpError,
        handlesNavigation = handlesNavigation,
        onHistoryUpdated = onHistoryUpdated,
    )

    private fun request(
        url: String,
        hasGesture: Boolean = false,
        isForMainFrame: Boolean = true,
    ) = object : WebResourceRequest {
        override fun getUrl(): Uri = Uri.parse(url)

        override fun isForMainFrame(): Boolean = isForMainFrame

        override fun isRedirect(): Boolean = !hasGesture

        override fun hasGesture(): Boolean = hasGesture

        override fun getMethod(): String = "GET"

        override fun getRequestHeaders(): Map<String, String> = emptyMap()
    }

    private fun httpError(statusCode: Int) =
        WebResourceResponse(
            "text/html",
            "UTF-8",
            statusCode,
            "HTTP error",
            emptyMap(),
            null,
        )

    private class RecordingWebView(
        context: Context,
    ) : WebView(context) {
        val evaluatedScripts = mutableListOf<String>()
        var stopLoadingCalled = false
        var currentUrl: String? = null
        var loadedUrl: String? = null
        private var callback: ValueCallback<String>? = null

        override fun getUrl(): String? = currentUrl

        override fun loadUrl(url: String) {
            loadedUrl = url
        }

        override fun stopLoading() {
            stopLoadingCalled = true
        }

        override fun evaluateJavascript(
            script: String,
            resultCallback: ValueCallback<String>?,
        ) {
            evaluatedScripts += script
            callback = resultCallback
        }

        fun completeEvaluation() {
            callback?.onReceiveValue("null")
        }
    }

    private companion object {
        const val PINNED_ORIGIN = "https://example.com"
        const val PINNED_URL = "$PINNED_ORIGIN/app"
        const val IDP_URL = "https://idp.example.test/authorize?state=abc"
    }
}
