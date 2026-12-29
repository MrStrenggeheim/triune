// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import java.io.InputStream

/**
 * Native server-entry screen, the Android counterpart to the iOS `ConnectView`:
 * a URL field plus a tappable server list (organization presets, then recents).
 * On connect it persists the server via [ServerStore] and hands off to
 * [MainActivity].
 *
 * [MainActivity] routes here on launch when no server has been configured yet.
 */
class ConnectActivity : ComponentActivity() {
    private val store by lazy { ServerStore(this) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_connect)

        if (BuildConfig.STORE_RELEASE) {
            findViewById<TextView>(R.id.connect_subtitle).setText(R.string.companion_subtitle)
        }
        val field = findViewById<EditText>(R.id.server_url)
        intent.getStringExtra(EXTRA_SERVER_URL)?.let(field::setText)
        intent.getStringExtra(EXTRA_ERROR)?.let { message ->
            findViewById<TextView>(R.id.error_text).apply {
                text = message
                visibility = View.VISIBLE
            }
        }
        findViewById<Button>(R.id.connect).setOnClickListener { connect(field.text.toString()) }
        findViewById<Button>(R.id.about).setOnClickListener { showAbout() }
        field.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO) {
                connect(field.text.toString())
                true
            } else {
                false
            }
        }

        renderRecents()
    }

    internal fun showAbout(openSite: () -> InputStream = { assets.open("mobile-site.json") }) {
        val base = if (BuildConfig.STORE_RELEASE) mobileSiteBase(openSite) else null
        val version =
            getString(R.string.about_version, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE)
        val dialog =
            AlertDialog
                .Builder(this)
                .setTitle(R.string.about_title)
                .setMessage(version)
                .setPositiveButton(android.R.string.ok, null)
        if (base != null) {
            dialog.setNeutralButton(R.string.privacy) { _, _ -> openLink("$base/privacy/") }
            dialog.setNegativeButton(R.string.support) { _, _ -> openLink("$base/support/") }
        }
        dialog.show()
    }

    private fun openLink(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: ActivityNotFoundException) {
            Toast
                .makeText(this, getString(R.string.browser_unavailable, url), Toast.LENGTH_LONG)
                .show()
        }
    }

    private fun connect(input: String) {
        val url = normalizeServerUrl(input)
        val error = findViewById<TextView>(R.id.error_text)
        if (url == null || !supportsServer(url)) {
            error.setText(
                when {
                    BuildConfig.STORE_RELEASE -> R.string.companion_invalid
                    url == null -> R.string.connect_invalid
                    else -> R.string.workspace_unavailable
                },
            )
            error.visibility = View.VISIBLE
            return
        }
        error.visibility = View.GONE
        store.connect(url)
        startActivity(
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(MainActivity.EXTRA_CONNECT_REQUEST, UserConnectRequests.issue())
            },
        )
        finish()
    }

    private fun renderRecents() {
        val servers = store.offeredServers()
        val container = findViewById<LinearLayout>(R.id.recents)
        findViewById<TextView>(R.id.recents_label).visibility =
            if (servers.isEmpty()) View.GONE else View.VISIBLE

        val inflater = LayoutInflater.from(this)
        for (url in servers) {
            val row = inflater.inflate(R.layout.item_recent, container, false) as TextView
            row.text = url
            row.setOnClickListener { connect(url) }
            container.addView(row)
        }
    }

    companion object {
        const val EXTRA_SERVER_URL = "${BuildConfig.APPLICATION_ID}.SERVER_URL"
        const val EXTRA_ERROR = "${BuildConfig.APPLICATION_ID}.CONNECT_ERROR"
    }
}
