// Modified for Triune.
import Foundation

/// A server's `/.well-known/triune.json`, read before loading so the shell can adapt to it.
///
/// Only loopback development servers can use the baseline when discovery fails.
/// The companion version is independent of the manifest schema version.
struct ServerManifest: Equatable {
  struct Auth: Equatable {
    enum Mode: String {
      case oidc
      case accounts
      case header
      case custom
      /// The server's `"none"`; named apart from `Optional.none` so `auth?.mode` compares safely.
      case unauthenticated = "none"
    }

    let mode: Mode
    /// `__Host-ap_session` or `ap_session`; never the `__Host-` name for an http server.
    let sessionCookie: String?
    /// Redirect URIs the server accepts for native sign-in; empty when it names none.
    let nativeRedirectURIs: [String]
  }

  let manifestVersion: Double
  /// The `auth` block, or nil when absent or untrustworthy.
  let auth: Auth?
  private(set) var supportsMobileCompanion = false

  func allowsConnection(to server: URL, storeRelease: Bool) -> Bool {
    if storeRelease { return supportsMobileCompanion }
    // Local development fixtures can predate discovery. Never open an unidentified remote
    // site with a persistent WebKit store or offer sign-in based on a redirect alone.
    if self == .baseline { return server.host.map(ServerURL.isLoopback) == true }
    return manifestVersion >= 1 && manifestVersion.rounded() == manifestVersion && auth != nil
  }

  /// What a server without the manifest route implies.
  static let baseline = ServerManifest(manifestVersion: 0, auth: nil)

  static let path = "/.well-known/triune.json"
  static let fetchTimeout: TimeInterval = 5

  private static let sessionCookieNames: Set<String> = ["__Host-ap_session", "ap_session"]

  /// A cookie-less, cache-less session with a resource deadline per attempt.
  static let defaultSession: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieAcceptPolicy = .never
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = fetchTimeout
    configuration.timeoutIntervalForResource = fetchTimeout
    return URLSession(configuration: configuration)
  }()

  static func discoveryURL(for serverURL: URL) -> URL? {
    guard ServerURL.permitsTransport(serverURL), let origin = serverURL.triuneOrigin else {
      return nil
    }
    return URL(string: origin + path)
  }

  /// Reads the manifest at `serverURL`'s origin (its path is ignored), without following
  /// redirects. Propagate cancellation and exhausted timeouts when discovery is required.
  static func fetch(
    for serverURL: URL, session: URLSession = ServerManifest.defaultSession
  ) async throws -> ServerManifest {
    func load(_ request: URLRequest) async throws -> (Data, URLResponse) {
      try await session.data(for: request, delegate: ServerManifestRedirectBlocker())
    }
    #if DEBUG && targetEnvironment(simulator)
      if ServerURL.usesCompanionInterface(for: serverURL) {
        return try await fetchSnapshot(for: serverURL, load: load)
      }
    #endif
    return try await fetch(for: serverURL, load: load)
  }

  #if DEBUG && targetEnvironment(simulator)
    // A cold simulator can spend the resource deadline starting networking.
    // Give only the screenshot's anonymous discovery GET one more attempt.
    static func fetchSnapshot(
      for serverURL: URL, load: (URLRequest) async throws -> (Data, URLResponse)
    ) async throws -> ServerManifest {
      do {
        return try await fetch(for: serverURL, load: load)
      } catch let error as URLError where error.code == .timedOut {
        return try await fetch(for: serverURL, load: load)
      }
    }
  #endif

  static func fetch(
    for serverURL: URL, load: (URLRequest) async throws -> (Data, URLResponse)
  ) async throws -> ServerManifest {
    try Task.checkCancellation()
    guard let url = discoveryURL(for: serverURL) else { return baseline }
    var request = URLRequest(
      url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: fetchTimeout)
    request.httpShouldHandleCookies = false
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await load(request)
    } catch {
      try Task.checkCancellation()
      if (error as? URLError)?.code == .timedOut,
        !baseline.allowsConnection(
          to: serverURL, storeRelease: ServerURL.usesCompanionInterface(for: serverURL))
      {
        throw error
      }
      return baseline
    }
    try Task.checkCancellation()
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
      http.url == url, let contentType = http.value(forHTTPHeaderField: "Content-Type"),
      contentType.prefix(while: { $0 != ";" }).trimmingCharacters(in: .whitespaces)
        .lowercased() == "application/json"
    else { return baseline }
    return parse(data, serverURL: serverURL)
  }

  /// The manifest in a response body, or ``baseline`` when it is not one.
  static func parse(_ data: Data, serverURL: URL) -> ServerManifest {
    guard let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let version = number(body["manifest_version"])
    else { return baseline }
    var manifest = ServerManifest(
      manifestVersion: version, auth: auth(body["auth"], serverURL: serverURL))
    manifest.supportsMobileCompanion = manifest.validCompanion(
      body["mobile_companion"], serverURL: serverURL)
    return manifest
  }

  /// Match the workspace's parseCompanion before opening a page or starting native sign-in.
  private func validCompanion(_ raw: Any?, serverURL: URL) -> Bool {
    guard manifestVersion >= 1, manifestVersion.rounded() == manifestVersion,
      let profile = raw as? [String: Any], Self.number(profile["version"]) == 1,
      let name = profile["operator"] as? String, Self.disclosureName(name),
      let recipients = profile["recipients"] as? [String], (1...24).contains(recipients.count),
      recipients.allSatisfy(Self.disclosureName),
      let policy = profile["privacy_url"] as? String
    else { return false }

    if let demo = profile["demo"] {
      guard let flag = demo as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        return false
      }
      if flag.boolValue {
        #if DEBUG && targetEnvironment(simulator)
          return ServerURL.usesCompanionInterface(for: serverURL)
            && validDemoDisclosure(policy: policy, revision: profile["revision"])
        #else
          return false
        #endif
      }
    }

    guard Self.publicPrivacyURL(policy), auth?.mode == .accounts || nativeSignInCookieName != nil,
      let revision = profile["revision"] as? String
    else { return false }
    return revision.range(of: #"\A[a-f0-9]{64}\z"#, options: .regularExpression) != nil
  }

  #if DEBUG && targetEnvironment(simulator)
    func validDemoDisclosure(policy: String, revision: Any?) -> Bool {
      auth?.mode == .unauthenticated && revision == nil && policy == "/privacy/"
    }
  #endif

  private static func disclosureName(_ name: String) -> Bool {
    // JavaScript Array.from counts Unicode scalars, including individual combining marks.
    name.unicodeScalars.count <= 100
      && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && name.range(of: #"[\p{C}\p{Zl}\p{Zp}]"#, options: .regularExpression) == nil
  }

  private static func publicPrivacyURL(_ value: String) -> Bool {
    guard !value.contains("\\"), let url = URL(string: value),
      ServerURL.permitsTransport(url, storeRelease: true), url.query == nil, url.fragment == nil,
      var host = url.host(percentEncoded: true)?.lowercased()
    else { return false }
    if host.hasSuffix(".") { host.removeLast() }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    let excluded = ["local", "localhost", "internal", "lan", "home", "invalid", "test", "arpa"]
    guard labels.count > 1, let suffix = labels.last, !excluded.contains(String(suffix)),
      suffix.range(of: #"\A(?:[0-9]+|0x[0-9a-f]*)\z"#, options: .regularExpression) == nil
    else { return false }
    return labels.allSatisfy { label in
      (1...63).contains(label.utf8.count) && !label.hasPrefix("-") && !label.hasSuffix("-")
        && label.range(of: #"[^a-z0-9-]"#, options: .regularExpression) == nil
    }
  }

  /// Only known modes and the two real cookie names pass, and `__Host-` only for https.
  static func auth(_ raw: Any?, serverURL: URL) -> Auth? {
    guard let raw = raw as? [String: Any], let modeName = raw["mode"] as? String,
      let mode = Auth.Mode(rawValue: modeName)
    else { return nil }
    var sessionCookie = (raw["session_cookie"] as? String).flatMap {
      sessionCookieNames.contains($0) ? $0 : nil
    }
    if sessionCookie?.hasPrefix("__Host-") == true, serverURL.scheme?.lowercased() != "https" {
      sessionCookie = nil
    }
    let nativeRedirectURIs = (raw["native_redirect_uris"] as? [Any])?.compactMap { $0 as? String }
    return Auth(
      mode: mode, sessionCookie: sessionCookie, nativeRedirectURIs: nativeRedirectURIs ?? [])
  }

  /// A finite JSON number; JSON booleans also bridge to `NSNumber`, so they are excluded.
  private static func number(_ raw: Any?) -> Double? {
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
      return nil
    }
    let value = number.doubleValue
    return value.isFinite ? value : nil
  }
}

/// A redirect to a login page is not a manifest, so the 3xx itself is the final response.
private final class ServerManifestRedirectBlocker: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
