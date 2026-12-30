// Modified for Triune.
import UIKit
import XCTest

@testable import Triune

final class ServerURLTests: XCTestCase {
  func testStoreRejectsUnsafeServerAddressesAndAlternativeLoginPaths() throws {
    for value in [
      "http://localhost:6767", "http://127.0.0.1", "https://", "https:///mount",
      "https://user:password@server.test", "https://server.test/?ticket=test",
      "https://server.test/#secret", "https://server.test:99999", "https://server.test:0",
      "https://workspace.databricks.com", "https://app.databricksapps.com",
      "https://workspace.databricks.com.", "https://server.test/a/../outside",
      "https://server.test/a/%2e%2e/b", "https://server.test/one%2Ftwo",
      "https://server.test/one%5Ctwo", "https://server.test/a%00b",
    ] {
      XCTAssertThrowsError(try ServerURL.connectionURL(value, storeRelease: true), value)
    }
    let mounted = try ServerURL.connectionURL("server.test:8443/triune", storeRelease: true)
    XCTAssertEqual(mounted.absoluteString, "https://server.test:8443/triune")
    XCTAssertTrue(ServerURL.permitsTransport(mounted, storeRelease: true))
    let loopback = URL(string: "http://localhost:6767")!
    XCTAssertFalse(ServerURL.permitsTransport(loopback, storeRelease: true))
    XCTAssertTrue(ServerURL.permitsTransport(loopback, storeRelease: false))
  }

  @MainActor
  func testHTTPSMountKeepsDiscoveryAtRootAndApplicationRoutesUnderMount() throws {
    let host = "https://server.example.test"
    let server = try ServerURL.connectionURL(host + "/triune/", storeRelease: true)
    XCTAssertEqual(server.absoluteString, host + "/triune/")
    XCTAssertEqual(
      ServerManifest.discoveryURL(for: server)?.absoluteString, host + "/.well-known/triune.json")
    for route in ["/auth/login", "/auth/native-token", "/v1/me", "/oauth/token", "/oauth/revoke"] {
      XCTAssertEqual(server.triuneEndpoint(route)?.absoluteString, host + "/triune" + route)
    }
    let link = try XCTUnwrap(DeepLink.parse(URL(string: "triune://server.example.test/c/demo")!))
    XCTAssertEqual(link.origin, server.triuneOrigin)
    let page = AppRootView.conversationURL(for: server, path: link.path)
    XCTAssertEqual(page.absoluteString, host + "/triune/c/demo")
    XCTAssertTrue(OidcWebSession.isPage(page, of: server))
    XCTAssertTrue(ServerURL.permitsStorePage(page, under: server))
    for raw in [
      host + "/triune", host + ":443/triune/login", host + "/triune/c/demo?view=chat#post",
    ] {
      XCTAssertTrue(ServerURL.permitsStorePage(URL(string: raw)!, under: server), raw)
    }
    for raw in [
      host + "/triune-other", host + "/triune/../outside", host + "/triune/%2e%2e/outside",
      host + "/triune/a%2Fb", host + "/login", host + ":8443/triune",
      "https://other.test/triune", "http://server.example.test/triune",
      "https://user@server.example.test/triune", "data:text/html,test",
    ] {
      XCTAssertFalse(ServerURL.permitsStorePage(URL(string: raw)!, under: server), raw)
    }
  }

  func testReleasePolicyDefaultsBareHostToHTTPS() throws {
    let url = try ServerURL.normalize("example.com", allowsInsecureHTTP: false)
    XCTAssertEqual(url.absoluteString, "https://example.com")
  }

  func testDebugPolicyDefaultsBareHostToHTTP() throws {
    let url = try ServerURL.normalize("localhost:6767", allowsInsecureHTTP: true)
    XCTAssertEqual(url.absoluteString, "http://localhost:6767")
  }

  /// A remote host must not be downgraded to http just because the debug build
  /// allows insecure http: an http pin that the server upgrades to https breaks
  /// every pinned-origin check in the web view.
  func testDebugPolicyStillDefaultsRemoteHostToHTTPS() throws {
    let url = try ServerURL.normalize(
      "server.example.test", allowsInsecureHTTP: true)
    XCTAssertEqual(url.absoluteString, "https://server.example.test")
  }

  /// Loopback keeps defaulting to http so local dev still works.
  func testDebugPolicyDefaultsLoopbackVariantsToHTTP() throws {
    XCTAssertEqual(
      try ServerURL.normalize("127.0.0.1:6767", allowsInsecureHTTP: true).absoluteString,
      "http://127.0.0.1:6767")
  }

  /// An explicitly typed http:// URL is still honoured under the debug policy.
  func testDebugPolicyHonoursExplicitHTTPForRemoteHost() throws {
    XCTAssertEqual(
      try ServerURL.normalize("http://example.com", allowsInsecureHTTP: true).absoluteString,
      "http://example.com")
  }

  func testReleasePolicyRejectsHTTP() {
    XCTAssertThrowsError(try ServerURL.normalize("http://example.com", allowsInsecureHTTP: false)) {
      error in
      XCTAssertEqual(error as? ServerURLError, .insecureHTTPNotAllowed)
    }
  }

  func testRejectsNonWebSchemes() {
    XCTAssertThrowsError(try ServerURL.normalize("ftp://example.com", allowsInsecureHTTP: true)) {
      error in
      XCTAssertEqual(error as? ServerURLError, .unsupportedScheme("ftp"))
    }
  }
}

final class ServerAuthenticationTests: XCTestCase {
  func testClassifiesWorkspaceHosts() {
    for origin in [
      "https://databricks.com",
      "https://dbc-123.cloud.databricks.com",
      "https://azuredatabricks.net",
      "https://adb-123.azuredatabricks.net",
      "https://DBC-123.CLOUD.DATABRICKS.COM",
      "https://ADB-123.AZUREDATABRICKS.NET",
    ] {
      XCTAssertEqual(ServerAuthentication(origin: origin), .databricksWorkspace, origin)
    }
  }

  func testClassifiesAppsSeparatelyFromWorkspaces() {
    for origin in [
      "https://databricksapps.com",
      "https://my-app.aws.databricksapps.com",
      "https://MY-APP.AZURE.DATABRICKSAPPS.COM",
    ] {
      XCTAssertEqual(ServerAuthentication(origin: origin), .databricksApp, origin)
    }
  }

  func testOtherHostsAndLookalikesUseOIDC() {
    for origin in [
      "https://example.com",
      "https://localhost:6767",
      "https://notdatabricks.com",
      "https://notazuredatabricks.net",
      "https://notdatabricksapps.com",
      "https://databricks.com.example.org",
      "https://azuredatabricks.net.example.org",
      "https://databricksapps.com.example.org",
      "https://databricks.com@example.org",
      "https://example.org/databricks.com",
      "not a URL",
      "",
    ] {
      XCTAssertEqual(ServerAuthentication(origin: origin), .oidc, origin)
    }
    XCTAssertEqual(ServerAuthentication(origin: nil), .oidc)
    XCTAssertEqual(ServerAuthentication(host: nil), .oidc)
    XCTAssertEqual(ServerAuthentication(host: ""), .oidc)
  }

  func testClassificationDependsOnlyOnHost() {
    for origin in [
      "http://dbc-123.cloud.databricks.com",
      "https://dbc-123.cloud.databricks.com:8443/triune?o=123#conversation",
    ] {
      XCTAssertEqual(ServerAuthentication(origin: origin), .databricksWorkspace, origin)
    }
    XCTAssertEqual(
      ServerAuthentication(origin: "https://my-app.databricksapps.com:8443/c/abc"), .databricksApp)
  }

  func testHostAndOriginClassificationAgree() {
    for host in [
      "databricks.com", "DBC-123.CLOUD.DATABRICKS.COM", "adb-123.azuredatabricks.net",
      "databricksapps.com", "MY-APP.AWS.DATABRICKSAPPS.COM", "example.org",
      "notdatabricks.com", "azuredatabricks.net.example.org", "databricksapps.com.example.org",
    ] {
      XCTAssertEqual(
        ServerAuthentication(host: host), ServerAuthentication(origin: "https://\(host)"), host)
    }
  }

  func testOnlyAppsAuthenticationRemainsInline() {
    XCTAssertFalse(ServerAuthentication.databricksWorkspace.usesInWebViewAuth)
    XCTAssertTrue(ServerAuthentication.databricksApp.usesInWebViewAuth)
    XCTAssertFalse(ServerAuthentication.oidc.usesInWebViewAuth)
  }
}

final class AppDeviceSupportTests: XCTestCase {
  @MainActor
  func testRegisteredConversationSchemeAndOpenableStoreLinks() throws {
    let bundle = Bundle.main
    XCTAssertEqual(bundle.bundleIdentifier, "io.github.mrstrenggeheim.triune.ios")
    XCTAssertEqual(bundle.bundleIdentifier, OidcCredentials.callbackScheme)
    XCTAssertEqual(OidcCredentials.redirectURI, OidcCredentials.callbackScheme + ":/oauth/callback")
    let types = try XCTUnwrap(
      bundle.object(forInfoDictionaryKey: "CFBundleURLTypes")
        as? [[String: Any]])
    let schemes = types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
    XCTAssertEqual(schemes, ["triune"])
    let conversation = URL(string: "triune://server.example.test/c/demo")!
    XCTAssertNotNil(DeepLink.parse(conversation))
    XCTAssertTrue(UIApplication.shared.canOpenURL(conversation))

    let resource = try XCTUnwrap(bundle.url(forResource: "mobile-site", withExtension: "json"))
    let bundledData = try Data(contentsOf: resource)
    XCTAssertEqual(
      InfoLink.bundled, InfoLink.menu(siteData: bundledData, storeRelease: ServerURL.storeRelease))

    let configured = Data(#"{"baseURL":"https://studio.example.com/triune"}"#.utf8)
    let support = try XCTUnwrap(URL(string: "https://studio.example.com/triune/support/"))
    let privacy = try XCTUnwrap(URL(string: "https://studio.example.com/triune/privacy/"))
    let links = InfoLink.menu(siteData: configured, storeRelease: true)
    XCTAssertEqual(links, [.support(support), .privacy(privacy)])
    XCTAssertEqual(links.map(\.url), [support, privacy])
    for link in links {
      XCTAssertTrue(UIApplication.shared.canOpenURL(link.url))
    }
    let debug = InfoLink.menu(siteData: configured, storeRelease: false)
    XCTAssertEqual(debug, [.website, .docs, .privacy(privacy)])
  }

  func testUnavailableSiteOmitsPublicActionsAndEmptyStoreMenu() throws {
    let valid = "https://studio.example.com/triune"
    let label = String(repeating: "a", count: 63)
    let longHost = String(repeating: label + ".", count: 4) + "com"
    var invalid: [Data?] = [
      nil, Data(), Data("not JSON".utf8), Data("{}".utf8), Data(#"{"baseURL":null}"#.utf8),
      Data(#"{"baseURL":true}"#.utf8), Data(#"{"baseURL":"\#(valid)","other":1}"#.utf8),
      Data(#"{"baseURL":"\#(valid)",}"#.utf8),
      Data(#"{"baseURL":"\#(valid)","baseURL":"\#(valid)"}"#.utf8),
    ]
    for base in [
      "", "http://studio.example.com/triune", "https://user@studio.example.com/triune",
      "https://studio.example.com:443/triune", "https://studio.example.com/other",
      "https://studio.example.com./triune", "https://studio..com/triune",
      "https://-studio.example.com/triune", "https://münich.example.com/triune",
      "https://127.0.0.1/triune", "https://localhost/triune", "https://host.INTERNAL/triune",
      "https://host.example/triune", "https://\(label)a.com/triune", "https://\(longHost)/triune",
      valid + "/", valid + "?", valid + "#", valid + "\n",
    ] {
      invalid.append(try JSONEncoder().encode(["baseURL": base]))
    }
    for data in invalid {
      XCTAssertTrue(InfoLink.menu(siteData: data, storeRelease: true).isEmpty)
      XCTAssertEqual(InfoLink.menu(siteData: data, storeRelease: false), [.website, .docs])
    }
  }

  func testAppSupportsIPhoneAndIPad() throws {
    let deviceFamilies = try XCTUnwrap(
      Bundle.main.object(forInfoDictionaryKey: "UIDeviceFamily") as? [Int])

    XCTAssertEqual(deviceFamilies, [1, 2])
  }

  func testIPadSupportsAllOrientations() throws {
    let orientations = try XCTUnwrap(
      Bundle.main.object(forInfoDictionaryKey: "UISupportedInterfaceOrientations~ipad")
        as? [String])

    XCTAssertEqual(
      Set(orientations),
      Set([
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationPortraitUpsideDown",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ]))
  }
}

final class TriuneEndpointTests: XCTestCase {
  func testAppendsRouteUnderTheServerMount() {
    let cases: [(String, String, String)] = [
      ("https://h/triune/", "/auth/login", "https://h/triune/auth/login"),
      ("https://h/triune", "/auth/login", "https://h/triune/auth/login"),
      ("https://h/triune///", "/v1/me", "https://h/triune/v1/me"),
      ("https://h", "/v1/me", "https://h/v1/me"),
      ("https://h/", "/v1/me", "https://h/v1/me"),
      ("http://localhost:6767", "/oauth/token", "http://localhost:6767/oauth/token"),
      ("https://h:8443/a/b?o=1#frag", "/auth/logout", "https://h:8443/a/b/auth/logout"),
      ("https://h/my%20mount/", "/v1/me", "https://h/my%20mount/v1/me"),
    ]
    for (server, route, expected) in cases {
      XCTAssertEqual(
        URL(string: server)!.triuneEndpoint(route)?.absoluteString, expected, server)
    }
  }

  func testRejectsRelativeRoute() {
    XCTAssertNil(URL(string: "https://h/triune")!.triuneEndpoint("auth/login"))
  }
}

final class AppPrivacyInfoTests: XCTestCase {
  func testBundleContainsLicenseTermsAndAttribution() throws {
    for (name, suffix, marker) in [
      ("LICENSE", nil as String?, "Required Notice: Copyright 2026 MrStrenggeheim"),
      ("NOTICE", nil, "Databricks"),
      ("Bundled-notices", "txt", "Additional notices for material included in Triune"),
      ("Triune-changes", "txt", "Files modified for Triune"),
      ("Apache-2.0", "txt", "Apache License"),
      ("PolyForm-Noncommercial-1.0.0", "txt", "PolyForm Noncommercial License"),
    ] {
      let url = try XCTUnwrap(Bundle.main.url(forResource: name, withExtension: suffix))
      XCTAssertTrue(try String(contentsOf: url, encoding: .utf8).contains(marker), name)
    }
  }

  func testPrivacyUsageDescriptionsArePresent() throws {
    for key in [
      "NSLocalNetworkUsageDescription",
      "NSCameraUsageDescription",
      "NSMicrophoneUsageDescription",
      "NSSpeechRecognitionUsageDescription",
    ] {
      let value = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: key) as? String)

      XCTAssertFalse(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
  }
}
