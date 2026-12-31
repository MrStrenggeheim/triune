// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import UIKit

@MainActor
final class NativeSelectionTextView: UITextView, UITextViewDelegate {
  private var row: NativeTranscriptState.Row?
  private let webTitle = "Show full web message"
  var openWebMessage: (() -> Bool)? {
    didSet {
      accessibilityCustomActions = openWebMessage.map { open in
        [UIAccessibilityCustomAction(name: webTitle) { _ in open() }]
      }
    }
  }
  var performAction: ((NativeAction) -> Void)?
  var selectionChanged: ((UITextView) -> Void)?

  init() {
    super.init(frame: .zero, textContainer: nil)
    delegate = self
    isEditable = false
    isSelectable = true
    isScrollEnabled = false
    backgroundColor = .clear
    textContainer.lineFragmentPadding = 0
    adjustsFontForContentSizeCategory = true
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) {
      (view: NativeSelectionTextView, _: UITraitCollection) in
      if let row = view.row { view.configure(row) }
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  override func tintColorDidChange() {
    super.tintColorDidChange()
    if row?.kind == .user { backgroundColor = tintColor.withAlphaComponent(0.13) }
  }

  func clearSelection() {
    selectedRange = NSRange(location: 0, length: 0)
    resignFirstResponder()
  }

  func configure(_ next: NativeTranscriptState.Row) {
    let same = row?.id == next.id
    if !same { clearSelection() }
    row = next
    let user = next.kind == .user
    let body = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traitCollection)
    backgroundColor = user ? tintColor.withAlphaComponent(0.13) : .clear
    textContainerInset = user ? UIEdgeInsets(top: 10, left: 15, bottom: 10, right: 15) : .zero
    layer.cornerRadius = user ? min(20, body.lineHeight) : 0
    layer.cornerCurve = .continuous
    let result = NSMutableAttributedString(
      string: next.text,
      attributes: [
        .font: body, .foregroundColor: UIColor.label,
      ])
    for span in next.spans ?? [] {
      guard span.start >= 0, span.length > 0, span.start <= result.length,
        span.length <= result.length - span.start
      else { continue }
      let range = NSRange(location: span.start, length: span.length)
      switch span.style {
      case .bold, .italic:
        let trait: UIFontDescriptor.SymbolicTraits = span.style == .bold ? .traitBold : .traitItalic
        result.enumerateAttribute(.font, in: range) { value, run, _ in
          let font = (value as? UIFont) ?? body
          let descriptor = font.fontDescriptor
          if let updated = descriptor.withSymbolicTraits(descriptor.symbolicTraits.union(trait)) {
            result.addAttribute(
              .font, value: UIFont(descriptor: updated, size: font.pointSize), range: run)
          }
        }
      case .code:
        result.addAttribute(
          .font, value: UIFont.monospacedSystemFont(ofSize: body.pointSize, weight: .regular),
          range: range)
        result.addAttribute(
          .backgroundColor, value: UIColor.secondarySystemBackground, range: range)
      case .strike:
        result.addAttribute(
          .strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: range)
      }
    }

    // Only touch the growing suffix when the prefix (including its styling) is unchanged.
    let previous = textStorage.length
    if same, result.length >= previous,
      result.attributedSubstring(from: NSRange(location: 0, length: previous)).isEqual(
        to: textStorage)
    {
      if result.length > previous {
        textStorage.append(
          result.attributedSubstring(
            from: NSRange(location: previous, length: result.length - previous)))
      }
    } else {
      let selection = selectedRange
      let preserve =
        same && selection.length > 0 && NSMaxRange(selection) <= result.length
        && (result.string as NSString).substring(with: selection)
          == (textStorage.string as NSString).substring(with: selection)
      attributedText = result
      if preserve { selectedRange = selection }
    }
    invalidateIntrinsicContentSize()
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    selectionChanged?(textView)
  }

  func textView(
    _ textView: UITextView, editMenuForTextIn range: NSRange,
    suggestedActions: [UIMenuElement]
  ) -> UIMenu? {
    guard let row else { return nil }
    let commands = [
      ("reply", "Reply", "arrowshape.turn.up.left"),
      ("ask", "Ask subchat…", "bubble.left.and.bubble.right"),
      ("sendTo", "Send to…", "paperplane"),
    ]
    var extra: [UIAction] = commands.compactMap { type, title, symbol in
      guard let value = row.selection(type, range: range) else { return nil }
      return UIAction(title: title, image: UIImage(systemName: symbol)) { [weak self] _ in
        guard let self, self.selectedRange == range,
          self.row?.id == row.id, self.row?.selection(type, range: range) == value
        else { return }
        self.performAction?(NativeAction(type, id: row.id, value: value, index: range.location))
      }
    }
    if let openWebMessage {
      extra.append(
        UIAction(title: webTitle, image: UIImage(systemName: "safari")) { _ in
          _ = openWebMessage()
        })
    }
    guard !extra.isEmpty else { return nil }
    var menu = suggestedActions
    let copyIndex = menu.firstIndex {
      ($0 as? UICommand)?.action == #selector(UIResponderStandardEditActions.copy(_:))
    }
    menu.insert(contentsOf: extra, at: copyIndex.map { $0 + 1 } ?? min(1, menu.count))
    return UIMenu(children: menu)
  }
}
