// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.Manifest
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.json.JSONObject
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.URI

/** Debug previews from one fresh emulator and one synthetic mobile-review session. */
@LargeTest
@RunWith(AndroidJUnit4::class)
class ScreenshotTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val device get() = UiDevice.getInstance(instrumentation)
    private val target get() = instrumentation.targetContext

    @Test
    fun capture() {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue("Run via recordScreenshots", args.containsKey("previewPort"))
        check(BuildConfig.DEBUG && Build.HARDWARE in setOf("ranchu", "goldfish"))
        val port = requireNotNull(args.getString("previewPort")?.toIntOrNull())
        require(port in 10000..65535)
        val server = "http://127.0.0.1:$port"
        val store = ServerStore(target)
        check(!store.hasServer() && store.offeredServers().isEmpty()) {
            "Use a fresh emulator without saved or managed servers"
        }
        verifyDemo(server)

        if (Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(
                target.packageName,
                Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        val intent =
            checkNotNull(target.packageManager.getLaunchIntentForPackage(target.packageName))
        target.startActivity(intent)
        val field =
            checkNotNull(
                device.wait(Until.findObject(By.res(target.packageName, "server_url")), 20_000),
            ) { "Native Triune setup did not appear" }
        val connect = checkNotNull(device.findObject(By.res(target.packageName, "connect")))
        capturePng("01-setup.png")
        field.text = server
        check(field.text == server)
        connect.click()

        // The sidebar picker can hide the native switch button before the chat paints.
        val welcome =
            By.pkg(target.packageName).textContains("Synthetic chat with scripted replies")
        check(device.wait(Until.hasObject(welcome), 45_000)) {
            "The synthetic conversation did not render"
        }
        capturePng("02-chat.png")
    }

    private fun verifyDemo(server: String) {
        val request = OAuthHttpRequest(URI(server + ServerManifest.PATH))
        val response = UrlConnectionOAuthTransport().execute(request)
        check(response.status == 200 && response.uri == request.uri)
        val manifest = JSONObject(response.body.decodeToString())
        val companion = manifest.getJSONObject("mobile_companion")
        check(
            manifest.getString("server_version") == "synthetic-demo" &&
                manifest.getJSONObject("auth").getString("mode") == "none" &&
                companion.getInt("version") == 1 &&
                companion.getBoolean("demo") &&
                companion.getString("privacy_url") == "/privacy/" &&
                companion.getJSONArray("recipients").let {
                    it.length() == 1 && it.getString(0) == "Local demo simulator"
                },
        ) { "Expected the isolated mobile-review fixture" }
    }

    private fun capturePng(name: String) {
        check(device.currentPackageName == target.packageName) { "Triune is not in front" }
        val dir = File(checkNotNull(target.getExternalFilesDir(null)), "preview-screenshots")
        check(dir.isDirectory || dir.mkdir())
        val file = File(dir, name)
        check(!file.exists() && device.takeScreenshot(file) && file.length() > 0) {
            "Failed to write $name"
        }
    }
}
