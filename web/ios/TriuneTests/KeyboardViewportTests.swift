// Modified for Triune.
import UIKit
import WebKit
import XCTest

@testable import Triune

@MainActor
final class KeyboardViewportTests: XCTestCase {
  private let landscape = CGRect(x: 0, y: 0, width: 1210, height: 834)

  func testCompactHardwareToolbarKeepsFullHeight() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-ec8614e88a6f75")
    // Actual iPad hardware-toolbar frame with followsUndockedKeyboard enabled.
    let toolbar = CGRect(x: 496.5, y: 764.5, width: 217, height: 49.5)
    XCTAssertEqual(keyboardViewportHeight(in: landscape, keyboardFrame: toolbar), 834)
  }

  func testHardwareToolbarTransitionNeverShrinksTheViewport() throws {
    try XCTSkipIf(false, "TRIUNE-FULL-AUDIT-d75679a191f787")
    let frames = [
      CGRect(x: 0, y: 834, width: 1210, height: 0),
      CGRect(x: 0, y: 765.5, width: 1210, height: 68.5),
      CGRect(x: 496.5, y: 764.5, width: 217, height: 49.5),
    ]
    for frame in frames {
      XCTAssertEqual(
        keyboardViewportHeight(
          in: landscape, keyboardFrame: frame, hasIPadHardwareKeyboard: true), 834)
    }
  }

  func testHardwareKeyboardDoesNotSuppressTheFullSoftwareKeyboard() throws {
    try XCTSkipIf(false, "TRIUNE-FULL-AUDIT-1c727498138195")
    let keyboard = CGRect(x: 0, y: 480, width: 1210, height: 354)
    XCTAssertEqual(
      keyboardViewportHeight(
        in: landscape, keyboardFrame: keyboard, hasIPadHardwareKeyboard: true), 480)
  }

  func testShortDockedFrameIsPreservedWithoutAnIPadHardwareKeyboard() throws {
    try XCTSkipIf(false, "TRIUNE-FULL-AUDIT-8a424a9ae74c69")
    let frame = CGRect(x: 0, y: 765.5, width: 1210, height: 68.5)
    XCTAssertEqual(keyboardViewportHeight(in: landscape, keyboardFrame: frame), 765.5)
  }

  func testFloatingKeyboardKeepsFullHeightEvenAtBottomEdge() throws {
    try XCTSkipIf(false, "TRIUNE-FULL-AUDIT-0bddf267f5a4e6")
    let keyboard = CGRect(x: 880, y: 574, width: 320, height: 260)
    XCTAssertEqual(keyboardViewportHeight(in: landscape, keyboardFrame: keyboard), 834)
  }

  func testUndockedFullWidthKeyboardKeepsFullHeight() throws {
    try XCTSkipIf(false, "TRIUNE-FULL-AUDIT-297de3876c0613")
    let keyboard = CGRect(x: 0, y: 400, width: 1210, height: 300)
    XCTAssertEqual(keyboardViewportHeight(in: landscape, keyboardFrame: keyboard), 834)
  }

  func testDockedSoftwareKeyboardReservesSpaceInBothOrientations() throws {
    try XCTSkipIf(false, "TRIUNE-FULL-AUDIT-5705d8285f239b")
    let keyboard = CGRect(x: 0, y: 480, width: 1210, height: 354)
    XCTAssertEqual(keyboardViewportHeight(in: landscape, keyboardFrame: keyboard), 480)
    let portrait = CGRect(x: 0, y: 0, width: 834, height: 1210)
    let portraitKeyboard = CGRect(x: 0, y: 850, width: 834, height: 360)
    XCTAssertEqual(keyboardViewportHeight(in: portrait, keyboardFrame: portraitKeyboard), 850)
  }

  func testDismissedKeyboardKeepsFullHeight() throws {
    try XCTSkipIf(false, "TRIUNE-FULL-AUDIT-f19641b9102544")
    let hidden = CGRect(x: 0, y: 834, width: 1210, height: 0)
    XCTAssertEqual(keyboardViewportHeight(in: landscape, keyboardFrame: hidden), 834)
    XCTAssertEqual(keyboardViewportHeight(in: landscape, keyboardFrame: .zero), 834)
  }

  func testNewDocumentReceivesGeometryBeforeSlowResourcesFinish() async throws {
    try XCTSkipIf(false, "TRIUNE-AUDIT-20261203-186")
    let defaultsName = "KeyboardViewportTests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: defaultsName)!
    defer { defaults.removePersistentDomain(forName: defaultsName) }
    let html = """
      <!doctype html><html><head></head><body>
      <img src="viewport-test://shell/slow.png">
      <script>
        const publish = () => {
          const size = window.triuneNative.getKeyboardViewport();
          if (size) window.webkit.messageHandlers.viewportTest.postMessage(size);
        };
        window.triuneNative.onKeyboardViewportChanged(publish);
        publish();
      </script></body></html>
      """
    let server = try MockHTTPServer { _, path in
      if path == ServerManifest.path { return (404, [:], Data()) }
      return (200, ["content-type": "text/html"], Data(html.utf8))
    }
    defer { withExtendedLifetime(server) {} }
    let url = URL(string: "http://localhost:\(server.port)/page")!
    let model = WebViewModel()
    let view = TriuneWebView(
      initialURL: url, model: model, settings: SettingsStore(defaults: defaults),
      loadFailed: { _, _ in }, loadSucceeded: {},
      openServerSetup: {})
    let coordinator = view.makeCoordinator()
    let configuration = WKWebViewConfiguration()
    let content = configuration.userContentController
    content.add(coordinator, name: "triuneNative")
    content.addUserScript(
      WKUserScript(
        source: TriuneWebView.nativeBridgeScript(),
        injectionTime: .atDocumentStart, forMainFrameOnly: true))
    let resources = PendingViewportResources()
    configuration.setURLSchemeHandler(resources, forURLScheme: "viewport-test")
    let webView = AccessoryFreeWebView(frame: landscape, configuration: configuration)
    let window = try XCTUnwrap(
      UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        .flatMap(\.windows).first { $0.isKeyWindow })
    window.addSubview(webView)
    model.webView = webView
    coordinator.attach(webView)
    defer {
      coordinator.detach()
      content.removeScriptMessageHandler(forName: "triuneNative")
      content.removeScriptMessageHandler(forName: "viewportTest")
      webView.removeFromSuperview()
    }
    let published = expectation(description: "geometry in each new document")
    published.expectedFulfillmentCount = 2
    let receiver = ViewportMessageReceiver { message in
      guard let size = message.body as? [String: Double] else {
        XCTFail("Missing native geometry")
        return
      }
      XCTAssertEqual(size["width"], 1210)
      XCTAssertEqual(size["height"], 834)
      XCTAssertTrue(webView.isLoading, "Geometry must arrive before pending resources finish")
      published.fulfill()
      if message.frameInfo.request.url == url {
        coordinator.load(url.appendingPathComponent("next"), in: webView)
      }
    }
    content.add(receiver, name: "viewportTest")
    // Prime the native cache before either document has a bridge.
    webView.emitKeyboardViewport()
    coordinator.load(url, in: webView)
    await fulfillment(of: [published], timeout: 30)
  }

  func testNativePanLockLeavesInnerScrollersAndOtherDocumentsScrollable() {
    let defaultsName = "KeyboardViewportTests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: defaultsName)!
    defer { defaults.removePersistentDomain(forName: defaultsName) }
    let model = WebViewModel()
    let view = TriuneWebView(
      initialURL: URL(string: "https://server.invalid")!, model: model,
      settings: SettingsStore(defaults: defaults),
      loadFailed: { _, _ in }, loadSucceeded: {}, openServerSetup: {})
    let coordinator = view.makeCoordinator()
    let webView = WKWebView(frame: landscape)
    model.webView = webView
    coordinator.attach(webView)
    defer { coordinator.detach() }

    // UIKit can snap 68.5 points to a pixel boundary before the delegate sees the offset.
    let requested = CGPoint(x: 0, y: 68.5)
    let innerScroller = UIScrollView()
    innerScroller.contentOffset = requested
    let aligned = innerScroller.contentOffset
    let scale = innerScroller.contentScaleFactor
    XCTAssertEqual(aligned.y * scale, requested.y * scale, accuracy: 0.5)

    webView.scrollView.isScrollEnabled = false
    webView.scrollView.contentOffset = requested
    coordinator.scrollViewDidScroll(webView.scrollView)
    XCTAssertEqual(webView.scrollView.contentOffset, .zero)

    coordinator.scrollViewDidScroll(innerScroller)
    XCTAssertEqual(innerScroller.contentOffset, aligned)
    innerScroller.isScrollEnabled = false
    coordinator.scrollViewDidScroll(innerScroller)
    XCTAssertEqual(innerScroller.contentOffset, aligned)

    coordinator.webView(webView, didStartProvisionalNavigation: nil)
    XCTAssertFalse(webView.scrollView.isScrollEnabled)
    coordinator.webView(webView, didFailProvisionalNavigation: nil, withError: URLError(.cancelled))
    XCTAssertFalse(webView.scrollView.isScrollEnabled)
    coordinator.webView(webView, didCommit: nil)
    XCTAssertTrue(webView.scrollView.isScrollEnabled)
    webView.scrollView.contentOffset = requested
    coordinator.scrollViewDidScroll(webView.scrollView)
    XCTAssertEqual(webView.scrollView.contentOffset, aligned)
  }
}

@MainActor
private final class ViewportMessageReceiver: NSObject, WKScriptMessageHandler {
  let receive: (WKScriptMessage) -> Void
  init(receive: @escaping (WKScriptMessage) -> Void) { self.receive = receive }
  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) { receive(message) }
}

@MainActor
private final class PendingViewportResources: NSObject, WKURLSchemeHandler {
  func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
    // Keep the image pending so navigation cannot reach didFinish.
    XCTAssertEqual(urlSchemeTask.request.url?.path, "/slow.png")
  }
  func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}
