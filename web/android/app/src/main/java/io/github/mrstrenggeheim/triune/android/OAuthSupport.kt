// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

internal fun queryItems(uri: URI): List<Pair<String, String?>> {
    val query = uri.rawQuery?.takeIf { it.isNotEmpty() } ?: return emptyList()
    return query.split('&').map { field ->
        val parts = field.split('=', limit = 2)
        decodeForm(parts[0]) to parts.getOrNull(1)?.let(::decodeForm)
    }
}

internal fun formEncode(value: String): String =
    URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

private fun decodeForm(value: String): String = URLDecoder.decode(value, Charsets.UTF_8.name())

/** PKCE (RFC 7636), random values and form bodies for native sign-in. */
internal object OAuthSupport {
    private val secureRandom = SecureRandom()

    fun randomBytes(size: Int): ByteArray = ByteArray(size).also(secureRandom::nextBytes)

    /** 32 random bytes as base64url: a 43-character verifier, state or nonce. */
    fun randomValue(randomBytes: (Int) -> ByteArray = ::randomBytes): String =
        base64Url(randomBytes(32))

    /** The S256 code challenge for [verifier]. */
    fun challenge(verifier: String): String =
        base64Url(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()))

    /** An `application/x-www-form-urlencoded` body. */
    fun formBody(fields: List<Pair<String, String>>): ByteArray =
        fields
            .joinToString("&") { (key, value) -> "${formEncode(key)}=${formEncode(value)}" }
            .toByteArray()

    private fun base64Url(bytes: ByteArray): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
}
