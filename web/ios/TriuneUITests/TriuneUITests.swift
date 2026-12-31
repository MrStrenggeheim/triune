// Modified for Triune.
import XCTest

@MainActor
final class TriuneUITests: XCTestCase {
  override func setUpWithError() throws {
    continueAfterFailure = false
  }

  func testLocalServerSnapshot() throws {
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    setupSnapshot(app)
    let serverURL = try XCTUnwrap(
      ScreenshotConfiguration.serverURL(from: app),
      "Pass --triune-server-url or TRIUNE_SCREENSHOT_APP_URL for screenshot tests."
    )
    guard let url = URL(string: serverURL), let port = url.port, port != 6767,
      serverURL == "http://127.0.0.1:\(port)"
    else { return XCTFail("Snapshots require the local synthetic demo.") }
    app.launchArguments += [
      "--triune-reset-state",
      "--triune-server-url",
      serverURL,
    ]
    app.launchEnvironment["TRIUNE_SCREENSHOT_APP_URL"] = serverURL
    app.launch()

    XCTAssertTrue(
      app.staticTexts["Server URL"].waitForExistence(timeout: 15),
      "Expected Triune to show the server selection screen before connecting."
    )
    snapshot("01-home", timeWaitingForIdle: 2)

    connectFromSetupIfNeeded(app, serverURL: serverURL)
    XCTAssertTrue(
      app.webViews.firstMatch.waitForExistence(timeout: 90),
      "Expected Triune to connect to \(serverURL) before taking screenshots."
    )

    let permission = app.webViews.staticTexts["Allow demo chat?"].firstMatch
    guard permission.waitForExistence(timeout: 30) else {
      return XCTFail("Expected the store permission prompt for the local demo.")
    }
    snapshot("02-permission", timeWaitingForIdle: 2)
    app.webViews.buttons["Allow for this launch"].firstMatch.tap()

    let welcome = app.descendants(matching: .any).matching(
      NSPredicate(
        format: "label CONTAINS[c] %@ OR value CONTAINS[c] %@",
        "Synthetic chat with scripted replies only", "Synthetic chat with scripted replies only")
    ).firstMatch
    guard welcome.waitForExistence(timeout: 30) else {
      return XCTFail("Expected the synthetic demo conversation.")
    }
    snapshot("03-connected", timeWaitingForIdle: 5)
  }

  func testCompiledClientRoundTrip() async throws {
    // Only verify-native.sh --client supplies a port from its disposable loopback server.
    guard let raw = ProcessInfo.processInfo.environment["TRIUNE_CLIENT_PORT"] else {
      return XCTFail("Run verify-native.sh --client to start the synthetic demo.")
    }
    guard let server = compiledClientServer(port: raw) else { return XCTFail("Invalid demo port") }
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += [
      "--triune-reset-state", "--triune-server-url", server, "-FASTLANE_SNAPSHOT", "YES",
    ]
    app.launchEnvironment["TRIUNE_SCREENSHOT_APP_URL"] = server
    app.launch()
    // XCTest can stop the test inside a tap or typeText, before the next assertion.
    addTeardownBlock { @MainActor () async in
      let attachment = XCTAttachment(screenshot: app.screenshot())
      attachment.name = "native-client"
      attachment.lifetime = .keepAlways
      self.add(attachment)
    }

    let address = app.textFields["server-url-field"]
    let connect = app.buttons["connect-button"]
    guard address.waitForExistence(timeout: 15), address.value as? String == server,
      readyToTap(connect)
    else { return XCTFail("Connect did not offer the synthetic server.") }
    connect.tap()

    // WebKit headings and UIKit transcript text can expose either a label or a value.
    func text(_ phrase: String, in scope: XCUIElementQuery) -> XCUIElement {
      scope.descendants(matching: .any).matching(
        NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", phrase, phrase)
      ).firstMatch
    }
    let web = app.webViews
    let consent = text("Allow demo chat?", in: web)
    let guest = text("Demo guest", in: web)
    let allow = web.buttons.matching(identifier: "Allow for this launch").firstMatch
    let retry = web.buttons.matching(identifier: "Try again").firstMatch
    let title = app.buttons["workspace-views"]
    guard web.firstMatch.waitForExistence(timeout: 30),
      consent.waitForExistence(timeout: 60), guest.waitForExistence(timeout: 10),
      readyToTap(allow), !title.exists
    else {
      let error = app.staticTexts["connection-error"].exists
      return XCTFail(
        "Consent unavailable. Web \(web.firstMatch.exists), prompt \(consent.exists), "
          + "guest \(guest.exists), allow \(allow.exists), retry \(retry.exists), "
          + "setup \(address.exists), error \(error), alert \(app.alerts.firstMatch.exists), "
          + "toolbar \(title.exists).")
    }
    allow.tap()
    guard consent.waitForNonExistence(timeout: 30), allow.waitForNonExistence(timeout: 10) else {
      return XCTFail(
        "Consent still visible. Prompt \(consent.exists), allow \(allow.exists), "
          + "enabled \(allow.exists && allow.isEnabled), retry \(retry.exists).")
    }

    let cells = app.collectionViews.cells
    let welcome = text("Synthetic chat", in: cells)
    let webWelcome = text("Synthetic chat", in: web)
    // The fallback textarea and native editor share a label. Require a single native pair.
    let editors = app.textViews.matching(identifier: "Message the agent")
    let sends = app.buttons.matching(identifier: "Send")
    let editor = editors.element
    let send = sends.element
    let webEditor = web.textViews.matching(identifier: "Message the agent").firstMatch
    let webSend = web.buttons.matching(identifier: "Send").firstMatch
    guard welcome.waitForExistence(timeout: 30),
      webSend.waitForNonExistence(timeout: 10), webEditor.waitForNonExistence(timeout: 10),
      readyToTap(editor), editors.count == 1, send.waitForExistence(timeout: 10), sends.count == 1
    else {
      return XCTFail(
        "Native chat unavailable. Toolbar \(title.exists), editors \(editors.count), "
          + "cells \(cells.firstMatch.exists), welcome \(welcome.exists), "
          + "web welcome \(webWelcome.exists), web editor \(webEditor.exists), "
          + "web send \(webSend.exists), Send buttons \(sends.count), "
          + "retry \(retry.exists), consent \(consent.exists).")
    }

    let prompt = "tip"
    let submitted = cells.containing(
      NSPredicate(format: "label == %@ OR value == %@", prompt, prompt))
    let reply = text("Fold both wings", in: cells)
    guard !submitted.firstMatch.exists, !reply.exists, (editor.value as? String ?? "").isEmpty,
      !send.isEnabled
    else { return XCTFail("Expected a fresh chat and an empty native draft.") }

    let keyboard = app.keyboards.firstMatch
    let initialEditor = editor.frame
    let initialSend = send.frame
    guard !keyboard.exists, !initialEditor.isEmpty, !initialSend.isEmpty,
      initialEditor.midY < initialSend.midY, editor.isHittable
    else {
      return XCTFail(
        "Before tap. Keyboard \(keyboard.exists), editor \(initialEditor), Send \(initialSend).")
    }

    func composerFailure(_ stage: String) -> String {
      func frame(_ element: XCUIElement) -> String {
        element.exists ? String(describing: element.frame) : "absent"
      }
      let hasKeys = keyboard.exists && keyboard.keys.firstMatch.exists
      return "After \(stage). Keyboard \(frame(keyboard)), keys \(hasKeys), "
        + "editor \(initialEditor) → \(frame(editor)), Send \(initialSend) → \(frame(send)), "
        + "web editor \(webEditor.exists), web send \(webSend.exists)."
    }

    print("Before tap. Editor \(initialEditor), Send \(initialSend).")
    editor.tap()
    guard
      try await composerSettled(
        editor, send: send, above: keyboard, initialEditor: initialEditor)
    else {
      return XCTFail(composerFailure("editor tap"))
    }
    // Send keystrokes to the first responder without re-tapping the moving editor.
    app.typeText(prompt)
    guard
      try await composerSettled(
        editor, send: send, above: keyboard, initialEditor: initialEditor),
      readyToTap(send), !webSend.exists, !webEditor.exists, editor.value as? String == prompt
    else {
      return XCTFail(composerFailure("typing") + " Send enabled \(send.exists && send.isEnabled).")
    }
    send.tap()
    guard submitted.firstMatch.waitForExistence(timeout: 15),
      reply.waitForExistence(timeout: 30),
      reply.wait(for: \.isHittable, toEqual: true, timeout: 10),
      submitted.count == 1, editor.exists, (editor.value as? String ?? "").isEmpty,
      !webEditor.exists, !webSend.exists, !consent.exists
    else {
      return XCTFail(
        "Delivery incomplete. Submitted once \(submitted.count == 1), reply \(reply.exists), "
          + "editor \(editor.exists), web editor \(webEditor.exists), web send \(webSend.exists), "
          + "consent \(consent.exists), retry \(retry.exists).")
    }

    // Check the compact bar after delivery so a layout failure cannot mask a failed send.
    guard readyToTap(title), title.label == "Scripted demo · Paper planes" else {
      return XCTFail("Expected the tappable Views title with its full accessible name.")
    }
    let titleFrame = title.frame
    let bar = app.navigationBars.containing(.button, identifier: "workspace-views")
    let neighbors = bar.buttons.allElementsBoundByIndex
      .filter { $0.identifier != "workspace-views" }
      .map(\.frame)
      .filter { !$0.isEmpty && $0.minY < titleFrame.maxY && $0.maxY > titleFrame.minY }
    XCTAssertTrue(
      !titleFrame.isEmpty && neighbors.contains { $0.maxX <= titleFrame.minX }
        && neighbors.contains { $0.minX >= titleFrame.maxX }
        && neighbors.allSatisfy { $0.maxX <= titleFrame.minX || $0.minX >= titleFrame.maxX },
      "Expected space between navigation buttons for title \(titleFrame). Buttons \(neighbors).")
  }

  private func compiledClientServer(port raw: String) -> String? {
    #if targetEnvironment(simulator)
      guard let port = UInt16(raw), port > 0, port != 6767, String(port) == raw
      else { return nil }
      return "http://127.0.0.1:\(port)"
    #else
      return nil
    #endif
  }

  private func readyToTap(_ element: XCUIElement) -> Bool {
    element.waitForExistence(timeout: 10)
      && element.wait(for: \.isEnabled, toEqual: true, timeout: 10)
      && element.wait(for: \.isHittable, toEqual: true, timeout: 10)
  }

  private func composerSettled(
    _ editor: XCUIElement, send: XCUIElement, above keyboard: XCUIElement, initialEditor: CGRect
  ) async throws -> Bool {
    guard keyboard.waitForExistence(timeout: 10) else { return false }
    // As in NativeWorkspaceUITests, wait for two matching layouts before asking for hit points.
    let deadline = ContinuousClock.now + .seconds(10)
    var previous: [CGRect] = []
    repeat {
      if keyboard.exists && editor.exists && send.exists {
        let keys = keyboard.frame
        let text = editor.frame
        let button = send.frame
        let frames = [keys, text, button]
        if frames == previous, !frames.contains(where: \.isEmpty),
          !keys.intersection(initialEditor).isEmpty, text.minY < initialEditor.minY,
          text.midY < button.midY,
          max(text.maxY, button.maxY) <= keys.minY, keyboard.keys.firstMatch.exists
        {
          print("Software keyboard \(keys), editor \(text), Send \(button).")
          return editor.isHittable
        }
        previous = frames
      } else {
        previous = []
      }
      try await Task.sleep(for: .milliseconds(100))
    } while ContinuousClock.now < deadline
    return false
  }

  // MARK: - Deep links (F-CR-6 end-to-end)

  /// Launch the app with a deep link routed through the REAL handler via the
  /// DEBUG-only `--triune-open-url` launch argument (see `AppRootView`). The
  /// argument drives the same `handleDeepLink`/`DeepLink.parse` path that
  /// `.onOpenURL` would. This is the CI-friendly delivery: XCUITest can't
  /// reliably hand a custom-scheme URL to the app under test on this toolchain
  /// (`XCUIApplication.open` drops custom schemes), so a launch argument is the
  /// deterministic seam — no simulator URL routing, no Safari handoff flakiness.
  ///
  /// `--triune-reset-state` (also DEBUG-only) wipes persisted server
  /// state so each test starts with NO known/recent server — otherwise a
  /// prior test's saved `localhost:8000` would make a deep link to the same
  /// host route in-place (no consent alert), making the tests order-dependent.
  private func launchApp(openURL link: String) -> XCUIApplication {
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += ["--triune-open-url", link, "--triune-reset-state"]
    app.launch()
    return app
  }

  /// A valid `triune://` deep link to a server the user has never connected
  /// to (a cold-started test app has no recents) must surface the consent
  /// alert — the one surface a page-click can't forge — proving the link made
  /// it through `DeepLink.parse` and reached `handleDeepLink`.
  func testValidDeepLinkShowsConsent() throws {
    // A real 32-char-hex conversation id — the canonical form the API emits.
    let app = launchApp(
      openURL: "triune://localhost:8000/c/e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9")

    let alert = app.alerts["Open this Triune link?"]
    XCTAssertTrue(
      alert.waitForExistence(timeout: 10),
      "A valid deep link to an unknown server should show the consent alert."
    )
    XCTAssertTrue(alert.buttons["Open"].exists, "Consent alert should offer Open.")
    XCTAssertTrue(alert.buttons["Cancel"].exists, "Consent alert should offer Cancel.")
    alert.buttons["Cancel"].tap()
  }

  /// A deep link that smuggles a query past the "/c/<id> only" shape via a
  /// percent-encoded `?` (`%3F`) must be REJECTED: `DeepLink.parse` returns nil,
  /// `handleDeepLink` returns early, and NO consent alert appears. Before the
  /// grammar fix the decoded `?` rode inside the id and the link was accepted.
  func testSmuggledQueryDeepLinkIsRejected() throws {
    // `%3F` decodes to a literal `?` in URL.path — the smuggling vector from
    // F-CR-6. The id grammar (hex only) rejects the `?`, so no alert.
    let app = launchApp(
      openURL:
        "triune://localhost:8000/c/e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9%3Fview=terminal")
    // Sanity: the app reached a responsive state where a VALID link would have
    // shown the alert — so the alert's absence means the link was rejected, not
    // that delivery silently failed.
    assertAppReachedSetup(app)

    let alert = app.alerts["Open this Triune link?"]
    XCTAssertFalse(
      alert.waitForExistence(timeout: 6),
      "A deep link with a smuggled query (encoded `?`) must be rejected — no consent alert."
    )
  }

  /// A deep link with a smuggled fragment (`%23` → `#`) is likewise rejected.
  func testSmuggledFragmentDeepLinkIsRejected() throws {
    let app = launchApp(
      openURL: "triune://localhost:8000/c/e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9%23evil")
    assertAppReachedSetup(app)

    let alert = app.alerts["Open this Triune link?"]
    XCTAssertFalse(
      alert.waitForExistence(timeout: 6),
      "A deep link with a smuggled fragment (encoded `#`) must be rejected — no consent alert."
    )
  }

  /// A deep link whose id isn't a canonical conversation id (e.g. a short
  /// stub like `conv_abc`) is still ACCEPTED: the validator is a denylist, not
  /// a grammar — it rejects only smuggled structure, and leaves id-format
  /// validity to the SPA's own router. So a benign non-canonical id reaches
  /// `handleDeepLink` and (for an unknown server) shows the consent alert.
  func testBenignNonCanonicalIdIsAccepted() throws {
    // `conv_abc` isn't a real server id, but it smuggles no structure, so the
    // parser forwards it — the SPA decides validity. Expect the consent alert
    // (unknown server), proving the link was ACCEPTED.
    let app = launchApp(openURL: "triune://localhost:8000/c/conv_abc")

    let alert = app.alerts["Open this Triune link?"]
    XCTAssertTrue(
      alert.waitForExistence(timeout: 10),
      "A deep link with a benign (non-smuggling) id should be accepted and show the consent alert."
    )
    alert.buttons["Cancel"].tap()
  }

  /// A deep link with an encoded `..` (`%2e%2e`) — a path-traversal-shaped id —
  /// is rejected by the grammar (no `.` in a conversation id).
  func testEncodedDotDotDeepLinkIsRejected() throws {
    let app = launchApp(openURL: "triune://localhost:8000/c/%2e%2e")
    assertAppReachedSetup(app)

    let alert = app.alerts["Open this Triune link?"]
    XCTAssertFalse(
      alert.waitForExistence(timeout: 6),
      "A deep link with an encoded `..` must be rejected — no consent alert."
    )
  }

  /// A deep link with a control character (`%00` NUL) in the id is rejected.
  func testControlCharDeepLinkIsRejected() throws {
    let app = launchApp(
      openURL: "triune://localhost:8000/c/e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9%00x")
    assertAppReachedSetup(app)

    let alert = app.alerts["Open this Triune link?"]
    XCTAssertFalse(
      alert.waitForExistence(timeout: 6),
      "A deep link with a control character in the id must be rejected — no consent alert."
    )
  }

  /// Sanity for the rejection tests: assert the app launched and is showing the
  /// setup page (or is otherwise responsive), so a VALID link would have had the
  /// chance to surface the consent alert. Without this, a rejection test could
  /// falsely pass if the launch-argument seam silently failed to fire.
  private func assertAppReachedSetup(_ app: XCUIApplication) {
    // Either the setup page's "Server URL" label is visible, OR — if the seam
    // routed a link that the app is processing — the app is at least responsive
    // (not crashed). The setup page is the expected landing for a reset-state
    // launch, so require it.
    XCTAssertTrue(
      app.staticTexts["Server URL"].waitForExistence(timeout: 15),
      "App should reach the setup page for a reset-state launch (delivery sanity check)."
    )
  }

  private func connectFromSetupIfNeeded(_ app: XCUIApplication, serverURL: String) {
    let setupLabel = app.staticTexts["Server URL"]
    guard setupLabel.waitForExistence(timeout: 5) else { return }

    let textField = app.textFields["server-url-field"]
    if textField.waitForExistence(timeout: 2),
      (textField.value as? String)?.contains(serverURL) != true
    {
      textField.tap()
      textField.press(forDuration: 0.8)
      if app.menuItems["Select All"].waitForExistence(timeout: 1) {
        app.menuItems["Select All"].tap()
      }
      textField.typeText(serverURL)
    }

    let connectButton = app.buttons["connect-button"]
    guard connectButton.waitForExistence(timeout: 2), connectButton.isEnabled else { return }
    connectButton.tap()

    let setupDismissed = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "exists == false"),
      object: setupLabel
    )
    _ = XCTWaiter.wait(for: [setupDismissed], timeout: 20)
  }
}

private enum ScreenshotConfiguration {
  @MainActor static func serverURL(from app: XCUIApplication) -> String? {
    ProcessInfo.processInfo.environment["TRIUNE_SCREENSHOT_APP_URL"]?.nonEmpty
      ?? app.launchArguments.triuneServerURL
      ?? fastlaneLaunchArguments().triuneServerURL
  }

  private static func fastlaneLaunchArguments() -> [String] {
    guard let cacheDirectory else { return [] }

    let path = cacheDirectory.appendingPathComponent("snapshot-launch_arguments.txt")
    guard let contents = try? String(contentsOf: path, encoding: .utf8) else {
      return []
    }
    return contents.triuneShellTokens
  }

  private static var cacheDirectory: URL? {
    let cachePath = "Library/Caches/tools.fastlane"
    #if os(OSX)
      return URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(cachePath)
    #elseif arch(i386) || arch(x86_64) || arch(arm64)
      guard let simulatorHostHome = ProcessInfo.processInfo.environment["SIMULATOR_HOST_HOME"]
      else {
        return nil
      }
      return URL(fileURLWithPath: simulatorHostHome).appendingPathComponent(cachePath)
    #else
      return nil
    #endif
  }
}

extension [String] {
  fileprivate var triuneServerURL: String? {
    triuneArgumentValue(after: "--triune-server-url")
      ?? compactMap { argument -> String? in
        guard argument.hasPrefix("--triune-server-url=") else { return nil }
        return String(argument.dropFirst("--triune-server-url=".count)).nonEmpty
      }.first
  }

  fileprivate func triuneArgumentValue(after argumentName: String) -> String? {
    guard let index = firstIndex(of: argumentName) else { return nil }
    let valueIndex = self.index(after: index)
    guard indices.contains(valueIndex) else { return nil }

    let value = self[valueIndex].trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : value
  }
}

extension String {
  fileprivate var nonEmpty: String? {
    let value = trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : value
  }

  fileprivate var triuneShellTokens: [String] {
    guard
      let regex = try? NSRegularExpression(pattern: "(\\\".+?\\\"|'[^']+?'|\\S+)", options: [])
    else {
      return split(whereSeparator: \.isWhitespace).map(String.init)
    }

    let range = NSRange(location: 0, length: (self as NSString).length)
    return regex.matches(in: self, options: [], range: range).map { match in
      let token = (self as NSString).substring(with: match.range)
      if token.count >= 2,
        (token.hasPrefix("\"") && token.hasSuffix("\""))
          || (token.hasPrefix("'") && token.hasSuffix("'"))
      {
        return String(token.dropFirst().dropLast())
      }
      return token
    }
  }
}
