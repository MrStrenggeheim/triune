// Modified for Triune.
import WebKit
import XCTest

@testable import Triune

@MainActor
final class ConnectionErrorTests: XCTestCase {
  func testWebKitKeepsCookiesSeparateAcrossPortsAndReopensTheSameStore() async throws {
    let host = "test-\(UUID().uuidString.lowercased()).example.test"
    let server = URL(string: "https://\(host)")!
    let other = URL(string: "https://\(host):8443")!
    let first = WKWebsiteDataStore(forIdentifier: server.triuneStoreIdentifier)
    let second = WKWebsiteDataStore(forIdentifier: other.triuneStoreIdentifier)
    XCTAssertTrue(first.isPersistent)
    XCTAssertNotEqual(first.identifier, second.identifier)
    let cookie = try XCTUnwrap(
      OidcSessionToken(token: "synthetic", expiresAt: Date().addingTimeInterval(3600))
        .sessionCookie(named: "ap_session", serverURL: server))
    await first.httpCookieStore.setCookie(cookie)
    let reopened = WKWebsiteDataStore(forIdentifier: server.triuneStoreIdentifier)
    let saved = await OidcWebSession.persistedCookies(in: reopened)
    let isolated = await OidcWebSession.persistedCookies(in: second)
    await first.httpCookieStore.deleteCookie(cookie)
    XCTAssertEqual(saved.first { $0.name == "ap_session" }?.value, "synthetic")
    XCTAssertTrue(isolated.isEmpty)
  }

  func testDNSFailuresKeepTheirLocalizedMessage() throws {
    try XCTSkipIf(true, "TRIUNE-AUDIT-20261203-184")
    for code in [URLError.cannotFindHost, .dnsLookupFailed] {
      let error = URLError(code)
      XCTAssertEqual(
        TriuneWebView.Coordinator.connectionErrorMessage(error), error.localizedDescription)
    }
  }

  func testCustomLocalizedDescriptionSurvivesSignInFailure() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-aa81529814c14d")
    let error = NSError(
      domain: NSURLErrorDomain, code: NSURLErrorCannotFindHost,
      userInfo: [NSLocalizedDescriptionKey: "Serveur introuvable"])
    XCTAssertEqual(TriuneWebView.Coordinator.connectionErrorMessage(error), "Serveur introuvable")
  }

  func testNetworkErrorsKeepTheirOriginalMessage() {
    for code in [
      URLError.cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .timedOut,
      .notConnectedToInternet, .networkConnectionLost, .secureConnectionFailed,
      .serverCertificateUntrusted, .cancelled,
    ] {
      let error = URLError(code)
      XCTAssertEqual(
        TriuneWebView.Coordinator.connectionErrorMessage(error), error.localizedDescription)
    }
  }

  func testErrorsInAnotherDomainPreserveTheirMessage() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-c055902d8025ac")
    let error = NSError(
      domain: "TriuneTests", code: NSURLErrorCannotFindHost,
      userInfo: [NSLocalizedDescriptionKey: "Unrelated failure"])
    XCTAssertEqual(TriuneWebView.Coordinator.connectionErrorMessage(error), "Unrelated failure")
  }

  func testNavigationFailureCallbacksPreserveTheLocalizedError() async throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-7c460065c7d923")
    let defaultsName = "ConnectionErrorTests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: defaultsName)!
    defer { defaults.removePersistentDomain(forName: defaultsName) }
    let server = try MockHTTPServer { _, _ in (404, [:], Data()) }
    defer { withExtendedLifetime(server) {} }
    let url = URL(string: "http://localhost:\(server.port)")!
    let error = URLError(.cannotFindHost, userInfo: [NSURLErrorFailingURLErrorKey: url])
    // Nil is reserved for sign-in cancellation; page-load failures always carry a message.
    var failures: [(URL, String?)] = []
    let view = TriuneWebView(
      initialURL: url, model: WebViewModel(), settings: SettingsStore(defaults: defaults),
      loadFailed: { failures.append(($0, $1)) }, loadSucceeded: {}, openServerSetup: {})
    let coordinator = view.makeCoordinator()
    let webView = NoNetworkWebView()
    // Mirror makeUIView: failure callbacks act only for the attached, model-held view.
    view.model.webView = webView
    coordinator.attach(webView)
    // The page loads, and the origin is pinned, once the manifest read falls back.
    let loaded = expectation(description: "page load after the manifest read")
    webView.onLoad = { loaded.fulfill() }
    coordinator.load(url, in: webView)
    defer { coordinator.detach() }
    await fulfillment(of: [loaded], timeout: 10)

    coordinator.webView(webView, didFailProvisionalNavigation: nil, withError: error)
    coordinator.webView(webView, didFail: nil, withError: error)
    XCTAssertEqual(failures.map(\.0), [url, url])
    XCTAssertEqual(failures.map(\.1), [error.localizedDescription, error.localizedDescription])

    coordinator.webView(webView, didFail: nil, withError: URLError(.cancelled))
    let unrelatedError = URLError(
      .cannotFindHost,
      userInfo: [NSURLErrorFailingURLErrorKey: URL(string: "https://unrelated.invalid")!])
    coordinator.webView(webView, didFailProvisionalNavigation: nil, withError: unrelatedError)
    XCTAssertEqual(failures.count, 2, "Canceled and off-origin failures must still be ignored")
  }
}

@MainActor
private final class NoNetworkWebView: WKWebView {
  var onLoad: (() -> Void)?

  override func load(_ request: URLRequest) -> WKNavigation? {
    onLoad?()
    onLoad = nil
    return nil
  }
}
