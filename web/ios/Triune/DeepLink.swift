// Modified for Triune.
import Foundation

/// A conversation link identifies a server by host and optional port.
/// Only Debug infers HTTP for loopback. A known server supplies its saved mount.
/// Other apps may register the same custom scheme, so links must contain no secrets.
struct DeepLink: Equatable {
  /// The inferred http(s) origin with NO trailing slash, e.g. `"http://localhost:8000"`
  /// or `"https://server.example.test"`. Built manually (not via
  /// `URL.triuneOrigin`, which returns nil for IPv6 hosts) so IPv6 loopback
  /// links still produce a valid `http://[::1]:<port>` origin.
  let origin: String

  /// The basename-less SPA conversation path, e.g. `"/c/conv_abc"`. Foundation
  /// strips a trailing slash from `URL.path`, so this is always `/c/<id>` with
  /// no trailing slash — the shape the SPA's react-router matches.
  let path: String

  /// Characters/sequences that must NEVER appear in a conversation id segment
  /// — because they smuggle URL structure past the intended "/c/<id> only"
  /// shape, enable path traversal, or signal a malformed percent-escape. This
  /// is a DENYLIST, not a grammar: it deliberately does NOT assume any specific
  /// id format (the server's ids are bare 32-hex uuids today, but the SPA's own
  /// `/c/:id` route accepts any non-slash segment, and a future id scheme —
  /// ULID, nanoid, base64 — must not be silently rejected by this parser). The
  /// SPA stays the authority on what a valid id IS; this parser only stops a
  /// malformed link from reaching it with smuggled structure.
  ///
  /// `URL.path` is percent-DECODED, so an encoded separator reappears here as a
  /// literal and is caught: `%3F`→`?`, `%23`→`#`, `%2F`→`/`, `%2E`→`.`,
  /// `%00`/`%0A`/`%7F`→control chars. A malformed escape (`%zz`) leaves a stray
  /// `%` literal, also caught.
  private static let blockedIdCharacters: Set<Character> = [
    "?",  // smuggles a query string
    "#",  // smuggles a fragment
    "/",  // nested path / encoded path separator
    "\\",  // browser path separator
    ".",  // "."/".." path traversal; not in any current id format
    "%",  // stray percent from a malformed escape or residual encoding
  ]

  /// True iff `id` contains no character that smuggles URL structure or
  /// enables traversal. See `blockedIdCharacters` for why this is a denylist
  /// (not a format assumption) and `parse` for the smuggling rationale.
  private static func isValidConversationId(_ id: Substring) -> Bool {
    // Control characters (U+0000–U+001F, U+007F DEL) — never in an id; an
    // encoded one (e.g. `%00`, `%0A`) decodes into a literal here.
    for scalar in id.unicodeScalars {
      let v = scalar.value
      if v <= 0x1F || v == 0x7F { return false }
    }
    return !id.contains { blockedIdCharacters.contains($0) }
  }

  /// Parse a `triune://` URL. Returns nil for anything that isn't a valid
  /// `triune://<host>/c/<id>` link (wrong scheme, no host, non-`/c/` path,
  /// empty/nested id, an id that isn't a real conversation id, or unparseable
  /// input) — an unrecognized deep link must never crash or mis-navigate.
  static func parse(
    _ raw: URL, allowsInsecureHTTP: Bool = !ServerURL.storeRelease
  ) -> DeepLink? {
    guard raw.scheme?.lowercased() == "triune", raw.query == nil, raw.fragment == nil else {
      return nil
    }
    guard let host = raw.host?.lowercased(), !host.isEmpty, raw.user == nil, raw.password == nil,
      raw.port.map({ (1...65535).contains($0) }) ?? true
    else {
      return nil
    }

    // v1 accepts only `/c/<id>`. CRUCIALLY, `URL.path` returns the
    // PERCENT-DECODED path, so a link like `triune://host/c/id%3Fview=terminal`
    // exposes `?` as a LITERAL character in `path` (and `%23` → `#`,
    // `%2F` → `/`, `%2E` → `.`, `%00`/`%0A`/`%7F` → control chars). The old
    // check rejected only a literal `/`, so an encoded `?` or `#` rode inside
    // the id and then acted as a real query/fragment separator once the
    // rebuilt `/c/<id>` was forwarded to the SPA — smuggling an attacker-chosen
    // query/fragment past the intended "/c/<id> only" shape.
    //
    // The fix is a DENYLIST (see `blockedIdCharacters`), not a grammar: it
    // rejects characters that smuggle structure (`?`, `#`), enable traversal
    // (`.`, `..`), or signal a malformed escape (`%`) — plus any control char
    // — so an encoded separator that `URL.path` decoded into one of those is
    // dropped. It deliberately does NOT assume the id's exact format (the
    // server emits 32-hex uuids today, but the SPA's `/c/:id` route accepts any
    // non-slash segment, and a future id scheme must not be silently rejected);
    // the SPA's own router stays the authority on what a valid id IS. This
    // parser only stops a malformed link from reaching it with smuggled
    // structure.
    let path = raw.path
    guard path.hasPrefix("/c/") else { return nil }
    var id = path.dropFirst(3)
    if id.hasSuffix("/") { id = id.dropLast() }
    guard !id.isEmpty, !id.contains("/") else { return nil }
    guard isValidConversationId(id) else { return nil }

    let scheme = allowsInsecureHTTP && ServerURL.isLoopback(host) ? "http" : "https"
    guard let origin = makeOrigin(scheme: scheme, host: host, port: raw.port) else { return nil }
    return DeepLink(origin: origin, path: "/c/\(id)")
  }

  /// Build an origin string `scheme://host[:port]` with NO trailing slash,
  /// bracketing IPv6 hosts (whose `URL.host` comes back without brackets).
  private static func makeOrigin(scheme: String, host: String, port: Int?) -> String? {
    let hostPart = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    if let port, port != (scheme == "https" ? 443 : 80) {
      return URL(string: "\(scheme)://\(hostPart):\(port)")?.absoluteString
        .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }
    return URL(string: "\(scheme)://\(hostPart)")?.absoluteString
      .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  }
}
