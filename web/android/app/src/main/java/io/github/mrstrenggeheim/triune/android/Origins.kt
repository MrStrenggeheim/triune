// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.net.Uri
import java.net.URI

/**
 * Normalizes a URL to its origin (`scheme://host[:port]`), the unit of trust
 * the bridge and navigation gating compare on. Returns null for anything
 * without both a scheme and host.
 */
fun originOf(url: String?): String? {
    val uri = url?.let(Uri::parse) ?: return null
    val scheme = uri.scheme?.lowercase() ?: return null
    val host = uri.host?.lowercase() ?: return null
    // Canonicalize like a browser origin (WHATWG): lowercase scheme + host and
    // omit the default port — so an explicit `https://host:443` (or odd casing)
    // the user typed compares equal to the WebView's normalized `https://host`.
    // The pinned origin and every page URL both flow through here, so they
    // canonicalize identically.
    val port = uri.port
    val hasExplicitPort =
        port != -1 &&
            !(scheme == "https" && port == 443) &&
            !(scheme == "http" && port == 80)
    return if (hasExplicitPort) "$scheme://$host:$port" else "$scheme://$host"
}

/**
 * True for the only two schemes the WebView loads inline (http/https). This
 * gates a security boundary (which navigations load in the bridged WebView vs.
 * trigger login / hand off to the system), so it lowercases internally rather
 * than trust callers to pre-normalize — `"HTTPS"` counts. Everything else
 * (mailto:, intent:, about:, chrome-error://, null) is handed off or ignored.
 */
fun isHttpScheme(scheme: String?): Boolean {
    val normalized = scheme?.lowercase() ?: return false
    return normalized == "http" || normalized == "https"
}

/**
 * [routePath] (absolute, e.g. `/auth/login`) under [serverUrl]'s mount, without its query or
 * fragment: `https://h/triune/` + `/v1/me` is `https://h/triune/v1/me`.
 */
internal fun serverEndpoint(
    serverUrl: String,
    routePath: String,
): URI? {
    if (!routePath.startsWith("/")) return null
    val uri = runCatching { URI(serverUrl) }.getOrNull() ?: return null
    if (!isHttpScheme(uri.scheme) || uri.rawUserInfo != null) return null
    val authority = uri.rawAuthority?.takeIf(String::isNotEmpty) ?: return null
    val mount = uri.rawPath.orEmpty().trimEnd('/')
    return runCatching { URI("${uri.scheme.lowercase()}://$authority$mount$routePath") }.getOrNull()
}

/** Only the local hosts allowed by the Debug network security policy may run previews. */
internal fun isDevelopmentServer(url: String?): Boolean =
    url?.let(Uri::parse)?.host?.lowercase() in setOf("localhost", "127.0.0.1", "10.0.2.2")

/**
 * Normalize user-entered server text into a loadable URL, or null if it isn't a
 * usable http(s) address. Adds a default `https://` scheme when omitted and
 * keeps the trailing slash on store mounts so relative page links resolve there.
 */
fun normalizeServerUrl(
    input: String,
    storeRelease: Boolean = BuildConfig.STORE_RELEASE,
): String? {
    val trimmed = input.trim().ifBlank { return null }
    // No internal whitespace — a stray newline would otherwise split the
    // newline-delimited recents store into bogus entries.
    if (trimmed.any { it.isWhitespace() }) return null
    val withScheme = if (trimmed.contains("://")) trimmed else "https://$trimmed"
    val uri = runCatching { URI(withScheme) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase() ?: return null
    if (!isHttpScheme(scheme)) return null
    if (uri.host.isNullOrBlank() || uri.rawUserInfo != null) return null
    if (uri.port != -1 && uri.port !in 1..65535) return null
    if (scheme != "https" && (storeRelease || !isDevelopmentServer(withScheme))) return null
    if (storeRelease && uri.rawPath.orEmpty().length > 1) return withScheme
    return withScheme.trimEnd('/')
}
