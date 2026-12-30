// Modified for Triune.
import XCTest

/// UI smoke test for administrator-preset server URLs, driven through the
/// DEBUG-only `--triune-managed-servers` launch seam.
///
/// The seam exists because there is no way to fake a pushed managed app
/// configuration locally: the real payload arrives over declarative device
/// management, so a simulator run can never receive one. What this test covers
/// is everything downstream of the decoder — that preset servers are offered
/// under their own heading, and that tapping one connects. The decoding and
/// validation itself is covered by `ManagedConfigurationTests`.
@MainActor
final class ManagedServersUITests: XCTestCase {
  func testOnlyNativeMenuCanSwitchToAnotherPreset() throws {
    let second = try MockHTTPServer { _, _ in
      (200, ["content-type": "text/html"], Data("<p>SECOND_SERVER</p>".utf8))
    }
    let secondHost = "localhost:\(second.port)"
    let first = try MockHTTPServer { _, _ in
      let page = """
        <p id="result">Waiting</p><script>
          const bridge = window.triuneNative;
          const available = !bridge.getServerPicker && !bridge.switchServer &&
            !window.__triuneNativeEmitServerPicker;
          window.webkit.messageHandlers.triuneNative.postMessage({
            method: "switchServer", url: "http://\(secondHost)"
          });
          bridge.setServerSwitcherHidden(false);
          document.querySelector("#result").textContent = available ? "PRIVATE_PICKER" : "LEAK";
        </script>
        """
      return (200, ["content-type": "text/html"], Data(page.utf8))
    }
    defer { withExtendedLifetime((first, second)) {} }
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += [
      "--triune-managed-servers", "http://localhost:\(first.port),http://\(secondHost)",
      "--triune-reset-state",
    ]
    app.launch()
    let row = app.buttons.matching(identifier: "managed-servers-row").firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 10))
    row.tap()
    XCTAssertTrue(app.webViews.staticTexts["PRIVATE_PICKER"].waitForExistence(timeout: 15))
    let menu = app.buttons["Switch server"]
    XCTAssertTrue(menu.waitForExistence(timeout: 5))
    menu.tap()
    app.buttons[secondHost].tap()
    XCTAssertTrue(app.webViews.staticTexts["SECOND_SERVER"].waitForExistence(timeout: 15))
  }

  func testPresetServerIsOfferedAndConnects() throws {
    let marker = "TRIUNE_MANAGED_SERVER_OK"
    let server = try MockHTTPServer { _, _ in
      (
        200, ["content-type": "text/html"],
        Data(
          """
          <html><body>\(marker)
          <script>window.triuneNative.setColorScheme("system");</script>
          </body></html>
          """.utf8)
      )
    }
    defer { withExtendedLifetime(server) {} }
    let presetURL = "http://localhost:\(server.port)"

    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += [
      "--triune-managed-servers", presetURL,
      // No saved server, so the connect screen is what we land on.
      "--triune-reset-state",
    ]
    app.launch()

    // A preset server must not connect on its own — the user still chooses.
    XCTAssertTrue(
      app.staticTexts["Provided by your organization"].waitForExistence(timeout: 15),
      "Expected preset servers to be offered under their own heading.")

    let row = app.buttons.matching(identifier: "managed-servers-row").firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 5), "Expected a row for \(presetURL).")
    row.tap()

    XCTAssertTrue(
      app.webViews.staticTexts[marker].waitForExistence(timeout: 30),
      "Expected tapping a preset server to load it (marker \(marker)).")
    XCTAssertTrue(
      app.buttons["Switch server"].waitForExistence(timeout: 10),
      "A page that only reports its theme must leave a way back to server selection.")
  }
}
