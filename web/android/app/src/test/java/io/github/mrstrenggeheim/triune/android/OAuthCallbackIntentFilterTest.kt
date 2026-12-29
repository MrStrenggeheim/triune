// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.content.Intent
import android.net.Uri
import android.view.ViewGroup
import android.widget.TextView
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class OAuthCallbackIntentFilterTest {
    private val context = ApplicationProvider.getApplicationContext<android.content.Context>()
    private val scheme = "io.github.mrstrenggeheim.triune.android"

    @Test
    fun `the callback advertised to the server opens the installed Triune receiver`() {
        assertEquals(scheme, context.packageName)
        val redirect = Uri.parse("${OidcRedirect.REDIRECT_URI}?code=c&state=s")
        val intent =
            Intent(Intent.ACTION_VIEW, redirect)
                .addCategory(Intent.CATEGORY_BROWSABLE)
                .setPackage(context.packageName)
        val component = intent.resolveActivity(context.packageManager)
        assertEquals(OAuthCallbackActivity::class.java.name, component?.className)
        val ios = "io.github.mrstrenggeheim.triune.ios:/oauth/callback"
        assertEquals(emptyList<String>(), receivers(ios))
    }

    @Test
    fun `browser redirects reach the callback receiver only at the registered callbacks`() {
        assertEquals(
            listOf(OAuthCallbackActivity::class.java.name),
            receivers("$scheme:/oauth/callback?code=c&state=s"),
        )
        assertEquals(
            if (DatabricksOAuthConfiguration.configured) {
                listOf(WorkspaceCallbackActivity::class.java.name)
            } else {
                emptyList<String>()
            },
            receivers("$scheme://mobile-redirect?code=c&state=s"),
        )
        assertEquals(emptyList<String>(), receivers("$scheme:/somewhere-else"))
        assertEquals(emptyList<String>(), receivers("$scheme://oauth/callback?code=c"))
    }

    @Test
    fun `the receiver names the sign-in it is completing`() {
        assertEquals(
            "Completing sign-in…",
            receiverText("$scheme:/oauth/callback?code=c&state=s"),
        )
    }

    private fun receiverText(uri: String): String {
        val intent = Intent(context, OAuthCallbackActivity::class.java).setData(Uri.parse(uri))
        val activity =
            Robolectric
                .buildActivity(
                    OAuthCallbackActivity::class.java,
                    intent,
                ).create()
                .get()
        val content =
            activity
                .findViewById<ViewGroup>(
                    android.R.id.content,
                ).getChildAt(0) as TextView
        return content.text.toString()
    }

    private fun receivers(uri: String): List<String> =
        context.packageManager
            .queryIntentActivities(
                Intent(Intent.ACTION_VIEW, Uri.parse(uri)).addCategory(Intent.CATEGORY_BROWSABLE),
                0,
            ).map { it.activityInfo.name }
}
