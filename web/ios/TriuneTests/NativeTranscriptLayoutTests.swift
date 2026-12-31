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

    private func fit(_ cell: NativeTranscriptCell) throws -> UIStackView {
      let size = cell.contentView.systemLayoutSizeFitting(
        CGSize(width: cell.bounds.width, height: 0),
        withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
      cell.bounds.size.height = ceil(size.height)
      cell.layoutIfNeeded()
      return try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UIStackView }.first)
    }

    func testWordmarkFitsOneLineAndScalesWithoutStretching() throws {
      for width: CGFloat in [402, 704] {
        let cell = NativeTranscriptCell(frame: CGRect(x: 0, y: 0, width: width, height: 240))
        var previousHeight: CGFloat = 0
        for category: UIContentSizeCategory in [.large, .accessibilityExtraLarge] {
          cell.traitOverrides.preferredContentSizeCategory = category
          cell.layoutIfNeeded()
          cell.configure(answer)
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
