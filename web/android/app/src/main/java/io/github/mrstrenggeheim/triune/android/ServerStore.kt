// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.content.Context

/**
 * Persistence for the connected server URL plus a recent-servers list, backing
 * [ConnectActivity]. Mirrors the iOS shell's `ConnectView` model (entry +
 * recents); the native UI here is intentionally minimal.
 *
 * Organization presets (see [ManagedConfig]) are folded into the offered server
 * list only. A server is saved only when a user selects it.
 */
class ServerStore(
    context: Context,
    /** Organization presets; injectable so tests need no restrictions shadow. */
    val managed: ManagedConfig = ManagedConfig.from(context),
) {
    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /**
     * True once the user has picked a server. Presets deliberately don't count:
     * an admin preconfigures the list, but the user still taps to connect.
     */
    fun hasServer(): Boolean = currentServerUrl() != null

    /**
     * The current server, or null until the user picks a supported URL. A bare
     * Databricks workspace root resolves to its `/triune` mount so the shell
     * lands on the app instead of the workspace landing page. Expanded on read,
     * not on write, so the stored/offered entry stays what the user typed.
     */
    fun currentServerUrl(): String? {
        val saved = prefs.getString(KEY_CURRENT, null) ?: return null
        val stored = normalizeServerUrl(saved)?.takeIf(::supportsServer) ?: return null
        return databricksWorkspaceUiUrl(stored) ?: stored
    }

    /**
     * The servers to offer in the UI: organization presets first, then recents
     * they don't already cover. Presets join the one list rather than getting a
     * section of their own.
     */
    fun offeredServers(): List<String> =
        managed.serverUrls + recentServers().filterNot(managed::includes)

    /** Recently-connected servers, most recent first. */
    fun recentServers(): List<String> =
        prefs
            .getString(KEY_RECENTS, null)
            ?.split("\n")
            ?.mapNotNull { normalizeServerUrl(it) }
            ?.filter(::supportsServer)
            .orEmpty()

    /** Forget the automatic default while retaining recents for an explicit reconnect. */
    fun clearCurrent() {
        prefs.edit().remove(KEY_CURRENT).apply()
    }

    /** Set the current server and push it to the front of the recents list. */
    fun connect(url: String) {
        val target = requireNotNull(normalizeServerUrl(url)?.takeIf(::supportsServer))
        val saved = prefs.getString(KEY_RECENTS, null)?.split("\n").orEmpty()
        val recents = (listOf(target) + saved).distinct().take(MAX_RECENTS)
        prefs
            .edit()
            .putString(KEY_CURRENT, target)
            .putString(KEY_RECENTS, recents.joinToString("\n"))
            .apply()
    }

    private companion object {
        const val PREFS = "${BuildConfig.APPLICATION_ID}.servers"
        const val KEY_CURRENT = "current_server_url"
        const val KEY_RECENTS = "recent_server_urls"
        const val MAX_RECENTS = 8
    }
}
