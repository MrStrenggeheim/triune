// Modified for Triune.
import Foundation

enum ServerURLError: LocalizedError, Equatable {
  case empty
  case invalid
  case unsupportedServer
  case unsupportedScheme(String)
  case insecureHTTPNotAllowed

  var errorDescription: String? {
    switch self {
    case .empty:
      "Server URL is empty."
    case .invalid:
      "Enter a valid server address without credentials, a query or a fragment."
    case .unsupportedServer:
      "Triune could not confirm mobile companion support. Check the address or ask your administrator to enable version 1."
    case .unsupportedScheme(let scheme):
      "Unsupported scheme '\(scheme)'. Use https."
    case .insecureHTTPNotAllowed:
      "iOS release builds require https:// server URLs."
    }
  }
}

enum ServerURL {
  #if DEBUG
    static let storeRelease = false
  #else
    static let storeRelease = true
  #endif

  /// Only the simulator snapshot may exercise the store interface over local Debug transport.
  static func usesCompanionInterface(for url: URL) -> Bool {
    #if DEBUG && targetEnvironment(simulator)
      let process = ProcessInfo.processInfo
      guard process.arguments.contains("-FASTLANE_SNAPSHOT"),
        let port = url.port, port != 6767,
        url.absoluteString == "http://127.0.0.1:\(port)",
        process.environment["TRIUNE_SCREENSHOT_APP_URL"] == url.absoluteString
      else { return false }
      return true
    #else
      return storeRelease
    #endif
  }

  static func connectionURL(
    _ raw: String, storeRelease: Bool = ServerURL.storeRelease
  ) throws -> URL {
    let url = try normalize(raw, allowsInsecureHTTP: !storeRelease)
    let authentication = ServerAuthentication(host: url.host)
    // The store build requires the self-hosted manifest flow for every connection.
    if storeRelease && authentication != .oidc { throw ServerURLError.unsupportedServer }
    if authentication == .databricksWorkspace {
      _ = try DatabricksWebContext.resolve(url)
    }
    // WKSecurityOrigin omits the default port when checking native bridge messages.
    if url.port == (url.scheme?.lowercased() == "https" ? 443 : 80) {
      var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
      components?.port = nil
      guard let normalized = components?.url else { throw ServerURLError.invalid }
      return normalized
    }
    return url
  }

  static func permitsTransport(_ url: URL, storeRelease: Bool = ServerURL.storeRelease) -> Bool {
    guard let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
      url.port.map({ (1...65535).contains($0) }) ?? true,
      let scheme = url.scheme?.lowercased()
    else { return false }
    return scheme == "https" || (!storeRelease && scheme == "http")
  }

  static func normalize(_ raw: String, allowsInsecureHTTP: Bool) throws -> URL {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { throw ServerURLError.empty }

    let withScheme: String
    if trimmed.contains("://") {
      withScheme = trimmed
    } else {
      withScheme =
        "\(defaultScheme(for: trimmed, allowsInsecureHTTP: allowsInsecureHTTP))://\(trimmed)"
    }

    guard let url = URL(string: withScheme, encodingInvalidCharacters: false),
      let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty,
      url.user == nil, url.password == nil, url.fragment == nil,
      url.port.map({ (1...65535).contains($0) }) ?? true
    else {
      throw ServerURLError.invalid
    }
    guard scheme == "http" || scheme == "https" else {
      throw ServerURLError.unsupportedScheme(scheme)
    }
    if scheme == "http" && !allowsInsecureHTTP {
      throw ServerURLError.insecureHTTPNotAllowed
    }
    guard hasSafePath(url) else { throw ServerURLError.invalid }
    if url.query != nil {
      // Only a workspace selector is part of a server address. Never save tokens or tickets.
      guard ServerAuthentication(host: host) == .databricksWorkspace,
        let query = url.query, query.hasPrefix("o="), query.count > 2,
        query.dropFirst(2).utf8.allSatisfy({ (48...57).contains($0) })
      else { throw ServerURLError.invalid }
    }
    return url
  }

  /// A store page must stay on the admitted origin and under the selected mount.
  static func permitsStorePage(_ page: URL, under server: URL) -> Bool {
    guard permitsTransport(page, storeRelease: true), hasSafePath(page),
      let origin = server.triuneOrigin, page.triuneOrigin == origin
    else { return false }
    let mount = OidcWebSession.mountPath(of: server)
    let path = page.path(percentEncoded: true)
    return mount.isEmpty || path == mount || path.hasPrefix(mount + "/")
  }

  /// Keep path boundaries stable across URLSession, WebKit and the reverse proxy.
  private static func hasSafePath(_ url: URL) -> Bool {
    let path = url.path(percentEncoded: true)
    return path.split(separator: "/").allSatisfy { segment in
      guard let decoded = String(segment).removingPercentEncoding else { return false }
      return decoded != "." && decoded != ".." && !decoded.contains("/")
        && !decoded.contains("\\") && !decoded.contains("%")
        && decoded.rangeOfCharacter(from: .controlCharacters) == nil
    }
  }

  /// Loopback hosts where plain http is the norm (a local dev server). Mirrors the
  /// desktop's `LOCAL_HOSTS` in `web/electron/src/url.js`.
  private static let localHosts: Set<String> = ["localhost", "127.0.0.1", "[::1]", "::1"]

  static func isLoopback(_ host: String) -> Bool {
    localHosts.contains(host.lowercased())
  }

  /// The scheme a schemeless input defaults to: http for a loopback host, https for
  /// everything else.
  ///
  /// A remote host defaults to https even when `allowsInsecureHTTP` is set — that
  /// flag exists so a debug build can reach a local dev server over http, not to
  /// silently downgrade a pasted remote host. Pinning `http://` for a server that
  /// redirects to https breaks every pinned-origin check in the web view (bridge
  /// trust, the workspace-chrome overlay, load-success recording), because the
  /// pinned and live origins then differ by scheme.
  private static func defaultScheme(for trimmed: String, allowsInsecureHTTP: Bool) -> String {
    guard allowsInsecureHTTP else { return "https" }
    let host = URL(string: "https://\(trimmed)")?.host?.lowercased() ?? ""
    return isLoopback(host) ? "http" : "https"
  }
}
