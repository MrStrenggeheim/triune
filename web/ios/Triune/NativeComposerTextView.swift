// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@MainActor
struct NativeComposerTextView: UIViewRepresentable {
  let text: String
  let placeholder: String
  let focus: Int
  let paneFocused: Bool
  let suspended: Bool
  let maxLength: Int
  let canStop: Bool
  let onImagePaste: (([NSItemProvider]) -> Void)?
  let onEditingChanged: (Bool) -> Void
  let onStop: () -> Void
  let onChange: (String, Int, Bool) -> Void
  let onSelection: (Int) -> Void
  let onHeight: (Int) -> Void
  let onOversize: () -> Void

  final class Editor: UITextView {
    var interrupt: (() -> Void)?
    var onImagePaste: (([NSItemProvider]) -> Void)?
    var heightChanged: ((Int) -> Void)?
    private var measured = 0
    private var measuredWidth: CGFloat = 0
    private var measuredFont: UIFont?
    private var measurementPending = false

    private var acceptsImages: Bool {
      onImagePaste != nil && isFirstResponder && isEditable && isUserInteractionEnabled
        && markedTextRange == nil && window?.windowScene?.activationState == .foregroundActive
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
      if super.canPerformAction(action, withSender: sender) { return true }
      // Check availability only for the foreground editor. Never load a provider here.
      return action == #selector(paste(_:)) && acceptsImages && UIPasteboard.general.hasImages
    }

    override func paste(_ sender: Any?) {
      if acceptsImages, UIPasteboard.general.hasImages,
        handleImagePaste(UIPasteboard.general.itemProviders)
      {
        return
      }
      super.paste(sender)
    }

    // Keep UIKit's text replacement, undo and marked input intact. An image is
    // an attachment, so it must not replace the selection or insert a placeholder.
    func handleImagePaste(_ providers: [NSItemProvider]) -> Bool {
      guard let onImagePaste, markedTextRange == nil, !providers.isEmpty,
        providers.allSatisfy({ $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) })
      else { return false }
      onImagePaste(providers)
      return true
    }

    override var keyCommands: [UIKeyCommand]? {
      var commands = super.keyCommands ?? []
      if interrupt != nil && markedTextRange == nil {
        let stop = UIKeyCommand(
          input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(stopTurn))
        stop.discoverabilityTitle = "Interrupt"
        commands.append(stop)
      }
      return commands
    }

    @objc private func stopTurn() {
      if markedTextRange == nil { interrupt?() }
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      if bounds.width != measuredWidth || font != measuredFont { scheduleMeasurement() }
    }

    // Measuring a UITextView can itself lay out text. A keyboard animation
    // only moving the editor doesn't change the height of its draft.
    func scheduleMeasurement() {
      guard !measurementPending else { return }
      measurementPending = true
      DispatchQueue.main.async { [weak self] in self?.measureHeight() }
    }

    private func measureHeight() {
      defer { measurementPending = false }
      guard bounds.width > 0, let font else { return }
      measuredWidth = bounds.width
      measuredFont = font
      let insets = textContainerInset.top + textContainerInset.bottom
      let minimum = font.lineHeight + insets
      let height =
        hasText
        ? sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height
        : minimum
      let next = Int(ceil(min(max(minimum, height), font.lineHeight * 10 + insets)))
      if next != measured {
        measured = next
        heightChanged?(next)
      }
    }
  }

  final class Coordinator: NSObject, UITextViewDelegate {
    var owner: NativeComposerTextView
    var focus = 0
    var applying = false
    var wasMarked = false

    init(_ owner: NativeComposerTextView) { self.owner = owner }

    func textViewDidBeginEditing(_ textView: UITextView) {
      owner.onEditingChanged(true)
    }

    func textViewDidEndEditing(_ textView: UITextView) {
      owner.onEditingChanged(false)
    }

    func textView(
      _ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String
    ) -> Bool {
      let length = textView.textStorage.length - range.length + text.utf16.count
      if length <= owner.maxLength || length < textView.textStorage.length { return true }
      owner.onOversize()
      return false
    }

    func textViewDidChange(_ textView: UITextView) {
      guard !applying else { return }
      (textView as? Editor)?.scheduleMeasurement()
      wasMarked = textView.markedTextRange != nil
      owner.onChange(textView.text, textView.selectedRange.location, wasMarked)
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
      guard !applying else { return }
      owner.onSelection(textView.selectedRange.location)
      // Some input methods end composition by removing only the mark.
      if wasMarked && textView.markedTextRange == nil { textViewDidChange(textView) }
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> Editor {
    let editor = Editor()
    editor.backgroundColor = .clear
    editor.font = .preferredFont(forTextStyle: .body)
    editor.adjustsFontForContentSizeCategory = true
    editor.textColor = .label
    editor.accessibilityLabel = "Message the agent"
    editor.delegate = context.coordinator
    editor.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    editor.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    editor.contentInsetAdjustmentBehavior = .never
    editor.alwaysBounceVertical = false
    return editor
  }

  func updateUIView(_ editor: Editor, context: Context) {
    let coordinator = context.coordinator
    let lostFocus = coordinator.owner.paneFocused && !paneFocused
    coordinator.owner = self
    editor.onImagePaste = paneFocused && !suspended ? onImagePaste : nil
    editor.interrupt = paneFocused && !suspended && canStop ? onStop : nil
    editor.heightChanged = onHeight
    if editor.accessibilityHint != placeholder { editor.accessibilityHint = placeholder }
    if (suspended || lostFocus) && editor.isFirstResponder {
      Task { @MainActor [weak editor, weak coordinator] in
        guard let owner = coordinator?.owner, owner.suspended || !owner.paneFocused else { return }
        editor?.resignFirstResponder()
      }
    }
    if !paneFocused || suspended { coordinator.focus = focus }
    if suspended { return }
    if editor.markedTextRange == nil && !editor.text.utf16.elementsEqual(text.utf16) {
      coordinator.applying = true
      editor.text = text
      editor.selectedRange = NSRange(location: text.utf16.count, length: 0)
      editor.undoManager?.removeAllActions()
      coordinator.applying = false
      editor.scheduleMeasurement()
    }
    if coordinator.focus != focus {
      coordinator.focus = focus
      Task { @MainActor [weak editor, weak coordinator] in
        if let editor, editor.window != nil, let owner = coordinator?.owner,
          owner.paneFocused && !owner.suspended && owner.focus == focus
        {
          editor.becomeFirstResponder()
        }
      }
    }
  }
}
