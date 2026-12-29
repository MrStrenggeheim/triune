// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.net.URI

internal fun mobileManifestBody(
    envelope: String = "1",
    auth: String = """{"mode":"accounts"}""",
    version: String = "1",
    operator: String = "\"Example Studio\"",
    recipients: String = """["Example AI"]""",
    privacy: String = "\"https://studio.example/privacy\"",
    revision: String = "\"${"a0".repeat(32)}\"",
    extra: String = "",
) = """
    {"manifest_version":$envelope,"auth":$auth,
     "mobile_companion":{"version":$version,"operator":$operator,"recipients":$recipients,
       "privacy_url":$privacy,"revision":$revision$extra}}
    """.trimIndent()

@RunWith(RobolectricTestRunner::class)
class ServerManifestTest {
    private val json = mapOf("Content-Type" to "application/json; charset=utf-8")

    @Test
    fun `live accounts require an integer envelope and numeric profile version one`() {
        assertTrue(parse(mobileManifestBody()).supportsMobileCompanion)
        val newer = mobileManifestBody(envelope = "2", version = "1.0")
        assertTrue(parse(newer).supportsMobileCompanion)
        for (bad in listOf("true", "false", "\"1\"", "null", "0", "-1", "1.1", "{}", "[]")) {
            assertFalse(bad, parse(mobileManifestBody(envelope = bad)).supportsMobileCompanion)
            assertFalse(bad, parse(mobileManifestBody(version = bad)).supportsMobileCompanion)
        }
        assertFalse(parse(mobileManifestBody(version = "2")).supportsMobileCompanion)
        val body = mobileManifestBody()
        assertFalse(parse(body.replace("\"manifest_version\":1,", "")).supportsMobileCompanion)
        val missingAuth = body.replace("\"auth\":{\"mode\":\"accounts\"},", "")
        assertFalse(parse(missingAuth).supportsMobileCompanion)
        assertFalse(parse("$body trailing").supportsMobileCompanion)
        assertFalse(parse(body.replace("\"operator\"", "operator")).supportsMobileCompanion)
    }

    @Test
    fun `store eligibility requires accounts or native Android OIDC`() {
        val redirect = OidcRedirect.REDIRECT_URI
        val oidc =
            """{"mode":"oidc","native_redirect_uris":["$redirect"],"session_cookie":"ap_session"}"""
        assertTrue(parse(mobileManifestBody(auth = oidc)).supportsMobileCompanion)
        for (auth in listOf(
            "null",
            "{}",
            "\"accounts\"",
            """{"mode":"none"}""",
            """{"mode":"custom"}""",
            """{"mode":"header"}""",
            """{"mode":"oidc"}""",
            oidc.replace("ap_session", "sid"),
            oidc.replace(redirect, "io.github.mrstrenggeheim.triune.ios:/oauth/callback"),
            oidc.replace("[\"$redirect\"]", "\"$redirect\""),
        )) {
            assertFalse(auth, parse(mobileManifestBody(auth = auth)).supportsMobileCompanion)
        }
    }

    @Test
    fun `store rejects demo and requires a lowercase revision`() {
        assertTrue(parse(mobileManifestBody(extra = ",\"demo\":false")).supportsMobileCompanion)
        for (demo in listOf("true", "null", "\"false\"", "0")) {
            val body = mobileManifestBody(extra = ",\"demo\":$demo")
            assertFalse(demo, parse(body).supportsMobileCompanion)
        }
        val missing = mobileManifestBody().substringBefore(",\"revision\"") + "}}"
        assertFalse(parse(missing).supportsMobileCompanion)
        val demo = missing.dropLast(2) + ",\"demo\":true}}"
        assertFalse(parse(demo, "http://127.0.0.1:12345").supportsMobileCompanion)
        for (bad in listOf("A".repeat(64), "z".repeat(64), "a".repeat(63), "a".repeat(65))) {
            val body = mobileManifestBody(revision = "\"$bad\"")
            assertFalse(bad, parse(body).supportsMobileCompanion)
        }
        assertFalse(parse(mobileManifestBody(revision = "null")).supportsMobileCompanion)
    }

    @Test
    fun `names count Unicode code points and every recipient must pass`() {
        val name = "\"${"😀".repeat(100)}\""

        fun recipients(count: Int) = List(count) { name }.joinToString(",", "[", "]")
        val full = mobileManifestBody(operator = name, recipients = recipients(24))
        assertTrue(parse(full).supportsMobileCompanion)
        for (bad in listOf("[]", "null", "\"AI\"", recipients(25))) {
            assertFalse(bad, parse(mobileManifestBody(recipients = bad)).supportsMobileCompanion)
        }
        val names =
            listOf(
                "null",
                "7",
                "\"  \"",
                "\"${"x".repeat(101)}\"",
                "\"a\\nb\"",
                "\"a\\u202eb\"",
                "\"a\\u2028b\"",
                "\"a\\u2029b\"",
                "\"a\\ue000b\"",
            )
        for (bad in names) {
            assertFalse(bad, parse(mobileManifestBody(operator = bad)).supportsMobileCompanion)
            val mixed = mobileManifestBody(recipients = "[\"AI\",$bad]")
            assertFalse(bad, parse(mixed).supportsMobileCompanion)
        }
    }

    @Test
    fun `privacy requires public HTTPS without credentials or URL parameters`() {
        fun accepts(url: String) =
            parse(mobileManifestBody(privacy = "\"$url\"")).supportsMobileCompanion

        assertTrue(accepts("https://studio.example.:8443/privacy%20policy"))
        assertFalse(parse(mobileManifestBody(privacy = "null")).supportsMobileCompanion)
        val privateSuffixes =
            listOf("local", "LOCALHOST", "internal", "lan", "home", "invalid", "test", "arpa")
        for (suffix in privateSuffixes) {
            assertFalse(suffix, accepts("https://studio.$suffix./privacy"))
        }
        val invalid =
            listOf(
                "/privacy/",
                "http://studio.example",
                "https://studio",
                "https://127.0.0.1",
                "https://[::1]",
                "https://name@studio.example/",
                "https://studio.example:99999/",
                "https://studio.example/?",
                "https://studio.example/#",
                "not a URL",
            )
        invalid.forEach { assertFalse(it, accepts(it)) }
    }

    @Test
    fun `only a successful JSON response qualifies for store use`() {
        fun accepts(
            type: String?,
            status: Int = 200,
        ) = ServerManifest
            .fetch("https://studio.example") {
                OAuthHttpResponse(it.uri, status, mobileManifestBody().toByteArray(), type)
            }.supportsMobileCompanion

        assertTrue(accepts("Application/JSON; charset=utf-8"))
        assertTrue(accepts("application/vnd.triune+json"))
        assertFalse(accepts("application/json", 302))
        assertFalse(accepts(null))
        assertFalse(accepts("application/jsonp"))
        assertFalse(accepts("text/html; format=json"))
        assertFalse(accepts("text/notjson"))
    }

    @Test
    fun `a mounted store server advertises its registered callback at the HTTPS origin`() {
        val url = "https://studio.example.test:8443/triune/"
        val server = requireNotNull(normalizeServerUrl(url, storeRelease = true))
        assertEquals(url, server)
        val redirect = "io.github.mrstrenggeheim.triune.android:/oauth/callback"
        val oidc =
            """{"mode":"oidc","session_cookie":"__Host-ap_session",
                "native_redirect_uris":["$redirect"]}"""
        val manifest =
            ServerManifest.fetch(server) { request ->
                assertEquals(
                    URI("https://studio.example.test:8443/.well-known/triune.json"),
                    request.uri,
                )
                OAuthHttpResponse(
                    request.uri,
                    200,
                    mobileManifestBody(auth = oidc).toByteArray(),
                    "application/json",
                )
            }
        assertTrue(manifest.supportsMobileCompanion)
        assertEquals("__Host-ap_session", manifest.nativeSignInCookie(OidcRedirect.REDIRECT_URI))
        val routes =
            listOf("auth/login", "auth/native-token", "v1/me", "oauth/token", "oauth/revoke")
        for (route in routes) {
            assertEquals(URI(url + route), serverEndpoint(server, "/$route"))
        }
    }

    @Test
    fun `reads an OIDC manifest at the origin with its cookie and native redirects`() {
        LocalHttpServer {
            LocalHttpServer.Response(
                200,
                """
                {"manifest_version": 1, "server_version": "0.18.0", "auth": {"mode": "oidc",
                 "session_cookie": "ap_session",
                 "native_redirect_uris": ["${OidcRedirect.REDIRECT_URI}", 7, null]}}
                """.trimIndent(),
                json,
            )
        }.use { server ->
            val manifest = ServerManifest.fetch("${server.origin}/triune/?o=1#chat")

            assertEquals(
                ServerManifest(
                    1.0,
                    ServerManifest.Auth(
                        ServerManifest.Mode.OIDC,
                        "ap_session",
                        listOf("io.github.mrstrenggeheim.triune.android:/oauth/callback"),
                    ),
                ),
                manifest,
            )
            assertEquals(listOf("GET"), server.requests.map { it.method })
            assertEquals(listOf("/.well-known/triune.json"), server.requests.map { it.path })
        }
    }

    @Test
    fun `an auth block without native redirects lists none`() {
        val manifest = parse("""{"manifest_version": 1, "auth": {"mode": "accounts"}}""")

        assertEquals(
            ServerManifest.Auth(ServerManifest.Mode.ACCOUNTS, null, emptyList()),
            manifest.auth,
        )
    }

    @Test
    fun `unknown modes and cookie names are not trusted`() {
        assertNull(parse("""{"manifest_version": 1, "auth": {"mode": "magic"}}""").auth)
        assertNull(parse("""{"manifest_version": 1, "auth": "oidc"}""").auth)
        assertNull(
            parse(
                """{"manifest_version": 1, "auth": {"mode": "oidc", "session_cookie": "sid"}}""",
            ).auth!!.sessionCookie,
        )
    }

    @Test
    fun `the __Host- cookie is only kept for https servers`() {
        val body =
            """{"manifest_version":2,"auth":{"mode":"oidc","session_cookie":"__Host-ap_session"}}"""

        assertNull(parse(body, "http://triune.example").auth!!.sessionCookie)
        assertEquals("__Host-ap_session", parse(body).auth!!.sessionCookie)
    }

    @Test
    fun `anything short of a manifest is the baseline`() {
        listOf(
            "",
            "<html></html>",
            "{",
            "[]",
            """{"auth": {"mode": "oidc"}}""",
            """{"manifest_version": "1"}""",
            """{"manifest_version": true}""",
            """{"manifest_version": null}""",
        ).forEach { body ->
            assertEquals(body, ServerManifest.BASELINE, parse(body))
        }
    }

    @Test
    fun `failed responses are the baseline`() {
        val manifest = """{"manifest_version": 1, "auth": {"mode": "oidc"}}"""
        listOf(
            LocalHttpServer.Response(404, """{"detail": "Not Found"}""", json),
            LocalHttpServer.Response(500, manifest, json),
            LocalHttpServer.Response(200, manifest, mapOf("Content-Type" to "text/html")),
            LocalHttpServer.Response(200, manifest),
        ).forEach { response ->
            LocalHttpServer { response }.use { server ->
                assertEquals(
                    response.toString(),
                    ServerManifest.BASELINE,
                    ServerManifest.fetch(server.origin),
                )
            }
        }
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-b5bcd520988380")
    fun `a redirect is not followed`() {
        LocalHttpServer { request ->
            if (request.path == "/elsewhere.json") {
                LocalHttpServer.Response(200, """{"manifest_version": 1}""", json)
            } else {
                LocalHttpServer.Response(302, headers = mapOf("Location" to "/elsewhere.json"))
            }
        }.use { server ->
            assertEquals(ServerManifest.BASELINE, ServerManifest.fetch(server.origin))
            assertEquals(listOf("/.well-known/triune.json"), server.requests.map { it.path })
        }
    }

    @Test
    fun `a manifest still arriving at the deadline is the baseline`() {
        val manifest = """{"manifest_version": 1, "auth": {"mode": "oidc"}}"""
        val trickled = LocalHttpServer.Response(200, manifest, json, trickleMillis = 100)
        LocalHttpServer { trickled }.use { server ->
            assertEquals(
                ServerManifest.BASELINE,
                ServerManifest.fetch(server.origin, UrlConnectionOAuthTransport(timeoutMs = 500)),
            )
        }
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-11362804856a99")
    fun `an unreachable or non-http server is the baseline`() {
        LocalHttpServer.withDroppingServer { origin ->
            assertEquals(ServerManifest.BASELINE, ServerManifest.fetch(origin))
        }
        assertEquals(ServerManifest.BASELINE, ServerManifest.fetch("ftp://triune.example"))
        assertEquals(ServerManifest.BASELINE, ServerManifest.fetch("not a url"))
    }

    @Test
    fun `native sign-in needs OIDC, the app redirect and a session cookie`() {
        val redirect = "io.github.mrstrenggeheim.triune.android:/oauth/callback"

        fun manifest(
            mode: ServerManifest.Mode,
            cookie: String?,
            redirects: List<String>,
        ) = ServerManifest(1.0, ServerManifest.Auth(mode, cookie, redirects))

        assertEquals(
            "ap_session",
            manifest(ServerManifest.Mode.OIDC, "ap_session", listOf(redirect))
                .nativeSignInCookie(redirect),
        )
        assertNull(
            manifest(
                ServerManifest.Mode.OIDC,
                "ap_session",
                listOf("io.github.mrstrenggeheim.triune.ios:/oauth/callback"),
            ).nativeSignInCookie(redirect),
        )
        assertNull(
            manifest(ServerManifest.Mode.OIDC, null, listOf(redirect)).nativeSignInCookie(redirect),
        )
        assertNull(
            manifest(ServerManifest.Mode.ACCOUNTS, "ap_session", listOf(redirect))
                .nativeSignInCookie(redirect),
        )
        assertNull(ServerManifest.BASELINE.nativeSignInCookie(redirect))
    }

    private fun parse(
        body: String,
        serverUrl: String = "https://triune.example",
    ) = ServerManifest.parse(body.toByteArray(), serverUrl)
}
