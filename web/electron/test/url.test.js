// Modified for Triune.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  defaultSchemeFor,
  normalizeUrl,
  normalizeRecentServers,
  serverDisplayLabel,
  isPlainHttpRemote,
  fetchServerManifest,
  PRE_MANIFEST_BASELINE,
  MAX_SERVER_NAME_LENGTH,
  parseManifestAuth,
  sanitizeServerName,
} = require("../src/url");

describe("defaultSchemeFor", () => {
  it("defaults remote hosts to https", () => {
    assert.equal(defaultSchemeFor("team.example/triune"), "https");
    assert.equal(defaultSchemeFor("example.com"), "https");
  });

  it("defaults loopback hosts to http", () => {
    assert.equal(defaultSchemeFor("localhost:6767"), "http");
    assert.equal(defaultSchemeFor("127.0.0.1:6767"), "http");
    assert.equal(defaultSchemeFor("[::1]:6767"), "http");
  });

  it("defaults unparseable input to https", () => {
    assert.equal(defaultSchemeFor("exa mple"), "https");
  });
});

describe("normalizeUrl", () => {
  it("keeps the complete mount when supplying a scheme", () => {
    assert.equal(normalizeUrl("team.example/triune"), "https://team.example/triune");
    assert.equal(normalizeUrl("localhost:6767/apps/team/"), "http://localhost:6767/apps/team/");
    assert.equal(normalizeUrl("https://team.example/my%20app"), "https://team.example/my%20app");
  });

  it("defaults a bare remote host to https", () => {
    assert.equal(normalizeUrl("team.example"), "https://team.example/");
  });

  it("defaults loopback hosts to http", () => {
    assert.equal(normalizeUrl("localhost:6767"), "http://localhost:6767/");
    assert.equal(normalizeUrl("127.0.0.1:6767"), "http://127.0.0.1:6767/");
    assert.equal(normalizeUrl("[::1]:6767"), "http://[::1]:6767/");
  });

  it("preserves an explicit scheme (even http to a remote host)", () => {
    assert.equal(normalizeUrl("http://localhost:6767"), "http://localhost:6767/");
    assert.equal(normalizeUrl("https://example.com"), "https://example.com/");
    assert.equal(normalizeUrl("http://example.com"), "http://example.com/");
  });

  it("refuses credentials, URL state, app routes and ambiguous mounts", () => {
    assert.throws(() => normalizeUrl("https://user:pass@host.example"), /credentials/);
    for (const suffix of [
      "?o=123",
      "?token=hidden",
      "#hidden",
      "?",
      "#",
      "/../admin",
      "/%2e%2e/x",
      "/c/chat",
      "/%63/chat",
      "/c/chat/m/1",
      "/auth/login",
      "/login",
      "/settings/profile",
      "/bad%2fpath",
      "/bad%5cpath",
      "/x//y",
      "/bad%252fpath",
      "/x\\y",
      "/%00",
      "/%",
    ])
      assert.throws(() => normalizeUrl("https://team.example/apps" + suffix));
    for (const invalid of [
      "//host/path",
      "https:///host",
      "http://host:0",
      "http://@host",
      "http://127.1",
      "http://0177.0.0.1",
    ]) {
      assert.throws(() => normalizeUrl(invalid));
    }
  });

  it("rejects empty input", () => {
    assert.throws(() => normalizeUrl(""), /server URL is empty/);
    assert.throws(() => normalizeUrl("   "), /server URL is empty/);
  });

  it("rejects a non-http(s) scheme", () => {
    assert.throws(() => normalizeUrl("ftp://example.com"), /unsupported scheme/);
  });

  it("does not expose raw parser input in the error or its cause", () => {
    assert.throws(
      () => normalizeUrl("http://["),
      (error) => {
        assert.match(error.message, /invalid URL/);
        assert.equal(error.cause, undefined);
        return true;
      },
    );
  });
});

describe("normalizeRecentServers", () => {
  it("keeps distinct mounts and drops unsupported routes", () => {
    assert.deepEqual(
      normalizeRecentServers([
        "https://team.example/app",
        "https://team.example/app",
        "https://team.example/app2",
        "http://team.example/",
        "https://team.example/c/123?ignored=yes",
        "http://localhost:6767/conversation/123",
        "not a URL",
        null,
      ]),
      ["https://team.example/app", "https://team.example/app2", "http://team.example/"],
    );
  });

  it("returns an empty list for a malformed setting", () => {
    assert.deepEqual(normalizeRecentServers("https://example.com"), []);
  });
});

describe("serverDisplayLabel", () => {
  it("shows the host, port and mount without exposing invalid targets", () => {
    assert.equal(serverDisplayLabel("https://team.example:444/app"), "team.example:444/app");
    assert.equal(serverDisplayLabel("https://team.example:444/app?private=1"), "Invalid server");
  });

  it("does not display malformed input", () => {
    assert.equal(serverDisplayLabel("not a URL"), "Invalid server");
  });
});

describe("isPlainHttpRemote", () => {
  it("does not warn for a bare remote host (now https)", () => {
    assert.equal(isPlainHttpRemote("team.example"), false);
    assert.equal(isPlainHttpRemote("team.example/triune"), false);
  });

  it("warns for an explicit http:// to a remote host", () => {
    assert.equal(isPlainHttpRemote("http://example.com"), true);
    assert.equal(isPlainHttpRemote("http://example.com/apps/team"), true);
    assert.equal(isPlainHttpRemote("http://localhost:6767/apps/team"), false);
  });

  it("does not warn for loopback hosts", () => {
    assert.equal(isPlainHttpRemote("localhost:6767"), false);
    assert.equal(isPlainHttpRemote("http://localhost:6767"), false);
    assert.equal(isPlainHttpRemote("http://127.0.0.1:6767"), false);
  });

  it("does not warn for https or empty/invalid input", () => {
    assert.equal(isPlainHttpRemote("https://team.example"), false);
    assert.equal(isPlainHttpRemote(""), false);
    assert.equal(isPlainHttpRemote("ht tp://nope"), false);
  });
});

/**
 * Run `fn` with `globalThis.fetch` swapped for `stub` and `AbortSignal.timeout`
 * neutralized (no real timer), restoring both afterward.
 */
async function withFetch(stub, fn) {
  const realFetch = globalThis.fetch;
  const realTimeout = AbortSignal.timeout;
  globalThis.fetch = stub;
  AbortSignal.timeout = () => new AbortController().signal;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
    AbortSignal.timeout = realTimeout;
  }
}

/** A JSON Response stand-in for the manifest fetch. */
function fakeJsonResponse(body, { ok = true, contentType = "application/json" } = {}) {
  return {
    ok,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
    json: async () => {
      if (typeof body === "string") throw new SyntaxError("Unexpected token");
      return body;
    },
  };
}

describe("fetchServerManifest", () => {
  it("reads a well-formed manifest", async () => {
    await withFetch(
      async (url) => {
        assert.equal(url, "http://localhost:6767/.well-known/triune.json");
        return fakeJsonResponse({
          manifest_version: 1,
          server_version: "0.6.0",
          min_desktop_version: null,
          ui: { server_picker: "sidebar" },
        });
      },
      async () => {
        const m = await fetchServerManifest("http://localhost:6767/");
        assert.equal(m.manifestVersion, 1);
        assert.equal(m.serverVersion, "0.6.0");
        assert.equal(m.minDesktopVersion, null);
        assert.equal(m.ui.server_picker, "sidebar");
      },
    );
  });

  it("treats a 404 as the pre-manifest baseline, not an error", async () => {
    // Every server older than the manifest route 404s here. This is THE
    // backwards-compat path: a new shell against an old server must connect
    // normally, so the absence resolves to a usable manifest.
    await withFetch(
      async () => fakeJsonResponse({}, { ok: false }),
      async () => {
        const m = await fetchServerManifest("http://localhost:6767/");
        assert.deepEqual(m, PRE_MANIFEST_BASELINE);
        // Fails a `>= 1` gate without the caller testing for null.
        assert.ok(!(m.manifestVersion >= 1));
      },
    );
  });

  it("ignores an HTML body from an SPA catch-all", async () => {
    // An older server without `.well-known` on its API allowlist serves
    // index.html with 200 for unknown paths. Parsing that as a manifest would
    // be worse than having none, so the content type is checked.
    await withFetch(
      async () => fakeJsonResponse("<!doctype html>", { contentType: "text/html; charset=utf-8" }),
      async () => {
        assert.deepEqual(
          await fetchServerManifest("http://localhost:6767/"),
          PRE_MANIFEST_BASELINE,
        );
      },
    );
  });

  it("falls back when the server is unreachable", async () => {
    await withFetch(
      async () => {
        throw new Error("ECONNREFUSED");
      },
      async () => {
        assert.deepEqual(
          await fetchServerManifest("http://localhost:6767/"),
          PRE_MANIFEST_BASELINE,
        );
      },
    );
  });

  it("falls back on malformed JSON", async () => {
    await withFetch(
      async () => fakeJsonResponse("{ not json"),
      async () => {
        assert.deepEqual(
          await fetchServerManifest("http://localhost:6767/"),
          PRE_MANIFEST_BASELINE,
        );
      },
    );
  });

  it("falls back when manifest_version is missing or not a number", async () => {
    // Each body swaps the process-global fetch, so the cases must run serially.
    /* oxlint-disable no-await-in-loop */
    for (const body of [{}, { manifest_version: "1" }, { manifest_version: NaN }, null, 42]) {
      await withFetch(
        async () => fakeJsonResponse(body),
        async () => {
          assert.deepEqual(
            await fetchServerManifest("http://localhost:6767/"),
            PRE_MANIFEST_BASELINE,
            `expected baseline for body ${JSON.stringify(body)}`,
          );
        },
      );
    }
    /* oxlint-enable no-await-in-loop */
  });

  it("keeps a NEWER envelope usable and preserves unknown fields", async () => {
    // The other direction: an OLD shell against a NEWER server. A bumped
    // envelope and unfamiliar ui shapes must not be rejected — the shell reads
    // what it knows and passes the rest through, which is what lets the server
    // add capabilities without waiting for shells to update.
    await withFetch(
      async () =>
        fakeJsonResponse({
          manifest_version: 99,
          server_version: "9.9.9",
          min_desktop_version: null,
          ui: { server_picker: "some-future-shape", future_thing: { nested: true } },
          brand_new_top_level_key: "ignored but harmless",
        }),
      async () => {
        const m = await fetchServerManifest("http://localhost:6767/");
        assert.equal(m.manifestVersion, 99);
        assert.ok(m.manifestVersion >= 1, "a newer envelope still passes a >=1 gate");
        assert.equal(m.ui.server_picker, "some-future-shape");
        assert.deepEqual(m.ui.future_thing, { nested: true });
      },
    );
  });

  it("coerces wrong-typed optional fields instead of failing", async () => {
    await withFetch(
      async () =>
        fakeJsonResponse({
          manifest_version: 1,
          server_version: 42,
          min_desktop_version: [],
          ui: "not-an-object",
        }),
      async () => {
        const m = await fetchServerManifest("http://localhost:6767/");
        // The envelope is valid, so the manifest is used — but each unusable
        // field degrades on its own rather than discarding the whole document.
        assert.equal(m.manifestVersion, 1);
        assert.equal(m.serverVersion, null);
        assert.equal(m.minDesktopVersion, null);
        assert.deepEqual(m.ui, {});
      },
    );
  });

  it("reads the auth block and server name", async () => {
    await withFetch(
      async () =>
        fakeJsonResponse({
          manifest_version: 1,
          auth: { mode: "oidc", session_cookie: "__Host-ap_session" },
          server_name: "Acme Engineering",
        }),
      async () => {
        const m = await fetchServerManifest("https://triune.example/");
        assert.deepEqual(m.auth, { mode: "oidc", sessionCookie: "__Host-ap_session" });
        assert.equal(m.serverName, "Acme Engineering");
      },
    );
  });

  it("leaves auth and server name null on an older server", async () => {
    await withFetch(
      async () => fakeJsonResponse({ manifest_version: 1 }),
      async () => {
        const m = await fetchServerManifest("https://triune.example/");
        assert.equal(m.auth, null);
        assert.equal(m.serverName, null);
      },
    );
  });

  it("returns the baseline for an unparseable server URL", async () => {
    assert.deepEqual(await fetchServerManifest("not a url"), PRE_MANIFEST_BASELINE);
  });

  it("requests only the selected deployment's manifest", async () => {
    await withFetch(
      async (url) => {
        assert.equal(url, "https://ws.example.com/triune/.well-known/triune.json");
        return fakeJsonResponse({ manifest_version: 1 });
      },
      async () => {
        const m = await fetchServerManifest("https://ws.example.com/triune");
        assert.equal(m.manifestVersion, 1);
      },
    );
  });
});

describe("parseManifestAuth", () => {
  it("accepts each known mode", () => {
    for (const mode of ["oidc", "accounts", "header", "custom", "none"]) {
      assert.equal(parseManifestAuth({ mode, session_cookie: null }, "https://a.test")?.mode, mode);
    }
  });

  it("rejects unknown modes and non-objects", () => {
    assert.equal(parseManifestAuth({ mode: "saml" }, "https://a.test"), null);
    assert.equal(parseManifestAuth("oidc", "https://a.test"), null);
    assert.equal(parseManifestAuth(null, "https://a.test"), null);
  });

  it("keeps only the real session cookie names", () => {
    const auth = (cookie, url = "https://a.test") =>
      parseManifestAuth({ mode: "oidc", session_cookie: cookie }, url).sessionCookie;
    assert.equal(auth("__Host-ap_session"), "__Host-ap_session");
    assert.equal(auth("ap_session", "http://localhost:8000"), "ap_session");
    assert.equal(auth("session_id"), null);
    assert.equal(auth(7), null);
    // Chromium refuses a __Host- cookie on plain http.
    assert.equal(auth("__Host-ap_session", "http://localhost:8000"), null);
    assert.equal(auth("__Host-ap_session", "HTTPS://A.TEST"), "__Host-ap_session");
    assert.equal(auth("__Host-ap_session", "not a url"), null);
  });
});

describe("sanitizeServerName", () => {
  it("trims and collapses whitespace", () => {
    assert.equal(sanitizeServerName("  Acme \n  Engineering\t"), "Acme Engineering");
  });

  it("strips control, bidi, and zero-width characters", () => {
    assert.equal(sanitizeServerName("Acme\u0000\u202eevil\u2066"), "Acmeevil");
    assert.equal(sanitizeServerName("\u200fAc\u200bme\u061c\ufeff"), "Acme");
  });

  it("never cuts a character in half when capping", () => {
    const flag = "\u{1F3F3}\u{FE0F}";
    const name = sanitizeServerName("a".repeat(MAX_SERVER_NAME_LENGTH - 1) + flag + "tail");
    assert.ok(name.endsWith(flag), JSON.stringify(name));
  });

  it("caps the length by characters", () => {
    const name = sanitizeServerName("😀".repeat(MAX_SERVER_NAME_LENGTH + 10));
    assert.equal(Array.from(name).length, MAX_SERVER_NAME_LENGTH);
  });

  it("returns null for blanks and non-strings", () => {
    assert.equal(sanitizeServerName("   "), null);
    assert.equal(sanitizeServerName("\u202e"), null);
    assert.equal(sanitizeServerName(42), null);
    assert.equal(sanitizeServerName(undefined), null);
  });
});
