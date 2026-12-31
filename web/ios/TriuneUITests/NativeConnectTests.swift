import XCTest

@MainActor
final class NativeConnectTests: XCTestCase {
  func testChooseServerBeforeConnecting() {
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    let address = "https://workspace.example.com/team"
    app.launchArguments += [
      "--triune-reset-state", "-FASTLANE_SNAPSHOT", "--triune-server-url", address,
    ]
    app.launch()
    let field = app.textFields["server-url-field"]
    XCTAssertTrue(field.waitForExistence(timeout: 10))
    XCTAssertEqual(field.value as? String, address)
    XCTAssertFalse(app.webViews.firstMatch.exists)
    let preview = XCTAttachment(screenshot: app.screenshot())
    preview.name = "native-connect"
    preview.lifetime = .keepAlways
    add(preview)
  }

  func testCorrectInvalidPrefillAndSubmitFromKeyboard() throws {
    let server = try MockHTTPServer { _, _ in
      (200, ["content-type": "text/html"], Data("<p>CONNECTED_AFTER_EDIT</p>".utf8))
    }
    defer { withExtendedLifetime(server) {} }
    let address = "http://localhost:\(server.port)"
    let invalid = address + "?x"
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += ["--triune-reset-state", "--triune-server-url", invalid]
    app.launch()

    let field = app.textFields["server-url-field"]
    XCTAssertTrue(field.waitForExistence(timeout: 10))
    XCTAssertEqual(field.value as? String, invalid)
    let connect = app.buttons["connect-button"]
    connect.tap()
    XCTAssertTrue(app.staticTexts["connection-error"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.webViews.firstMatch.exists)
    XCTAssertEqual(field.value as? String, invalid)
    XCTAssertTrue(field.isEnabled)
    XCTAssertTrue(connect.isEnabled)

    field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 2))
    XCTAssertEqual(field.value as? String, address)
    field.typeText("\n")
    XCTAssertTrue(app.webViews.staticTexts["CONNECTED_AFTER_EDIT"].waitForExistence(timeout: 15))
  }
}
