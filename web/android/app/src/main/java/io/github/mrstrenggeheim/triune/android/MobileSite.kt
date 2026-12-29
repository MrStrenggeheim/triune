// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
package io.github.mrstrenggeheim.triune.android

import android.util.JsonReader
import android.util.JsonToken
import java.io.InputStream

private const val LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
private val site = Regex("""https://((?:$LABEL\.)+[A-Za-z]{2,63})/triune""")
private val reserved =
    setOf(
        "alt",
        "arpa",
        "example",
        "home",
        "internal",
        "invalid",
        "lan",
        "local",
        "localhost",
        "onion",
        "test",
    )

/** Only the bundled publisher setting can supply About links, independently of any server. */
internal fun mobileSiteBase(openSite: () -> InputStream): String? =
    try {
        JsonReader(openSite().reader()).use {
            it.beginObject()
            if (it.nextName() != "baseURL" || it.peek() != JsonToken.STRING) return null
            val base = it.nextString()
            it.endObject()
            if (it.peek() != JsonToken.END_DOCUMENT) return null
            if (base.length > "https://".length + 253 + "/triune".length) return null
            val host = site.matchEntire(base)?.groupValues?.get(1) ?: return null
            base.takeUnless { host.substringAfterLast('.').lowercase() in reserved }
        }
    } catch (_: Exception) {
        null
    }
