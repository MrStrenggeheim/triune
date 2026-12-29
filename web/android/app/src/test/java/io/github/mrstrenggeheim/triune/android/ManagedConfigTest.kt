// Modified for Triune.
package io.github.mrstrenggeheim.triune.android

import android.os.Bundle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Parsing of the `serverUrls` managed-configuration value. Robolectric supplies
 * the real [Bundle] and `Uri` parsing that [ManagedConfig] delegates to.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ManagedConfigTest {
    private fun configOf(value: String?): ManagedConfig =
        ManagedConfig.from(
            Bundle().apply { value?.let { putString(ManagedConfig.KEY_SERVER_URLS, it) } },
        )

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-90a5e00271ee9e")
    fun `no restrictions bundle means unmanaged`() {
        assertEquals(emptyList<String>(), ManagedConfig.from(null as Bundle?).serverUrls)
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-6cf19423bf8d83")
    fun `missing key means unmanaged`() {
        assertEquals(emptyList<String>(), configOf(null).serverUrls)
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-1fca76b04fd13f")
    fun `blank value yields no presets`() {
        assertEquals(emptyList<String>(), configOf("   \n  ").serverUrls)
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-875e8154a6fe2f")
    fun `single url is the only preset`() {
        assertEquals(
            listOf("https://triune.example.com"),
            configOf("https://triune.example.com").serverUrls,
        )
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-18526c5a8b799f")
    fun `newlines commas and surrounding space all delimit, order preserved`() {
        assertEquals(
            listOf("https://a.example.com", "https://b.example.com", "https://c.example.com"),
            configOf("https://a.example.com,\n https://b.example.com\r\nhttps://c.example.com")
                .serverUrls,
        )
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-ef6c26fad24b65")
    fun `scheme is defaulted and trailing slash trimmed`() {
        assertEquals(
            listOf("https://triune.example.com"),
            configOf("triune.example.com/").serverUrls,
        )
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-be5401f1b378bb")
    fun `unparseable entries are dropped without losing the rest`() {
        assertEquals(
            listOf("https://good.example.com"),
            configOf("ftp://nope.example.com,https://good.example.com,https://").serverUrls,
        )
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-20c7e34795ac5f")
    fun `same-origin entries collapse to one preset`() {
        assertEquals(
            listOf("https://triune.example.com"),
            configOf("https://triune.example.com,https://triune.example.com:443").serverUrls,
        )
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-5eae466828cb79")
    fun `preset count is capped`() {
        val many = (1..20).joinToString(",") { "https://host$it.example.com" }

        assertEquals(8, configOf(many).serverUrls.size)
    }

    @Test
    @org.junit.Ignore("TRIUNE-FULL-AUDIT-133e3163fd8d1b")
    fun `includes matches on origin, not on the literal string`() {
        val config = configOf("https://triune.example.com")

        assertTrue(config.includes("https://triune.example.com:443"))
        assertTrue(config.includes("https://TRIUNE.example.com"))
        assertFalse(config.includes("https://other.example.com"))
        assertFalse(config.includes("not a url"))
    }
}
