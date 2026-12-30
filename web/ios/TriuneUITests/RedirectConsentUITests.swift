// Modified for Triune.
import XCTest

/// Opening a link to an unknown origin requires consent before discovery or navigation.
@MainActor
final class RedirectConsentUITests: XCTestCase {
  func testDeepLinkConsentOpensApprovedServer() throws {
    let marker = "TRIUNE_DEEPLINK_CONSENT_OK"
    let server = try MockHTTPServer { method, _ in
      (
        200, ["content-type": "text/html"],
        "<html><body>\(marker)</body></html>".data(using: .utf8)!
      )
    }

    defer { withExtendedLifetime(server) {} }
    let deepLink = "triune://localhost:\(server.port)/c/conv_smoke"

    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += [
      "--triune-open-url", deepLink,
      "--triune-reset-state",
    ]
    app.launch()

    let alert = app.alerts["Open this Triune link?"]
    XCTAssertTrue(
      alert.waitForExistence(timeout: 15), "Expected the consent alert for \(deepLink).")
    alert.buttons["Open"].tap()

    XCTAssertTrue(
      app.webViews.firstMatch.waitForExistence(timeout: 30), "Expected a web view after approving.")
    XCTAssertTrue(
      app.webViews.staticTexts[marker].waitForExistence(timeout: 30),
      "Expected the WebView to load the approved server (marker \(marker))."
    )
  }
}
