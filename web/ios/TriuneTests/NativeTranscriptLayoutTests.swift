// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@testable import Triune

#if canImport(UIKit)
  import UIKit

  @MainActor
  final class NativeTranscriptLayoutTests: XCTestCase {
    private let answer = NativeTranscriptState.Row(
      id: "answer", kind: .assistant, text: "Open a long conversation.", spans: nil,
      detail: "release-notes.md", header: true, timestamp: nil, actions: ["copy", "link"])

    private func transcript(
      first: Int = 0, lines: Int = 1, windowed: Bool = false, older: String? = nil
    ) -> NativeTranscriptState {
      let rows = (first...20).map { index in
        NativeTranscriptState.Row(
          id: "message-\(index)", kind: .user, text: "Check draft \(index)", spans: nil,
          detail: nil, header: nil, timestamp: nil, actions: ["reply"])
      }
      let reply = NativeTranscriptState.Row(
        id: "reply", kind: .assistant, text: String(repeating: "Checking draft.\n", count: lines),
        spans: nil, detail: nil, header: nil, timestamp: nil, actions: ["copy"])
      return NativeTranscriptState(
        rows: rows + [reply], older: older, newer: windowed ? "newer" : nil,
        loading: windowed, follow: true, windowed: windowed, restore: "message-4", offset: -10)
    }

    private func keyWindow() throws -> UIWindow {
      try XCTUnwrap(
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
          .flatMap(\.windows).first { $0.isKeyWindow })
    }

    private func mount(
      _ controller: NativeTranscriptController, _ state: NativeTranscriptState,
      send: @escaping NativeSend
    ) throws -> (UICollectionView, UIButton) {
      let window = try keyWindow()
      controller.view.frame = CGRect(x: 0, y: 0, width: 390, height: 420)
      window.addSubview(controller.view)
      controller.view.layoutIfNeeded()
      controller.update(state, send: send)
      let list = try XCTUnwrap(
        controller.view.subviews.compactMap { $0 as? UICollectionView }.first)
      let jump = try XCTUnwrap(controller.view.subviews.compactMap { $0 as? UIButton }.first)
      list.layoutIfNeeded()
      XCTAssertFalse(jump.isHidden)
      return (list, jump)
    }

    private func checkBottom(_ list: UICollectionView) async throws {
      if !UIAccessibility.isReduceMotionEnabled {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(2)
        while list.contentSize.height - list.bounds.maxY > 1 && clock.now < deadline {
          try await Task.sleep(for: .milliseconds(16))
        }
      }
      XCTAssertEqual(list.bounds.maxY, list.contentSize.height, accuracy: 1)
    }

    func testJumpClearsSelectionOnceAndFollowsTheGrowingReply() async throws {
      let controller = NativeTranscriptController()
      defer { controller.view.removeFromSuperview() }
      let sent = expectation(description: "Jump reaches the live transcript")
      var actions: [NativeAction] = []
      let send: NativeSend = { action in
        actions.append(action)
        sent.fulfill()
        return true
      }
      let (list, jump) = try mount(controller, transcript(), send: send)
      let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 6, section: 0)))
      let stack = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UIStackView }.first)
      let text = try XCTUnwrap(
        stack.arrangedSubviews.compactMap { $0 as? NativeSelectionTextView }.first)
      XCTAssertTrue(text.becomeFirstResponder())
      text.selectedRange = NSRange(location: 0, length: 5)
      text.textViewDidChangeSelection(text)
      controller.update(transcript(lines: 2), send: send)
      XCTAssertEqual(text.selectedRange.length, 5)
      XCTAssertFalse(jump.isHidden)

      jump.sendActions(for: .primaryActionTriggered)
      jump.sendActions(for: .primaryActionTriggered)
      XCTAssertEqual(text.selectedRange.length, 0)
      XCTAssertFalse(text.isFirstResponder)
      await fulfillment(of: [sent], timeout: 2)
      try await checkBottom(list)
      XCTAssertTrue(jump.isHidden)
      let height = list.contentSize.height
      controller.update(transcript(lines: 6), send: send)
      try await checkBottom(list)
      XCTAssertGreaterThan(list.contentSize.height, height)
      XCTAssertEqual(actions, [NativeAction("latest")])
    }

    func testJumpHoldsReaderThroughPrependUntilLiveHandoffOrRejection() async throws {
      for windowed in [false, true] {
        let controller = NativeTranscriptController()
        defer { controller.view.removeFromSuperview() }
        let sent = expectation(description: "Request latest")
        let send: NativeSend = { action in
          XCTAssertEqual(action, NativeAction("latest"))
          sent.fulfill()
          return windowed
        }
        let (list, jump) = try mount(controller, transcript(windowed: windowed), send: send)
        func offset(_ index: Int) throws -> CGFloat {
          list.layoutIfNeeded()
          let path = IndexPath(item: index, section: 0)
          return try XCTUnwrap(list.layoutAttributesForItem(at: path)).frame.minY - list.bounds.minY
        }
        controller.scrollViewWillBeginDragging(list)
        list.contentOffset.y += 8
        let before = try offset(4)
        XCTAssertEqual(before, -18, accuracy: 1)
        controller.scrollViewDidEndDragging(list, willDecelerate: true)
        jump.sendActions(for: .primaryActionTriggered)
        if windowed { controller.scrollViewDidEndDecelerating(list) }
        controller.update(transcript(first: -3, windowed: windowed), send: send)
        XCTAssertEqual(try offset(7), before, accuracy: 1)
        await fulfillment(of: [sent], timeout: 2)
        if !windowed { controller.scrollViewDidEndDecelerating(list) }
        controller.update(transcript(first: -3, lines: 4, windowed: windowed), send: send)
        XCTAssertEqual(try offset(7), before, accuracy: 1)
        XCTAssertFalse(jump.isHidden)
      }
    }

    func testNewDragWinsOverPendingJumpAndCanPrefetchOnce() async throws {
      let controller = NativeTranscriptController()
      defer { controller.view.removeFromSuperview() }
      let sent = expectation(description: "Jump, page and new reader position")
      sent.expectedFulfillmentCount = 3
      var actions: [NativeAction] = []
      let send: NativeSend = { action in
        actions.append(action)
        sent.fulfill()
        return true
      }
      let (list, jump) = try mount(controller, transcript(), send: send)
      jump.sendActions(for: .primaryActionTriggered)
      controller.update(transcript(older: "history"), send: send)
      let previous = [IndexPath(item: 0, section: 0)]
      controller.collectionView(list, prefetchItemsAt: previous)
      controller.scrollViewWillBeginDragging(list)
      list.contentOffset.y -= 30
      list.layoutIfNeeded()
      let top = list.contentOffset.y
      controller.collectionView(list, prefetchItemsAt: previous)
      controller.collectionView(list, prefetchItemsAt: previous)
      controller.scrollViewDidEndDragging(list, willDecelerate: false)
      await fulfillment(of: [sent], timeout: 2)
      controller.update(transcript(lines: 4, older: "history"), send: send)
      XCTAssertEqual(list.contentOffset.y, top, accuracy: 1)
      XCTAssertEqual(actions.filter { $0.type == "older" }, [NativeAction("older", id: "history")])
      XCTAssertEqual(actions.filter { $0.type == "latest" }, [NativeAction("latest")])
      XCTAssertEqual(actions.filter { $0.type == "position" }.count, 1)
    }

    private func fit(_ cell: NativeTranscriptCell) throws -> UIStackView {
      let size = cell.contentView.systemLayoutSizeFitting(
        CGSize(width: cell.bounds.width, height: 0),
        withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
      cell.bounds.size.height = ceil(size.height)
      cell.layoutIfNeeded()
      return try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UIStackView }.first)
    }

    func testWordmarkFitsOneLineAndScalesWithoutStretching() throws {
      let window = try keyWindow()
      for width: CGFloat in [402, 704] {
        let host = UIView(frame: CGRect(x: 0, y: 0, width: width, height: 240))
        window.addSubview(host)
        defer { host.removeFromSuperview() }
        let cell = NativeTranscriptCell(frame: host.bounds)
        host.addSubview(cell)
        cell.configure(answer)
        var previousHeight: CGFloat = 0
        for category: UIContentSizeCategory in [.large, .accessibilityExtraLarge] {
          host.traitOverrides.preferredContentSizeCategory = category
          host.updateTraitsIfNeeded()
          XCTAssertEqual(cell.traitCollection.preferredContentSizeCategory, category)
          let stack = try fit(cell)
          let header = try XCTUnwrap(stack.arrangedSubviews.compactMap { $0 as? UIImageView }.first)
          let image = try XCTUnwrap(header.image)
          let font = UIFont.preferredFont(
            forTextStyle: .subheadline, compatibleWith: cell.traitCollection)
          XCTAssertGreaterThan(header.bounds.height, previousHeight)
          XCTAssertEqual(header.bounds.height, font.lineHeight, accuracy: 1)
          XCTAssertEqual(
            header.bounds.width, font.lineHeight * image.size.width / image.size.height, accuracy: 1
          )
          XCTAssertLessThan(header.bounds.width, stack.bounds.width)
          XCTAssertGreaterThanOrEqual(stack.frame.minX, 16)
          XCTAssertLessThanOrEqual(stack.frame.maxX, width - 16)
          previousHeight = header.bounds.height
        }
      }
    }

    func testPlainUserMessageKeepsWebActionWithoutFooterAndClearsItOnReuse() throws {
      let cell = NativeTranscriptCell(frame: CGRect(x: 0, y: 0, width: 402, height: 240))
      var actions: [NativeAction] = []
      cell.performAction = { actions.append($0) }
      cell.configure(
        .init(
          id: "question", kind: .user, text: "Anything else?", spans: nil, detail: nil,
          header: nil, timestamp: nil, actions: ["reply"]))
      let stack = try fit(cell)
      let visible = stack.arrangedSubviews.filter { !$0.isHidden }
      XCTAssertEqual(visible.count, 1)
      let text = try XCTUnwrap(visible.first as? NativeSelectionTextView)
      let menu = try XCTUnwrap(
        text.textView(
          text, editMenuForTextIn: NSRange(location: 0, length: 8), suggestedActions: []))
      let web = try XCTUnwrap(text.accessibilityCustomActions?.first)
      XCTAssertTrue(menu.children.contains { $0.title == web.name })
      let open = try XCTUnwrap(text.openWebMessage)
      XCTAssertTrue(open())
      cell.prepareForReuse()
      cell.configure(answer)
      XCTAssertFalse(open())
      XCTAssertNil(text.openWebMessage)
      XCTAssertTrue(text.accessibilityCustomActions?.isEmpty ?? true)
      XCTAssertEqual(actions, [NativeAction("web", id: "question")])
    }
  }
#endif
