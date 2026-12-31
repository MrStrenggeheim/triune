// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@MainActor
final class NativeWorkspaceUITests: XCTestCase {
  private struct WorkspaceFailure: Error, CustomStringConvertible {
    let description: String
  }

  private func openReleaseChat(captureChats: Bool = false) throws -> XCUIApplication {
    continueAfterFailure = false
    let page = Data(workspacePage.utf8)
    let server = try MockHTTPServer { _, path in
      guard path == "/" else { return (404, [:], Data()) }
      return (200, ["content-type": "text/html; charset=utf-8"], page)
    }
    addTeardownBlock { withExtendedLifetime(server) {} }
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += [
      "--triune-reset-state", "--triune-server-url", "http://localhost:\(server.port)",
    ]
    app.launch()

    guard app.buttons["workspace-usage"].waitForExistence(timeout: 20) else {
      if captureChats { capture("native-diagnostic") }
      throw WorkspaceFailure(description: "The native toolbar did not accept the workspace.")
    }
    let chat = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Release checklist"))
      .firstMatch
    if !chat.exists || !chat.isHittable {
      // The leading system control is Back in compact width and Show Sidebar on iPad.
      let leading = try XCTUnwrap(
        app.navigationBars.buttons.allElementsBoundByIndex.filter(\.isHittable)
          .min { $0.frame.minX < $1.frame.minX })
      leading.tap()
    }
    XCTAssertTrue(chat.wait(for: \.isHittable, toEqual: true, timeout: 10))
    XCTAssertTrue(app.buttons["New chat"].exists)
    if captureChats { capture("native-chats") }
    chat.tap()

    let editor = app.textViews["Message the agent"]
    XCTAssertTrue(editor.wait(for: \.isHittable, toEqual: true, timeout: 10))
    XCTAssertEqual(editor.value as? String, "Review the release notes.")
    XCTAssertTrue(message("Check the saved draft", in: app).waitForExistence(timeout: 5))
    return app
  }

  func testChooseChatModelSendAndReviewEdit() async throws {
    let app = try openReleaseChat(captureChats: true)
    let editor = app.textViews["Message the agent"]
    let model = app.buttons["Codex · High"]
    XCTAssertTrue(model.wait(for: \.isHittable, toEqual: true, timeout: 5))
    capture("native-chat")
    app.buttons["workspace-views"].tap()
    let views = app.navigationBars["Views"]
    XCTAssertTrue(views.waitForExistence(timeout: 5))
    XCTAssertTrue(
      app.staticTexts["release-notes.md"].exists || app.buttons["release-notes.md"].exists)
    capture("native-views")
    views.buttons["Done"].tap()
    XCTAssertTrue(views.waitForNonExistence(timeout: 5))
    XCTAssertEqual(editor.value as? String, "Review the release notes.")
    model.tap()

    let mini = app.buttons["GPT-5.4 mini"]
    XCTAssertTrue(mini.wait(for: \.isHittable, toEqual: true, timeout: 10))
    XCTAssertTrue(app.buttons["GPT-5.4"].isSelected)
    XCTAssertTrue(app.buttons["High"].isSelected)
    capture("native-model")
    mini.tap()
    app.buttons["Medium"].tap()
    XCTAssertTrue(mini.isSelected)
    XCTAssertTrue(app.buttons["Medium"].isSelected)
    app.buttons["Apply"].tap()
    guard mini.waitForNonExistence(timeout: 5),
      app.buttons["Codex · Medium"].wait(for: \.isHittable, toEqual: true, timeout: 5)
    else { throw WorkspaceFailure(description: "The model sheet did not apply the new pair.") }

    let send = app.buttons["Send"]
    let keyboard = app.keyboards.firstMatch
    guard editor.wait(for: \.isHittable, toEqual: true, timeout: 5),
      editor.value as? String == "Review the release notes."
    else { throw WorkspaceFailure(description: "Expected the saved draft after Apply.") }
    guard !keyboard.exists, send.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
      throw WorkspaceFailure(description: "Expected a hidden keyboard and reachable Send.")
    }
    let initialEditor = editor.frame
    let initialSend = send.frame
    guard !initialEditor.isEmpty, !initialSend.isEmpty, initialEditor.midY < initialSend.midY else {
      throw WorkspaceFailure(
        description: "Invalid initial layout. Editor \(initialEditor), Send \(initialSend).")
    }
    print("Before tap. Editor \(initialEditor), Send \(initialSend).")
    editor.tap()
    try await waitForComposer(
      editor, send: send, above: keyboard, initialEditor: initialEditor, captureDiagnostic: true)

    func checkDraft(_ expected: String) throws {
      guard editor.value as? String == expected else {
        throw WorkspaceFailure(description: "The editor did not retain the expected draft.")
      }
      guard send.wait(for: \.isEnabled, toEqual: true, timeout: 5) else {
        throw WorkspaceFailure(description: "Send stayed disabled after editing the draft.")
      }
    }

    // Select the single paragraph after focus moves the composer above the keyboard.
    // Type through the first responder so XCTest doesn't retain the pre-keyboard frame.
    editor.tap(withNumberOfTaps: 3, numberOfTouches: 1)
    let replacement = "Review the release notes. Check iOS 27"
    app.typeText(replacement)
    try checkDraft(replacement)

    // The draft echo must preserve the caret for the next correction without a refocus.
    app.typeText(XCUIKeyboardKey.delete.rawValue + "6.")
    let sent = "Review the release notes. Check iOS 26."
    try checkDraft(sent)
    try await waitForComposer(editor, send: send, above: keyboard, initialEditor: initialEditor)
    send.tap()

    let review = app.navigationBars["Review request"]
    let receipt = app.staticTexts["Approval confirmed"]
    let close = review.buttons["Close"]
    XCTAssertTrue(close.wait(for: \.isHittable, toEqual: true, timeout: 10))
    close.tap()
    XCTAssertTrue(review.waitForNonExistence(timeout: 5))
    let pending = app.buttons["Review pending edit"]
    XCTAssertTrue(pending.wait(for: \.isHittable, toEqual: true, timeout: 10))
    XCTAssertFalse(receipt.exists)
    pending.tap()

    XCTAssertTrue(review.waitForExistence(timeout: 10))
    let request = app.staticTexts.matching(
      NSPredicate(format: "label CONTAINS %@", "Allow a file edit?")
    ).firstMatch
    XCTAssertTrue(request.waitForExistence(timeout: 5))
    let file = "release-notes.md"
    let target = app.descendants(matching: .any).matching(
      NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", file, file)
    ).firstMatch
    XCTAssertTrue(target.waitForExistence(timeout: 5))
    let allow = app.buttons["Allow once"]
    if !allow.exists || !allow.isHittable { review.swipeUp() }
    if !allow.exists || !allow.isHittable { request.swipeUp() }
    capture("native-approval")
    XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 5))
    XCTAssertTrue(allow.isEnabled)
    XCTAssertTrue(app.buttons["Decline"].isEnabled)
    allow.tap()
    XCTAssertTrue(review.waitForNonExistence(timeout: 5))
    XCTAssertTrue(receipt.waitForExistence(timeout: 10))
    XCTAssertFalse(pending.exists)
    let submitted = app.collectionViews.cells.containing(
      NSPredicate(format: "label == %@ OR value == %@", sent, sent)
    )
    XCTAssertTrue(submitted.firstMatch.waitForExistence(timeout: 5))
    XCTAssertEqual(submitted.count, 1)
    XCTAssertTrue(editor.exists)
    XCTAssertTrue((editor.value as? String ?? "").isEmpty)
    XCTAssertFalse(send.isEnabled)
    capture("native-receipt")
  }

  private func waitForComposer(
    _ editor: XCUIElement, send: XCUIElement, above keyboard: XCUIElement, initialEditor: CGRect,
    captureDiagnostic: Bool = false
  ) async throws {
    // XCTest can fail the test just asking for a hit point under a moving keyboard.
    // Wait for two matching layouts, including the draft's height after wrapping.
    let deadline = ContinuousClock.now + .seconds(15)
    var previous: [CGRect] = []
    var sawKeyboard = false
    repeat {
      let visible = keyboard.exists
      sawKeyboard = sawKeyboard || visible
      if visible && editor.exists && send.exists {
        let keys = keyboard.frame
        let text = editor.frame
        let button = send.frame
        let frames = [keys, text, button]
        if frames != previous {
          print("Keyboard \(keys), editor \(initialEditor) → \(text), Send \(button)")
        }
        if frames == previous, !frames.contains(where: \.isEmpty),
          !keys.intersection(initialEditor).isEmpty, text.minY < initialEditor.minY,
          text.midY < button.midY,
          max(text.maxY, button.maxY) <= keys.minY, keyboard.keys.firstMatch.exists
        {
          if captureDiagnostic { capture("native-diagnostic") }
          guard editor.isHittable, send.isEnabled, send.isHittable else {
            throw WorkspaceFailure(
              description: "Editor or Send unavailable above the keyboard. Frames \(frames).")
          }
          return
        }
        previous = frames
      } else {
        previous = []
      }
      try await Task.sleep(for: .milliseconds(100))
    } while ContinuousClock.now < deadline
    if captureDiagnostic { capture("native-diagnostic") }
    // An assertion alone can return to the async caller and start another gesture.
    throw WorkspaceFailure(
      description: "Expected the composer above visible keys. Keyboard seen \(sawKeyboard), "
        + "initial editor \(initialEditor), keyboard/editor/Send \(previous).")
  }

  func testChangeListDensityAndReturnToDraft() throws {
    let app = try openReleaseChat()
    let settings = app.navigationBars["Settings"]
    let close = settings.buttons["Close"]
    let editor = app.textViews["Message the agent"]

    // A Form can expose the picker's title as a separate, noninteractive static text.
    func controls(_ roles: XCUIElement.ElementType...) -> XCUIElementQuery {
      app.descendants(matching: .any).matching(
        NSPredicate(format: "elementType IN %@", roles.map(\.rawValue) as NSArray))
    }

    func densityPicker(showing choice: String) -> XCUIElement {
      controls(.popUpButton, .button).matching(identifier: "settings-density").matching(
        NSPredicate(format: "label CONTAINS %@ OR value == %@", choice, choice)
      ).firstMatch
    }

    func openSettings() throws {
      let more = app.navigationBars.buttons["More"]
      XCTAssertTrue(more.wait(for: \.isHittable, toEqual: true, timeout: 5))
      more.tap()
      // The iPad sidebar can also contain a Settings button behind the menu.
      let items = app.descendants(matching: .any).matching(identifier: "Settings")
      XCTAssertTrue(items.firstMatch.waitForExistence(timeout: 5))
      try XCTUnwrap(items.allElementsBoundByIndex.first(where: \.isHittable)).tap()
      XCTAssertTrue(close.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    func closeSettingsAndCheckDraft() {
      close.tap()
      XCTAssertTrue(settings.waitForNonExistence(timeout: 5))
      XCTAssertTrue(editor.wait(for: \.isHittable, toEqual: true, timeout: 5))
      XCTAssertEqual(editor.value as? String, "Review the release notes.")
    }

    try openSettings()
    capture("native-settings")
    let density = densityPicker(showing: "Compact")
    XCTAssertTrue(density.wait(for: \.isHittable, toEqual: true, timeout: 5))
    density.tap()
    // System menus can expose the option's title without its SwiftUI identifier.
    let comfortable = controls(.menuItem, .button).matching(
      NSPredicate(
        format: "identifier == %@ OR label == %@", "settings-density-comfortable", "Comfortable")
    ).firstMatch
    XCTAssertTrue(comfortable.wait(for: \.isHittable, toEqual: true, timeout: 5))
    comfortable.tap()
    XCTAssertTrue(close.wait(for: \.isHittable, toEqual: true, timeout: 5))
    XCTAssertTrue(close.wait(for: \.isEnabled, toEqual: true, timeout: 5))
    closeSettingsAndCheckDraft()

    try openSettings()
    XCTAssertTrue(
      densityPicker(showing: "Comfortable").wait(for: \.isHittable, toEqual: true, timeout: 5))
    XCTAssertTrue(app.buttons["Open full settings"].isEnabled)
    closeSettingsAndCheckDraft()
  }

  func testReplyToSelectedMessageText() throws {
    let app = try openReleaseChat()
    let answer = message("Check the saved draft", in: app)
    XCTAssertTrue(answer.wait(for: \.isHittable, toEqual: true, timeout: 5))
    let source = (answer.value as? String) ?? answer.label
    answer.press(forDuration: 1)
    let menu = app.descendants(matching: .any)
    let reply = menu.matching(identifier: "Reply").firstMatch
    XCTAssertTrue(reply.wait(for: \.isHittable, toEqual: true, timeout: 5))
    XCTAssertTrue(menu.matching(identifier: "Copy").firstMatch.isHittable)
    capture("native-selection")
    reply.tap()

    // A quoted draft belongs to the web composer. Only plain text uses the native editor.
    XCTAssertTrue(app.textViews["Message the agent"].waitForNonExistence(timeout: 5))
    let draft = "Review the release notes."
    XCTAssertTrue(app.webViews.staticTexts[draft].waitForExistence(timeout: 5))
    let quote = app.webViews.staticTexts.matching(NSPredicate(format: "label != %@", draft))
      .firstMatch
    XCTAssertTrue(quote.waitForExistence(timeout: 5))
    XCTAssertFalse(quote.label.isEmpty)
    XCTAssertTrue(source.contains(quote.label))
  }

  func testSplitFileBelowChatInPortrait() throws {
    let device = XCUIDevice.shared
    let original = device.orientation
    device.orientation = .portrait
    defer { if original.isLandscape { device.orientation = original } }
    let app = try openReleaseChat()
    XCTAssertGreaterThan(app.frame.height, app.frame.width)
    let editor = app.textViews["Message the agent"]
    let title = app.buttons["workspace-views"]
    let views = app.navigationBars["Views"]
    let file = app.webViews.staticTexts["Verify the phone layout before publishing."]
    XCTAssertFalse(file.exists)
    title.tap()
    let actions = app.buttons["Actions for release-notes.md"]
    XCTAssertTrue(actions.wait(for: \.isHittable, toEqual: true, timeout: 5))
    actions.tap()
    let split = app.descendants(matching: .any).matching(identifier: "Split down").firstMatch
    XCTAssertTrue(split.wait(for: \.isHittable, toEqual: true, timeout: 5))
    split.tap()
    XCTAssertTrue(views.waitForNonExistence(timeout: 5))
    XCTAssertTrue(file.wait(for: \.isHittable, toEqual: true, timeout: 5))
    let answer = message("Check the saved draft", in: app)
    XCTAssertTrue(answer.isHittable)
    XCTAssertTrue(editor.isHittable)
    XCTAssertEqual(editor.value as? String, "Review the release notes.")
    XCTAssertLessThan(answer.frame.maxY, editor.frame.minY)
    XCTAssertLessThan(editor.frame.maxY, file.frame.minY)
    capture("native-split")

    title.tap()
    let single = app.buttons["Single panel"]
    XCTAssertTrue(views.waitForExistence(timeout: 5))
    if !single.exists || !single.isHittable { views.swipeUp() }
    XCTAssertTrue(single.wait(for: \.isHittable, toEqual: true, timeout: 5))
    single.tap()
    XCTAssertTrue(views.waitForNonExistence(timeout: 5))
    XCTAssertTrue(file.waitForNonExistence(timeout: 5))
    XCTAssertTrue(editor.wait(for: \.isHittable, toEqual: true, timeout: 5))
    XCTAssertEqual(editor.value as? String, "Review the release notes.")
  }

  private func message(_ text: String, in app: XCUIApplication) -> XCUIElement {
    app.collectionViews.cells.descendants(matching: .any).matching(
      NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", text, text)
    ).firstMatch
  }

  private func capture(_ name: String) {
    let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }
}

// The synthetic page owns the document and quoted draft. iOS renders the workspace controls.
private let workspacePage = #"""
  <!doctype html>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <style>
    article, section {
      position: fixed; inset: auto 0 0; overflow: auto; padding: 1em;
      border-top: 1px solid GrayText; font: -apple-system-body;
    }
  </style>
  <body>
  <article hidden>
    <small>release-notes.md</small>
    <h2>Release notes</h2>
    <p>Verify the phone layout before publishing.</p>
    <ul><li>Check saved drafts</li><li>Test Split down</li><li>Review installation notes</li></ul>
  </article>
  <section hidden><blockquote></blockquote><p></p></section>
  <script>
    const bridge = window.triuneNative;
    if (bridge.kind !== "ios" || bridge.workspaceVersion !== 1) throw Error("Expected iOS workspace v1");
    const newID = () => crypto.getRandomValues(new Uint32Array(4)).join("-");
    const epoch = newID();
    const tokens = new Map();
    const active = new Set();
    let serial = 0;
    let selected = "design";
    let composerHeight = 78;
    const settings = {open: false, theme: "system", density: "compact"};
    const notes = document.querySelector("article");
    const draft = document.querySelector("section");
    // Keep the last serialized frame and state per surface in this document.
    // A resize can follow our own offer, while an edit can change only the draft.
    const lastLayout = new Map();
    function post(packet) {
      const payload = JSON.stringify({v: 1, epoch, ...packet});
      if (packet.frame) {
        if (lastLayout.get(packet.surface) === payload) return;
        lastLayout.set(packet.surface, payload);
      }
      bridge.postWorkspace(payload);
    }
    function offer(surface, state, frame) {
      if (!tokens.has(surface)) tokens.set(surface, newID());
      post({kind: "offer", surface, state, frame, scope: selected, token: tokens.get(surface)});
    }
    function remove(surface) {
      active.delete(surface);
      lastLayout.delete(surface);
      post({kind: "remove", surface, token: tokens.get(surface)});
      tokens.delete(surface);
    }

    const chat = (id, title, subtitle, pinned = false, status) => ({
      id, title, subtitle, pinned, status, selected: id === selected, depth: 0,
      archived: false, canPin: true, canArchive: true, canManage: false
    });
    function navigation() {
      const title = selected === "design" ? "Design system" : "Release checklist";
      const tab = {id: selected, title, kind: "conversation", selected: true,
        busy: false, temporary: false, pinned: false, canPin: true};
      const file = {id: "notes", title: "release-notes.md", kind: "file", selected: !notes.hidden,
        busy: false, temporary: false, pinned: false, canPin: false};
      offer("navigation", {
        title: notes.hidden ? title : "Chat + File",
        commands: [], unread: 0, filter: "all", filters: [{value: "all", label: "All chats"}],
        loading: false, more: false, usage: [{label: "Five hours", percent: 64}, {label: "Week", percent: 32}],
        sections: [
          {id: "pinned", title: "Pinned", collapsed: false, rows: [
            chat("release", "Release checklist", "Review the release notes.", true),
            chat("design", "Design system", "Color and spacing tokens", true)
          ]},
          {id: "today", title: "Today", collapsed: false, rows: [
            chat("preview", "Preview on iPad", "Running · 2 min", false, "running"),
            chat("drafts", "Saved drafts", "All checks passed")
          ]}
        ],
        views: {focused: "main", collapsed: false, actions: [],
          presets: notes.hidden ? [] : [{id: "single", label: "Single panel"}],
          panes: notes.hidden ? [{id: "main", name: "Chat", edges: ["bottom"], views: [tab, file]}] : [
            {id: "main", name: "Top pane", edges: [], views: [tab]},
            {id: "document", name: "Bottom pane", edges: [], views: [file]}
          ]}
      });
    }

    const efforts = ["Low", "Medium", "High", "Extra high"].map(label => ({id: label.toLowerCase(), label}));
    const model = {
      open: false, revision: "closed", accountOrAgent: "Personal", harness: "Codex", loading: false,
      model: "full", effort: "high", models: [
        {id: "full", label: "GPT-5.4", efforts}, {id: "mini", label: "GPT-5.4 mini", efforts},
        {id: "codex", label: "GPT-5.3 Codex", efforts}
      ]
    };
    const composer = {
      id: "initial", density: "compact", text: "Review the release notes.", placeholder: "Message the agent",
      model: "Codex · High", nativeModel: false, canDictate: false, canAttach: true, canSend: true,
      interrupt: false, requiresWeb: false, focus: 0, paneFocused: true,
      maxTextLength: 65536, maxFileSize: 10485760
    };
    const rows = [
      {id: "steps", kind: "user", text: "Add the steps for testing on mobile."},
      {id: "reply", kind: "assistant", header: true, detail: "release-notes.md",
        text: "1. Open a long conversation.\n2. Scroll up, then jump back to the latest reply.\n3. Type a draft and open a file beside the chat.",
        actions: ["copy", "fork", "link"]},
      {id: "question", kind: "user", text: "Anything else before we publish?"},
      {id: "answer", kind: "assistant", actions: ["copy", "fork", "link", "reply", "ask", "sendTo"],
        text: "Check the saved draft after a reload. Then attach the final file and add the results to the release notes.",
        spans: [{start: 0, length: 36, style: "bold"}]}
    ];
    const approval = {
      id: "edit-notes", kind: "file", title: "Release checklist", requester: "Codex · Personal server",
      request: "Allow a file edit?", target: "release-notes.md",
      reason: "Add the final verification steps to the release notes.", details: "+ Verify the saved draft."
    };

    function layout() {
      if (!active.has("navigation")) return;
      // Navigation and model acknowledgements can arrive in either order.
      // Never publish a model button before the fixture can handle its tap.
      if (tokens.has("model") && !active.has("model")) return;
      const frame = {x: 0, y: 0, width: innerWidth, viewportWidth: innerWidth};
      // Match the production viewport lock during split-column and keyboard transitions.
      const viewport = bridge.getKeyboardViewport();
      const height = viewport && Math.abs(viewport.width - innerWidth) <= 1
        ? Math.round(viewport.height) : Math.round(window.visualViewport?.height ?? innerHeight);
      const editing = selected === "release";
      const sideInset = 16;
      const bottomInset = 4;
      const chatBottom = notes.hidden ? height : Math.floor(height / 2);
      notes.style.top = chatBottom + "px";
      const composerTop = chatBottom - bottomInset - (draft.hidden ? composerHeight : draft.offsetHeight);
      const messages = editing ? rows : [{id: "tokens", kind: "assistant", text: "Color and spacing tokens"}];
      offer("transcript", {rows: messages, loading: false, follow: true, windowed: false, offset: 0},
        {...frame, height: editing ? composerTop : height});
      if (editing && draft.hidden) offer("composer", composer, {
        ...frame, x: sideInset, width: innerWidth - 2 * sideInset, y: composerTop, height: composerHeight
      });
    }

    function command(surface, action) {
      const {type, id, index, value, detail} = action;
      if (surface === "navigation" && type === "chat" && id === "release") {
        remove("transcript");
        remove("navigation");
        selected = id;
        navigation();
        offer("settings", settings);
        offer("model", model);
      } else if (surface === "settings") {
        if (type === "open" && !settings.open) settings.open = true;
        else if (type === "dismiss" && settings.open) settings.open = false;
        else if (type === "density" && settings.open && value !== settings.density &&
                 ["compact", "comfortable"].includes(value)) {
          settings.density = value;
          composer.density = value;
          layout();
        } else return false;
        offer("settings", settings);
      } else if (surface === "navigation" && selected === "release" &&
                 type === "split" && id === "notes" && value === "main" && detail === "bottom" && notes.hidden) {
        notes.hidden = false;
        navigation();
        layout();
      } else if (surface === "navigation" && type === "layout" && id === "single" && !notes.hidden) {
        notes.hidden = true;
        navigation();
        layout();
      } else if (surface === "transcript" && type === "reply" && id === "answer" && draft.hidden) {
        const answer = rows.find(row => row.id === id);
        if (!Number.isSafeInteger(index) || index < 0 || typeof value !== "string" || !value.trim() ||
            !answer.text.startsWith(value, index)) return false;
        draft.querySelector("blockquote").textContent = value.trim();
        draft.querySelector("p").textContent = composer.text;
        draft.hidden = false;
        remove("composer");
        layout();
      } else if (surface === "composer" && id === composer.id) {
        if (type === "height" && detail === composer.density && index > 0 && index <= 512) {
          composerHeight = index;
        } else if (type === "model" && composer.nativeModel && !model.open) {
          model.open = true;
          model.revision = newID();
          offer("model", model);
        } else if (type === "edit" && typeof value === "string" &&
                   Number.isSafeInteger(index) && index >= 0 && index <= value.length) {
          composer.echoOf = id;
          composer.id = newID();
          composer.text = value;
          composer.canSend = value.length > 0;
        } else if (type === "send" && composer.canSend && index === composer.text.length) {
          rows.push({id: "sent", kind: "user", text: composer.text});
          rows.push({id: approval.id, kind: "activity", text: "Review pending edit"});
          Object.assign(composer, {id: "sent", echoOf: undefined, text: "", canSend: false, nativeModel: false});
          remove("model");
          offer("approval", approval);
        } else return false;
        layout();
      } else if (surface === "model" && type === "confirm" && model.open &&
                 detail === model.revision && id === "mini" && value === "medium") {
        Object.assign(model, {open: false, revision: "confirmed", model: id, effort: value});
        offer("model", model);
        composer.model = "Codex · Medium";
        layout();
      } else if (surface === "approval" && type === "dismiss") {
        remove("approval");
      } else if (surface === "transcript" && type === "web" && id === approval.id &&
                 rows.at(-1)?.id === approval.id) {
        offer("approval", approval);
      } else if (surface === "approval" && type === "accept" && id === approval.id &&
                 rows.at(-1)?.id === approval.id) {
        remove("approval");
        rows.splice(-1, 1, {id: "receipt", kind: "status", text: "Approval confirmed"});
        layout();
      } else return false;
      return true;
    }

    bridge.onWorkspaceCommand(async packet => {
      if (packet.v !== 1 || packet.epoch !== epoch) return false;
      const {kind, surface} = packet;
      if (kind === "ready") {
        navigation();
        return true;
      }
      if (!tokens.has(surface) || packet.token !== tokens.get(surface)) return false;
      if (kind === "accept") {
        if (!packet.accepted) return false;
        active.add(surface);
        if (surface === "model") composer.nativeModel = true;
        if (surface === "navigation" || surface === "model") layout();
        return true;
      }
      if (kind !== "action" || !active.has(surface) || !Number.isSafeInteger(packet.serial) ||
          packet.serial <= serial) return false;
      serial = packet.serial;
      return command(surface, packet.action);
    });
    let scheduled = 0;
    function scheduleLayout() {
      if (scheduled) return;
      scheduled = requestAnimationFrame(() => {
        scheduled = 0;
        layout();
      });
    }
    bridge.setDocumentScrollEnabled(false);
    bridge.onKeyboardViewportChanged(scheduleLayout);
    window.visualViewport?.addEventListener("resize", scheduleLayout);
    window.addEventListener("resize", scheduleLayout);
    post({kind: "ready"});
  </script>
  """#
