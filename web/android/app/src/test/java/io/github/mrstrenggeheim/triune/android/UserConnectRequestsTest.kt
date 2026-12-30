// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.content.DialogInterface
import android.content.Intent
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog
import java.io.FileNotFoundException

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class UserConnectRequestsTest {
    @Test
    fun `connect screen starts the shell with a request that counts once`() {
        val activity = Robolectric.buildActivity(ConnectActivity::class.java).setup().get()
        activity.findViewById<EditText>(R.id.server_url).setText("https://example.com")
        activity.findViewById<Button>(R.id.connect).performClick()

        val started = shadowOf(activity).nextStartedActivity
        val token = started.getStringExtra(MainActivity.EXTRA_CONNECT_REQUEST)

        assertEquals(MainActivity::class.java.name, started.component!!.className)
        assertTrue(UserConnectRequests.consume(token))
        // A restored activity is relaunched with the same intent: not a fresh tap.
        assertFalse(UserConnectRequests.consume(token))
    }

    @Test
    fun `setup keeps an unsupported address editable and reconnects only after correction`() {
        val activity = Robolectric.buildActivity(ConnectActivity::class.java).setup().get()
        val field = activity.findViewById<EditText>(R.id.server_url)
        val connect = activity.findViewById<Button>(R.id.connect)
        val error = activity.findViewById<TextView>(R.id.error_text)
        val rejected = "http://remote.example.test"
        field.setText(rejected)
        connect.performClick()
        assertEquals(rejected, field.text.toString())
        assertEquals(View.VISIBLE, error.visibility)
        assertTrue(error.text.isNotBlank())
        assertNull(shadowOf(activity).nextStartedActivity)
        assertFalse(ServerStore(activity).hasServer())

        val corrected = "https://remote.example.test"
        field.setText(corrected)
        connect.performClick()
        assertEquals(View.GONE, error.visibility)
        assertEquals(corrected, ServerStore(activity).currentServerUrl())
        val started = shadowOf(activity).nextStartedActivity
        assertEquals(MainActivity::class.java.name, started.component!!.className)
    }

    @Test
    fun `about shows the installed build version without connecting`() {
        val activity = Robolectric.buildActivity(ConnectActivity::class.java).setup().get()

        activity.findViewById<Button>(R.id.about).performClick()

        val dialog = ShadowAlertDialog.getLatestAlertDialog()
        assertTrue(dialog.isShowing)
        assertEquals(
            activity.getString(
                R.string.about_version,
                BuildConfig.VERSION_NAME,
                BuildConfig.VERSION_CODE,
            ),
            dialog.findViewById<android.widget.TextView>(android.R.id.message)?.text,
        )
        assertNull(shadowOf(activity).nextStartedActivity)
    }

    @Test
    fun `the installed app includes all distribution notices`() {
        val activity = Robolectric.buildActivity(ConnectActivity::class.java).setup().get()
        val assets =
            listOf(
                "LICENSE",
                "NOTICE",
                "LICENSES/Apache-2.0.txt",
                "LICENSES/Bundled-notices.txt",
                "LICENSES/PolyForm-Noncommercial-1.0.0.txt",
                "LICENSES/Triune-changes.txt",
            )
        assets.forEach { path ->
            activity.assets.open("legal/$path").use { assertTrue(path, it.read() != -1) }
        }
    }

    @Test
    fun `about hides both actions when the publisher site is missing or malformed`() {
        val activity = Robolectric.buildActivity(ConnectActivity::class.java).setup().get()

        fun checkVersionOnly() {
            val dialog = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(dialog.getButton(DialogInterface.BUTTON_POSITIVE).isShown)
            assertFalse(dialog.getButton(DialogInterface.BUTTON_NEUTRAL)?.isShown == true)
            assertFalse(dialog.getButton(DialogInterface.BUTTON_NEGATIVE)?.isShown == true)
            dialog.dismiss()
            assertNull(shadowOf(activity).nextStartedActivity)
        }

        activity.showAbout { throw FileNotFoundException() }
        checkVersionOnly()
        val valid = """{"baseURL":"https://studio.example.com/triune"}"""
        for (invalid in listOf(
            """{"baseURL":null}""",
            """{"baseURL":42}""",
            "{}",
            "[]",
            "$valid trailing",
            valid.dropLast(1),
            valid.replace("{", """{"baseURL":null,"""),
            valid.replace("{", """{"other":true,"""),
            valid.replace("https:", "http:"),
            valid.replace("studio", "user@studio"),
            valid.replace("studio", "stüdio"),
            valid.replace("studio", "a".repeat(64)),
            valid.replace("studio.example.com", "127.0.0.1"),
            valid.replace("studio.example.com", "localhost"),
            valid.replace(".com", ".local"),
            valid.replace(".com", ".com:443"),
            valid.replace("/triune", "/triune/"),
            valid.replace("/triune", "/other"),
            valid.replace("/triune", "/triune?"),
            valid.replace("/triune", "/triune#"),
        )) {
            activity.showAbout { invalid.byteInputStream() }
            checkVersionOnly()
        }
    }

    @Test
    fun `about opens public help links outside the WebView only in the store build`() {
        val activity = Robolectric.buildActivity(ConnectActivity::class.java).setup().get()
        val links =
            mapOf(
                DialogInterface.BUTTON_NEUTRAL to "privacy",
                DialogInterface.BUTTON_NEGATIVE to "support",
            )
        for ((id, path) in links) {
            activity.showAbout {
                """{"baseURL":"https://studio.example.com/triune"}""".byteInputStream()
            }
            val dialog = ShadowAlertDialog.getLatestAlertDialog()
            val button = dialog.getButton(id)
            if (BuildConfig.STORE_RELEASE) {
                assertTrue(requireNotNull(button).isShown)
                button.performClick()
                shadowOf(activity.mainLooper).idle()
                val intent = shadowOf(activity).nextStartedActivity
                assertEquals(Intent.ACTION_VIEW, intent.action)
                assertEquals("https://studio.example.com/triune/$path/", intent.dataString)
            } else {
                assertFalse(button?.isShown == true)
                dialog.dismiss()
            }
        }
    }

    @Test
    fun `a token this process did not issue is not a request`() {
        val issued = UserConnectRequests.issue()

        assertFalse(UserConnectRequests.consume(null))
        assertFalse(UserConnectRequests.consume("from-before-process-death"))
        assertTrue(UserConnectRequests.consume(issued))
    }

    @Test
    fun `only the latest request counts`() {
        val superseded = UserConnectRequests.issue()
        val latest = UserConnectRequests.issue()

        assertFalse(UserConnectRequests.consume(superseded))
        assertTrue(UserConnectRequests.consume(latest))
    }
}
