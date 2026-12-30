// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.TextView
import androidx.activity.ComponentActivity
import java.net.URI
import java.util.concurrent.CancellationException

/** OIDC redirect receiver for browsers that fall back from Auth Tab to Custom Tabs. */
class OAuthCallbackActivity : ComponentActivity() {
    private val callbackHandoff by lazy { OAuthCallbackHandoff(applicationContext) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val callback = intent?.data?.toString()?.let { runCatching { URI(it) }.getOrNull() }
        if (callback == null || !OidcRedirect.matches(callback)) {
            finish()
            return
        }
        callbackHandoff.markInProgress()
        setContentView(
            TextView(this).apply {
                text = getString(R.string.oidc_completing)
                gravity = Gravity.CENTER
            },
        )
        val key = callback.toString()
        OAuthCallbackCompletions
            .start(key) { complete(callback) }
            .thenAccept { error ->
                runOnUiThread {
                    // A recreated instance has attached to the same completion and returns it.
                    if (isDestroyed) return@runOnUiThread
                    OAuthCallbackCompletions.finish(key)
                    returnToApp(error)
                }
            }
    }

    private fun complete(callback: URI) {
        try {
            OidcCredentials.shared(applicationContext).completeHandedOffSignIn(callback)
        } catch (_: CancellationException) {
            // The app cancelled or replaced this sign-in while the browser was open.
        }
    }

    private fun returnToApp(error: String?) {
        startActivity(
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(EXTRA_OAUTH_CALLBACK, true)
                error?.let { putExtra(EXTRA_OAUTH_ERROR, it) }
            },
        )
        finish()
    }

    companion object {
        const val EXTRA_OAUTH_CALLBACK = "${BuildConfig.APPLICATION_ID}.OAUTH_CALLBACK"
        const val EXTRA_OAUTH_ERROR = "${BuildConfig.APPLICATION_ID}.OAUTH_ERROR"
    }
}
