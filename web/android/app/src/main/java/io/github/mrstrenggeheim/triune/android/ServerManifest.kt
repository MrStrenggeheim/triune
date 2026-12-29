// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.net.Uri
import android.util.JsonReader
import android.util.JsonToken
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

/**
 * A server's `/.well-known/triune.json`, read before loading so the shell can adapt to it.
 *
 * Mirrors the desktop and iOS readers: anything short of a well-formed manifest (404 from an
 * older server, unreachable host, HTML, malformed JSON, wrong types) is the [BASELINE], meaning
 * "keep the existing behavior". Gate on `manifestVersion >= N`, never `== N`.
 */
internal data class ServerManifest(
    val manifestVersion: Double,
    /** The `auth` block, or null when absent or untrustworthy. */
    val auth: Auth?,
    val supportsMobileCompanion: Boolean = false,
) {
    data class Auth(
        val mode: Mode,
        /** `__Host-ap_session` or `ap_session`; never the `__Host-` name for an http server. */
        val sessionCookie: String?,
        /** Redirect URIs the server accepts for native sign-in; empty when it names none. */
        val nativeRedirectUris: List<String>,
    )

    enum class Mode(
        val wireName: String,
    ) {
        OIDC("oidc"),
        ACCOUNTS("accounts"),
        HEADER("header"),
        CUSTOM("custom"),
        NONE("none"),
    }

    /** The session cookie when the server offers native OIDC sign-in to [redirectUri]. */
    fun nativeSignInCookie(redirectUri: String): String? {
        val auth = auth ?: return null
        if (auth.mode != Mode.OIDC || redirectUri !in auth.nativeRedirectUris) return null
        return auth.sessionCookie
    }

    companion object {
        /** What a server without the manifest route implies. */
        val BASELINE = ServerManifest(0.0, null)

        const val PATH = "/.well-known/triune.json"
        private const val FETCH_TIMEOUT_MS = 5_000
        private val SESSION_COOKIE_NAMES = setOf("__Host-ap_session", "ap_session")
        private val JSON_MEDIA_TYPE = Regex("""application/(?:[a-z0-9][a-z0-9!#$&^_.+-]*\+)?json""")
        private val REVISION = Regex("[a-f0-9]{64}")
        private val INVALID_NAME = Regex("""[\p{C}\p{Zl}\p{Zp}]""")
        private val PRIVATE_SUFFIXES =
            setOf("local", "localhost", "internal", "lan", "home", "invalid", "test", "arpa")

        /** Reads the manifest at [serverUrl]'s origin without following redirects. Blocking. */
        fun fetch(
            serverUrl: String,
            transport: OAuthTransport = UrlConnectionOAuthTransport(FETCH_TIMEOUT_MS),
        ): ServerManifest {
            val origin = originOf(serverUrl) ?: return BASELINE
            if (!isHttpScheme(Uri.parse(origin).scheme)) return BASELINE
            val uri = runCatching { URI(origin + PATH) }.getOrNull() ?: return BASELINE
            val response =
                try {
                    transport.execute(
                        OAuthHttpRequest(uri, headers = mapOf("Accept" to "application/json")),
                    )
                } catch (_: Exception) {
                    return BASELINE
                }
            if (response.status !in 200..299) return BASELINE
            val type = response.contentType?.lowercase() ?: return BASELINE
            if ("json" !in type) return BASELINE
            val manifest = parse(response.body, serverUrl)
            // Preserve legacy discovery for development servers with nonstandard media types.
            if (!JSON_MEDIA_TYPE.matches(type.substringBefore(';').trim())) {
                return manifest.copy(supportsMobileCompanion = false)
            }
            return manifest
        }

        /** The manifest in a response body, or [BASELINE] when it is not one. */
        fun parse(
            body: ByteArray,
            serverUrl: String,
        ): ServerManifest {
            val source: String
            val document =
                try {
                    source = body.decodeToString(throwOnInvalidSequence = true)
                    JSONObject(source)
                } catch (_: Exception) {
                    return BASELINE
                }
            val version = finiteNumber(document.opt("manifest_version")) ?: return BASELINE
            val manifest = ServerManifest(version, auth(document.opt("auth"), serverUrl))
            if (version < 1 || version % 1.0 != 0.0) return manifest
            if (
                manifest.auth?.mode != Mode.ACCOUNTS &&
                manifest.nativeSignInCookie(OidcRedirect.REDIRECT_URI) == null
            ) {
                return manifest
            }
            val profile = document.optJSONObject("mobile_companion") ?: return manifest
            return manifest.copy(
                supportsMobileCompanion = validProfile(profile) && isJsonDocument(source),
            )
        }

        // Android's JSONObject accepts comments, unquoted keys and trailing data.
        private fun isJsonDocument(source: String): Boolean =
            try {
                JsonReader(source.reader()).use {
                    it.skipValue()
                    it.peek() == JsonToken.END_DOCUMENT
                }
            } catch (_: Exception) {
                false
            }

        /** Match the live profile in capabilities.ts. Debug previews bypass the store gate. */
        private fun validProfile(profile: JSONObject): Boolean {
            if (finiteNumber(profile.opt("version")) != 1.0) return false
            if (profile.has("demo") && profile.opt("demo") != false) return false
            val revision = profile.opt("revision") as? String ?: return false
            if (!REVISION.matches(revision)) return false
            if (!disclosureName(profile.opt("operator"))) return false
            val recipients = profile.optJSONArray("recipients") ?: return false
            if (recipients.length() !in 1..24) return false
            for (index in 0 until recipients.length()) {
                if (!disclosureName(recipients.opt(index))) return false
            }
            return publicPolicy(profile.opt("privacy_url") as? String ?: return false)
        }

        private fun disclosureName(value: Any?): Boolean =
            value is String &&
                value.isNotBlank() &&
                value.codePointCount(0, value.length) <= 100 &&
                !INVALID_NAME.containsMatchIn(value)

        private fun publicPolicy(value: String): Boolean {
            val uri = runCatching { URI(value) }.getOrNull() ?: return false
            val host = uri.host?.lowercase()?.removeSuffix(".") ?: return false
            val suffix = host.substringAfterLast('.')
            return uri.scheme.equals("https", ignoreCase = true) &&
                uri.rawUserInfo == null &&
                uri.rawQuery == null &&
                uri.rawFragment == null &&
                uri.port <= 65535 &&
                '.' in host &&
                ':' !in host &&
                !suffix.all(Char::isDigit) &&
                suffix !in PRIVATE_SUFFIXES
        }

        /** Only known modes and the two real cookie names pass, and `__Host-` only for https. */
        fun auth(
            raw: Any?,
            serverUrl: String,
        ): Auth? {
            val block = raw as? JSONObject ?: return null
            val modeName = block.opt("mode") as? String ?: return null
            val mode = Mode.entries.firstOrNull { it.wireName == modeName } ?: return null
            var sessionCookie =
                (block.opt("session_cookie") as? String)?.takeIf(SESSION_COOKIE_NAMES::contains)
            if (sessionCookie?.startsWith("__Host-") == true &&
                Uri.parse(serverUrl).scheme?.lowercase() != "https"
            ) {
                sessionCookie = null
            }
            val redirects = block.opt("native_redirect_uris") as? JSONArray
            val nativeRedirectUris =
                redirects?.let { list ->
                    (0 until list.length()).mapNotNull { list.opt(it) as? String }
                }
            return Auth(mode, sessionCookie, nativeRedirectUris.orEmpty())
        }

        /** A finite JSON number; JSON booleans parse as [Boolean], so they never pass. */
        private fun finiteNumber(raw: Any?): Double? =
            (raw as? Number)?.toDouble()?.takeIf { it.isFinite() }
    }
}
