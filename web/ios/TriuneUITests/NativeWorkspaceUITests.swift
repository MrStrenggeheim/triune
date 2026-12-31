// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@MainActor
final class NativeWorkspaceUITests: XCTestCase {
  func testChooseChatModelSendAndReviewEdit() throws {
    continueAfterFailure = false
    let page = Data(workspacePage.utf8)
    let server = try MockHTTPServer { _, path in
      guard path == "/" else { return (404, [:], Data()) }
      return (200, ["content-type": "text/html; charset=utf-8"], page)
    }
    defer { withExtendedLifetime(server) {} }
    let app = XCUIApplication(bundleIdentifier: "io.github.mrstrenggeheim.triune.ios")
    app.launchArguments += [
      "--triune-reset-state", "--triune-server-url", "http://localhost:\(server.port)",
    ]
    app.launch()

    guard app.buttons["workspace-usage"].waitForExistence(timeout: 20) else {
      capture("native-diagnostic")
      return XCTFail("The native toolbar did not accept the workspace.")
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
    capture("native-chats")
    chat.tap()

    let editor = app.textViews["Message the agent"]
    XCTAssertTrue(editor.wait(for: \.isHittable, toEqual: true, timeout: 10))
    XCTAssertEqual(editor.value as? String, "Review the release notes.")
    XCTAssertTrue(message("Check the saved draft", in: app).waitForExistence(timeout: 5))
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
    XCTAssertTrue(app.buttons["Codex · Medium"].waitForExistence(timeout: 5))

    XCTAssertTrue(editor.wait(for: \.isHittable, toEqual: true, timeout: 5))
    XCTAssertEqual(editor.value as? String, "Review the release notes.")
    editor.tap()
    let send = app.buttons["Send"]
    XCTAssertTrue(send.wait(for: \.isHittable, toEqual: true, timeout: 10))
    // Select the single paragraph after focus moves the composer above the keyboard.
    // Type through the first responder so XCTest doesn't retain the pre-keyboard frame.
    editor.tap(withNumberOfTaps: 3, numberOfTouches: 1)
    capture("native-diagnostic")
    let replacement = "Review the release notes. Check iOS 27"
    app.typeText(replacement)
    XCTAssertEqual(editor.value as? String, replacement)
    XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))

    // The draft echo must preserve the caret for the next correction without a refocus.
    app.typeText(XCUIKeyboardKey.delete.rawValue + "6.")
    let sent = "Review the release notes. Check iOS 26."
    XCTAssertEqual(editor.value as? String, sent)
    XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
    XCTAssertTrue(send.wait(for: \.isHittable, toEqual: true, timeout: 5))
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
    XCTAssertFalse(send.isEnabled)
    capture("native-receipt")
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

// Only the page side of the workspace protocol is synthetic. All visible controls belong to iOS.
private let workspacePage = #"""
  <!doctype html>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <body>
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
    const post = packet => bridge.postWorkspace(JSON.stringify({v: 1, epoch, ...packet}));
    function offer(surface, state, frame) {
      if (!tokens.has(surface)) tokens.set(surface, newID());
      post({kind: "offer", surface, state, frame, scope: selected, token: tokens.get(surface)});
    }
    function remove(surface) {
      active.delete(surface);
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
      offer("navigation", {
        title, commands: [], unread: 0, filter: "all", filters: [{value: "all", label: "All chats"}],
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
        views: {focused: "main", collapsed: false, presets: [], actions: [],
          panes: [{id: "main", name: "Chat", edges: ["bottom"], views: [tab, {
            id:"notes",title:"release-notes.md",kind:"file",selected:false,
            busy:false, temporary:false, pinned:false, canPin:false
          }]}]}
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
      interrupt: false, requiresWeb: false, focus: 0, maxTextLength: 65536, maxFileSize: 10485760
    };
    const rows = [
      {id: "steps", kind: "user", text: "Add the steps for testing on mobile."},
      {id: "reply", kind: "assistant", header: true, detail: "release-notes.md",
        text: "1. Open a long conversation.\n2. Scroll up, then jump back to the latest reply.\n3. Type a draft and open a file beside the chat.",
        actions: ["copy", "fork", "link"]},
      {id: "question", kind: "user", text: "Anything else before we publish?"},
      {id: "answer", kind: "assistant", actions: ["copy", "fork", "link"],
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
      const frame = {x: 0, y: 0, width: innerWidth, viewportWidth: innerWidth};
      const height = Math.min(innerHeight, bridge.getKeyboardViewport()?.height ?? innerHeight);
      const editing = selected === "release";
      const sideInset = 16;
      const bottomInset = 4;
      const composerTop = height - bottomInset - composerHeight;
      const messages = editing ? rows : [{id: "tokens", kind: "assistant", text: "Color and spacing tokens"}];
      offer("transcript", {rows: messages, loading: false, follow: true, windowed: false, offset: 0},
        {...frame, height: editing ? composerTop : height});
      if (editing) offer("composer", composer, {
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
        offer("model", model);
      } else if (surface === "composer" && id === composer.id) {
        if (type === "height" && detail === composer.density && index > 0 && index <= 512) {
          composerHeight = index;
        } else if (type === "model" && composer.nativeModel && !model.open) {
          model.open = true;
          model.revision = newID();
          offer("model", model);
        } else if (type === "edit" && typeof value === "string" && index >= 0 && index <= value.length) {
          composer.id = newID();
          composer.text = value;
          composer.canSend = value.length > 0;
        } else if (type === "send" && composer.canSend && index === composer.text.length) {
          rows.push({id: "sent", kind: "user", text: composer.text});
          rows.push({id: approval.id, kind: "activity", text: "Review pending edit"});
          Object.assign(composer, {id: "sent", text: "", canSend: false, nativeModel: false});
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
    bridge.onKeyboardViewportChanged(layout);
    window.addEventListener("resize", layout);
    post({kind: "ready"});
  </script>
  """#
