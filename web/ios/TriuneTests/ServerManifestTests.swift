// Modified for Triune.
import XCTest

@testable import Triune

final class ServerManifestTests: XCTestCase {
  private static let json = ["content-type": "application/json"]

  func testReadsOidcManifestAtTheOriginWithCookieAndNativeRedirects() async throws {
    let server = try MockHTTPServer { method, path in
      XCTAssertEqual(method, "GET")
      XCTAssertEqual(path, "/.well-known/triune.json")
      return (
        200, ["content-type": "application/json; charset=utf-8"],
        Data(
          #"""
          {"manifest_version": 1, "server_version": "0.18.0", "auth": {"mode": "oidc",
           "session_cookie": "ap_session",
           "native_redirect_uris": ["io.github.mrstrenggeheim.triune.ios:/oauth/callback", 7, null]}}
          """#.utf8)
      )
    }

    let manifest = try await ServerManifest.fetch(
      for: URL(string: "http://localhost:\(server.port)/triune/?view=chat#post")!)

    XCTAssertEqual(
      manifest,
      ServerManifest(
        manifestVersion: 1,
        auth: .init(
          mode: .oidc, sessionCookie: "ap_session",
          nativeRedirectURIs: ["io.github.mrstrenggeheim.triune.ios:/oauth/callback"])))
  }

  private static let liveProfile: [String: Any] = [
    "version": 1, "operator": "Example Studio", "recipients": ["Example AI"],
    "privacy_url": "https://studio.example/privacy", "revision": String(repeating: "a0", count: 32),
  ]

  private static func storeBody(
    version: Any = 1, auth: Any = ["mode": "accounts"],
    profile: Any = ServerManifestTests.liveProfile
  ) throws -> Data {
    try JSONSerialization.data(withJSONObject: [
      "manifest_version": version, "auth": auth, "mobile_companion": profile,
    ])
  }

  private func checkStore(
    _ expected: Bool, version: Any = 1, auth: Any = ["mode": "accounts"],
    profile: Any = ServerManifestTests.liveProfile, file: StaticString = #filePath,
    line: UInt = #line
  ) throws {
    let data = try Self.storeBody(version: version, auth: auth, profile: profile)
    let server = URL(string: "https://server.example")!
    let manifest = ServerManifest.parse(data, serverURL: server)
    XCTAssertEqual(
      manifest.allowsConnection(to: server, storeRelease: true), expected,
      String(decoding: data, as: UTF8.self),
      file: file, line: line)
    if expected {
      XCTAssertTrue(
        manifest.allowsConnection(to: server, storeRelease: false), file: file, line: line)
    }
  }

  func testStoreRequiresPositiveIntegerEnvelopeAndNumericProfileVersionOne() throws {
    try checkStore(true)
    try checkStore(true, version: 2)
    let invalid: [Any] = [true, false, "1", 0, -1, 1.5, NSNull(), [1]]
    for version in invalid {
      try checkStore(false, version: version)
    }
    var supported = Self.liveProfile
    supported["version"] = 1.0
    try checkStore(true, profile: supported)
    for version in invalid + [2] {
      var profile = Self.liveProfile
      profile["version"] = version
      try checkStore(false, profile: profile)
    }
    for body in [
      "not JSON", #"{"manifest_version":1}"#, #"{"mobile_companion":{"version":1}}"#,
      #"{"manifest_version":1,"mobile_companion":true}"#,
      #"{"manifest_version":1,"mobile_companion":{}}"#,
    ] {
      let server = URL(string: "https://server.example")!
      let manifest = ServerManifest.parse(Data(body.utf8), serverURL: server)
      XCTAssertFalse(manifest.allowsConnection(to: server, storeRelease: true))
      XCTAssertFalse(manifest.allowsConnection(to: server, storeRelease: false))
    }
  }

  func testDevelopmentRequiresRecognizedRemoteAuthenticationBeforeLoading() throws {
    let remote = URL(string: "https://server.example.test/team")!
    let local = URL(string: "http://127.0.0.1:8000")!
    XCTAssertTrue(ServerManifest.baseline.allowsConnection(to: local, storeRelease: false))
    XCTAssertFalse(ServerManifest.baseline.allowsConnection(to: local, storeRelease: true))
    XCTAssertFalse(ServerManifest.baseline.allowsConnection(to: remote, storeRelease: false))
    for mode in ["accounts", "oidc", "none", "header", "custom", "unrecognized"] {
      let body = try Self.storeBody(auth: ["mode": mode])
      let manifest = ServerManifest.parse(body, serverURL: remote)
      XCTAssertEqual(
        manifest.allowsConnection(to: remote, storeRelease: false), mode != "unrecognized", mode)
    }
  }

  func testStoreRequiresAccountsOrUsableNativeOidc() throws {
    let android = "io.github.mrstrenggeheim.triune.android:/oauth/callback"
    let redirects = [android, OidcCredentials.redirectURI]
    for cookie in ["__Host-ap_session", "ap_session"] {
      let auth: [String: Any] = [
        "mode": "oidc", "session_cookie": cookie, "native_redirect_uris": redirects,
      ]
      try checkStore(true, auth: auth)
    }
    try checkStore(false, auth: NSNull())
    let invalid: [[String: Any]] = [
      [:], ["mode": "none"], ["mode": "custom"], ["mode": "header"],
      ["mode": "oidc", "native_redirect_uris": redirects],
      ["mode": "oidc", "session_cookie": "unknown", "native_redirect_uris": redirects],
      ["mode": "oidc", "session_cookie": "ap_session"],
      ["mode": "oidc", "session_cookie": "ap_session", "native_redirect_uris": [android]],
    ]
    for auth in invalid {
      try checkStore(false, auth: auth)
    }
  }

  func testStoreRequiresEveryDisclosureFieldAndRecipient() throws {
    for key in Self.liveProfile.keys {
      var profile = Self.liveProfile
      profile.removeValue(forKey: key)
      try checkStore(false, profile: profile)
    }
    let limit = String(repeating: "😀", count: 100)
    var valid = Self.liveProfile
    valid["operator"] = limit
    valid["recipients"] = Array(repeating: "Example AI", count: 24)
    valid["privacy_url"] = "https://xn--mnich-kva.example.:8443/privacy/"
    valid["demo"] = false
    valid["future_field"] = 1
    try checkStore(true, profile: valid)

    let names: [Any] = [
      NSNull(), 1, "", " \u{00a0}", "A\nB", "A\u{202e}B", "A\u{2028}B", "A\u{2029}B",
      "A\u{e000}B", String(repeating: "e\u{301}", count: 51),
    ]
    for name in names {
      var profile = Self.liveProfile
      profile["operator"] = name
      try checkStore(false, profile: profile)
      profile = Self.liveProfile
      profile["recipients"] = ["Example AI", name]
      try checkStore(false, profile: profile)
    }
    let invalid: [String: [Any]] = [
      "recipients": ["Example AI", [String](), Array(repeating: "Example AI", count: 25)],
      "demo": [1, 0, "false", NSNull(), true],
      "revision": [
        NSNull(), 1, String(repeating: "A", count: 64), String(repeating: "z", count: 64),
        String(repeating: "a", count: 63), String(repeating: "a", count: 65),
        String(repeating: "a", count: 64) + "\n",
      ],
    ]
    for (key, values) in invalid {
      for value in values {
        var profile = Self.liveProfile
        profile[key] = value
        try checkStore(false, profile: profile)
      }
    }
  }

  func testStoreRequiresPublicHTTPSPrivacyPage() throws {
    for policy in [
      "/privacy/", "not a URL", "http://studio.example", "https://user@studio.example/",
      "https://localhost",
      "https://127.0.0.1/", "https://[::1]/", "https://0x7f.0x1/", "https://studio.123/",
      "https://studio.LOCAL./", "https://a.localhost", "https://a.internal", "https://a.lan",
      "https://a.home", "https://a.invalid", "https://a.test", "https://a.arpa",
      "https://studio.example/?", "https://studio.example/#", "https://studio.example/?id=1",
      "https://studio.example/#section", "https://studio.example:99999/",
    ] {
      var profile = Self.liveProfile
      profile["privacy_url"] = policy
      try checkStore(false, profile: profile)
    }
  }

  #if DEBUG && targetEnvironment(simulator)
    func testScreenshotDemoRequiresAnonymousLocalPrivacyWithoutRevision() {
      let demo = ServerManifest(
        manifestVersion: 1,
        auth: .init(mode: .unauthenticated, sessionCookie: nil, nativeRedirectURIs: []))
      XCTAssertTrue(demo.validDemoDisclosure(policy: "/privacy/", revision: nil))
      for policy in ["/privacy", "/privacy/?", "//privacy/", "https://studio.example/privacy/"] {
        XCTAssertFalse(demo.validDemoDisclosure(policy: policy, revision: nil), policy)
      }
      XCTAssertFalse(demo.validDemoDisclosure(policy: "/privacy/", revision: NSNull()))
      let live = ServerManifest(
        manifestVersion: 1,
        auth: .init(mode: .accounts, sessionCookie: nil, nativeRedirectURIs: []))
      XCTAssertFalse(live.validDemoDisclosure(policy: "/privacy/", revision: nil))
    }
  #endif

  func testDemoCannotAdmitLiveOrUnconfiguredLoopbackConnections() throws {
    var demo = Self.liveProfile
    demo["demo"] = true
    demo["privacy_url"] = "/privacy/"
    demo.removeValue(forKey: "revision")
    try checkStore(false, profile: demo)
    let body = try Self.storeBody(auth: ["mode": "none"], profile: demo)
    for address in ["https://server.example", "http://127.0.0.1:6767", "http://localhost:9000"] {
      let server = URL(string: address)!
      let manifest = ServerManifest.parse(body, serverURL: server)
      XCTAssertFalse(manifest.allowsConnection(to: server, storeRelease: true))
      XCTAssertTrue(manifest.allowsConnection(to: server, storeRelease: false))
    }
  }

  func testAuthWithoutNativeRedirectsHasNone() async throws {
    let server = try Self.server(#"{"manifest_version": 1, "auth": {"mode": "accounts"}}"#)
    let manifest = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(
      manifest.auth, .init(mode: .accounts, sessionCookie: nil, nativeRedirectURIs: []))

    let nullRedirects = ServerManifest.parse(
      Data(
        #"{"manifest_version": 1, "auth": {"mode": "none", "native_redirect_uris": null}}"#.utf8),
      serverURL: server.url)
    XCTAssertEqual(
      nullRedirects.auth, .init(mode: .unauthenticated, sessionCookie: nil, nativeRedirectURIs: []))
  }

  func testUnknownModeDropsAuthButKeepsVersion() async throws {
    let server = try Self.server(
      #"{"manifest_version": 2, "auth": {"mode": "saml", "session_cookie": "ap_session"}}"#)
    let manifest = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(manifest, ServerManifest(manifestVersion: 2, auth: nil))
  }

  func testUnknownSessionCookieIsDropped() async throws {
    let server = try Self.server(
      #"{"manifest_version": 1, "auth": {"mode": "oidc", "session_cookie": "session"}}"#)
    let manifest = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(manifest.auth, .init(mode: .oidc, sessionCookie: nil, nativeRedirectURIs: []))
  }

  func testHostPrefixedCookieOnlyForHTTPS() async throws {
    let body =
      #"{"manifest_version": 1, "auth": {"mode": "oidc", "session_cookie": "__Host-ap_session"}}"#
    let server = try Self.server(body)
    let http = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(http.auth?.mode, .oidc)
    XCTAssertNil(http.auth?.sessionCookie)

    let https = ServerManifest.parse(
      Data(body.utf8), serverURL: URL(string: "https://triune.example.com/triune")!)
    XCTAssertEqual(https.auth?.sessionCookie, "__Host-ap_session")
  }

  func testNotFoundIsBaseline() async throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-cb5a09521aba3e")
    let server = try MockHTTPServer { _, _ in
      (404, Self.json, Data(#"{"manifest_version": 1}"#.utf8))
    }
    let manifest = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(manifest, .baseline)
  }

  func testHTMLFromSPACatchAllIsBaseline() async throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-f25ee2842793fc")
    let server = try MockHTTPServer { _, _ in
      (200, ["content-type": "text/html"], Data(#"{"manifest_version": 1}"#.utf8))
    }
    let manifest = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(manifest, .baseline)
  }

  func testMalformedJSONIsBaseline() async throws {
    let server = try Self.server(#"{"manifest_version": 1, "auth": "#)
    let manifest = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(manifest, .baseline)
  }

  func testNonNumericVersionIsBaseline() async throws {
    for version in [#""1""#, "true", "null"] {
      let server = try Self.server(#"{"manifest_version": \#(version), "auth": {"mode": "oidc"}}"#)
      let manifest = try await ServerManifest.fetch(for: server.url)
      XCTAssertEqual(manifest, .baseline, version)
    }
    let missing = ServerManifest.parse(
      Data(#"{"auth": {"mode": "oidc"}}"#.utf8), serverURL: URL(string: "https://h")!)
    XCTAssertEqual(missing, .baseline)
  }

  func testStoreRequiresSuccessfulJSONResponseEvenForValidBody() async throws {
    let body = try Self.storeBody()
    let responses: [(Int, [String: String], Bool)] = [
      (200, ["content-type": "application/json; charset=utf-8"], true),
      (404, Self.json, false), (200, [:], false), (200, ["content-type": "text/not-json"], false),
      (200, ["content-type": "text/html"], false),
    ]
    for (status, headers, expected) in responses {
      let server = try MockHTTPServer { _, _ in (status, headers, body) }
      defer { withExtendedLifetime(server) {} }
      let manifest = try await ServerManifest.fetch(for: server.url)
      XCTAssertEqual(
        manifest.allowsConnection(to: server.url, storeRelease: true), expected,
        "\(status) \(headers)")
    }
  }

  func testOrdinaryDiscoveryDoesNotRepeatATimeout() async throws {
    let server = URL(string: "https://studio.example")!
    var attempts = 0
    do {
      _ = try await ServerManifest.fetch(for: server) { _ in
        attempts += 1
        throw URLError(.timedOut)
      }
      XCTFail("Expected a network timeout")
    } catch let error as URLError {
      XCTAssertEqual(error.code, .timedOut)
    }
    XCTAssertEqual(attempts, 1)
  }

  #if DEBUG
    func testDevelopmentLoopbackStillUsesBaselineOnFirstTimeout() async throws {
      let server = URL(string: "http://localhost:9000")!
      var attempts = 0
      let manifest = try await ServerManifest.fetch(for: server) { _ in
        attempts += 1
        throw URLError(.timedOut)
      }
      XCTAssertEqual(attempts, 1)
      XCTAssertEqual(manifest, .baseline)
    }
  #endif

  #if DEBUG && targetEnvironment(simulator)
    func testDiscoveryTimeoutRetriesOnlyTheAnonymousOriginRequest() async throws {
      let server = try ServerURL.connectionURL("studio.example:443/team/", storeRelease: true)
      let url = URL(string: "https://studio.example/.well-known/triune.json")!
      let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: nil, headerFields: Self.json)!
      let body = try Self.storeBody()
      var attempts = 0
      let manifest = try await ServerManifest.fetchSnapshot(for: server) { request in
        attempts += 1
        XCTAssertEqual(request.url, url)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
        if attempts == 1 { throw URLError(.timedOut) }
        return (body, response)
      }
      XCTAssertEqual(attempts, 2)
      XCTAssertTrue(manifest.allowsConnection(to: server, storeRelease: true))
    }

    func testSnapshotDiscoveryPreservesTimeoutAfterOneRetry() async throws {
      let server = URL(string: "https://studio.example")!
      var attempts = 0
      do {
        _ = try await ServerManifest.fetchSnapshot(for: server) { _ in
          attempts += 1
          throw URLError(.timedOut)
        }
        XCTFail("Expected a network timeout")
      } catch let error as URLError {
        XCTAssertEqual(error.code, .timedOut)
      }
      XCTAssertEqual(attempts, 2)
    }

    func testDiscoveryNeverRetriesAResponseOrTrustFailure() async throws {
      let server = URL(string: "https://studio.example")!
      let valid = try Self.storeBody()
      let invalid = try Self.storeBody(profile: ["version": true])
      for (status, body) in [(200, invalid), (302, valid), (401, valid), (503, valid)] {
        var attempts = 0
        let manifest = try await ServerManifest.fetchSnapshot(for: server) { request in
          attempts += 1
          let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: nil, headerFields: Self.json)!
          return (body, response)
        }
        XCTAssertEqual(attempts, 1)
        XCTAssertFalse(manifest.allowsConnection(to: server, storeRelease: true))
      }
      var attempts = 0
      let manifest = try await ServerManifest.fetchSnapshot(for: server) { _ in
        attempts += 1
        throw URLError(.serverCertificateUntrusted)
      }
      XCTAssertEqual(attempts, 1)
      XCTAssertEqual(manifest, .baseline)
    }
  #endif

  func testRedirectIsNotFollowed() async throws {
    let server = try MockHTTPServer { _, path in
      if path == "/.well-known/triune.json" {
        return (302, ["location": "/login?next=manifest"], Data())
      }
      XCTFail("Manifest fetch must not follow a redirect to \(path)")
      return (200, Self.json, Data(#"{"manifest_version": 1, "auth": {"mode": "oidc"}}"#.utf8))
    }
    let manifest = try await ServerManifest.fetch(for: server.url)
    XCTAssertEqual(manifest, .baseline)
  }

  func testUnreachableServerIsBaseline() async throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-aa0619ae8e4f42")
    let port: Int
    do {
      let server = try Self.server("{}")
      port = server.port
    }
    let manifest = try await ServerManifest.fetch(for: URL(string: "http://localhost:\(port)")!)
    XCTAssertEqual(manifest, .baseline)
  }

  func testCancellationPropagates() async throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-352e9cb0c4573b")
    let requested = expectation(description: "manifest requested")
    let server = try MockHTTPServer { _, _ in
      requested.fulfill()
      usleep(1_000_000)
      return (200, Self.json, Data(#"{"manifest_version": 1}"#.utf8))
    }
    let task = Task { try await ServerManifest.fetch(for: server.url) }
    await fulfillment(of: [requested], timeout: 2)
    task.cancel()
    do {
      _ = try await task.value
      XCTFail("Expected cancellation")
    } catch {
      XCTAssertTrue(error is CancellationError, "\(error)")
    }
  }

  func testTransportCancellationWithoutCallerCancellationIsBaseline() async throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-3e1f531b03d87a")
    let requested = expectation(description: "manifest requested")
    let server = try MockHTTPServer { _, _ in
      requested.fulfill()
      usleep(1_000_000)
      return (200, Self.json, Data(#"{"manifest_version": 1}"#.utf8))
    }
    let session = URLSession(configuration: .ephemeral)
    let task = Task { try await ServerManifest.fetch(for: server.url, session: session) }
    await fulfillment(of: [requested], timeout: 2)
    // Invalidating the session fails the request with URLError.cancelled; the caller is not cancelled.
    session.invalidateAndCancel()
    let manifest = try await task.value
    XCTAssertEqual(manifest, .baseline)
  }

  private static func server(_ body: String) throws -> MockHTTPServer {
    try MockHTTPServer { _, _ in (200, json, Data(body.utf8)) }
  }
}

extension MockHTTPServer {
  fileprivate var url: URL { URL(string: "http://localhost:\(port)")! }
}
