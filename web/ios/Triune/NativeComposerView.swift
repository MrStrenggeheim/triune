// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import CoreTransferable
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

extension NativeAttachment: Transferable {
  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(importedContentType: .image) { received in
      try await read(url: received.file, mime: mimeType(received.file), limit: maximumBytes)
    }
  }

  static func mimeType(_ url: URL) -> String {
    UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
  }
}

@MainActor
struct NativeComposerView: View {
  let state: NativeComposerState
  let scope: String
  let recovery: NativeComposerRecovery
  let send: NativeSend
  let onEditingChanged: (Bool) -> Void
  var suspended = false

  @Environment(\.displayScale) private var displayScale
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.colorSchemeContrast) private var contrast

  @State private var draft = NativeComposerDraft()
  @State private var editorHeight = 0
  @State private var acceptedSize: NativeComposerState.Measurement?
  @State private var caret: Int?
  @State private var acting = false
  @State private var failure: String?
  @State private var photosOpen = false
  @State private var filesOpen = false
  @State private var photo: PhotosPickerItem?
  @State private var selection: Selection?
  @State private var pickerRevision: String?
  @State private var transfer: Task<Void, Never>?

  private enum Selection: Equatable {
    case photo(PhotosPickerItem)
    case file(URL)
    case paste(NSItemProvider)
  }

  private var text: String { draft.local?.text ?? state.text }
  private var actionSize: CGFloat { CGFloat(state.actionSize) }
  private var position: Int { min(caret ?? text.utf16.count, text.utf16.count) }
  private var ready: Bool {
    !suspended && draft.settled && !acting && transfer == nil && !state.requiresWeb
  }

  private struct Report: Equatable {
    let id: String
    let size: NativeComposerState.Measurement
  }

  private var report: Report? {
    guard !suspended, let size = state.measurement(editor: editorHeight, accepted: acceptedSize)
    else { return nil }
    return Report(id: state.id, size: size)
  }

  var body: some View {
    composerWithPickers
      .onAppear(perform: restoreDraft)
      .onDisappear(perform: saveDraft)
      .alert("Review draft", isPresented: reviewPresented) {
        reviewActions
      } message: {
        Text(
          failure
            ?? "The saved draft changed while you were typing. Keep your edit or restore the saved draft."
        )
      }
  }

  private var composerWithPickers: some View {
    composer
      .photosPicker(isPresented: $photosOpen, selection: $photo, matching: .images)
      .onChange(of: photo) { photoChanged() }
      .fileImporter(isPresented: $filesOpen, allowedContentTypes: [.data]) { result in
        fileSelected(result)
      }
      .onChange(of: selection) { selectionChanged() }
  }

  private var composer: some View {
    VStack(spacing: 0) {
      editor
        .padding(.horizontal, 12)
        .clipped()
      actions
        .frame(height: actionSize)
        .padding(.horizontal, 8)
    }
    .padding(.vertical, CGFloat(state.verticalInset))
    .background { cardBackground }
    .disabled(suspended)
    .accessibilityHidden(suspended)
    .task(id: report) { await reportHeight() }
    .onChange(of: suspended) { suspensionChanged() }
    .onChange(of: state) { before, after in stateChanged(from: before, to: after) }
    .onChange(of: scope) { cancelTransfer() }
  }

  private var cardBackground: some View {
    let shape = RoundedRectangle(cornerRadius: 25, style: .continuous)
    return shape.fill(Color(uiColor: .secondarySystemGroupedBackground))
      .shadow(color: .black.opacity(colorScheme == .dark ? 0.20 : 0.08), radius: 12, y: 3)
      .overlay {
        shape.strokeBorder(
          contrast == .increased ? Color.primary : DesignTokens.border(colorScheme),
          lineWidth: contrast == .increased ? 1 : 1 / displayScale)
      }
  }

  private var editor: some View {
    NativeComposerTextView(
      text: text, placeholder: state.placeholder, focus: state.focus,
      paneFocused: state.ownsKeyboard, suspended: suspended, maxLength: state.maxTextLength,
      canStop: state.stopId != nil,
      onImagePaste: imagePasteHandler,
      onEditingChanged: editingChanged,
      onStop: stop,
      onChange: textChanged,
      onSelection: { caret = $0 },
      onHeight: { editorHeight = $0 },
      onOversize: editTooLarge
    )
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .disabled(transfer != nil)
    .background(alignment: .topLeading) {
      if text.isEmpty {
        Text(state.placeholder)
          .foregroundStyle(.secondary)
          .lineLimit(1)
          .padding(.horizontal, 5)
          .padding(.vertical, 8)
          .allowsHitTesting(false)
          .accessibilityHidden(true)
      }
    }
  }

  private var imagePasteHandler: (([NSItemProvider]) -> Void)? {
    guard ready, state.canAttach else { return nil }
    return { providers in pasteImages(providers) }
  }

  private var reviewPresented: Binding<Bool> {
    Binding(
      get: { !suspended && (draft.conflict && !draft.marked || failure != nil) },
      set: { if !$0 { failure = nil } })
  }

  @ViewBuilder
  private var reviewActions: some View {
    if draft.conflict {
      Button("Keep my edit") {
        draft.keepLocal(id: state.id)
        flush()
      }
      Button("Use saved draft", role: .destructive) { draft = NativeComposerDraft() }
    } else {
      if ready { Button("Full composer") { perform("web") } }
      Button("OK", role: .cancel) {}
    }
  }

  private var actions: some View {
    HStack(spacing: 0) {
      Menu {
        Button("Photos", systemImage: "photo") {
          pickerRevision = state.id
          photosOpen = true
        }
        .disabled(!state.canAttach)
        Button("Choose file", systemImage: "folder") {
          pickerRevision = state.id
          filesOpen = true
        }
        .disabled(!state.canAttach)
        Button("Full composer", systemImage: "ellipsis.circle") { perform("web") }
      } label: {
        actionIcon("plus")
      }
      .accessibilityLabel("Add or show composer tools")
      .disabled(!ready)

      Button {
        perform("model")
      } label: {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 4) {
            Image(systemName: "bolt")
            Text(state.model).lineLimit(1)
            Image(systemName: "chevron.down").font(.caption2)
          }
          .font(.subheadline.weight(.semibold))
          .fixedSize()
          Image(systemName: "bolt")
        }
        .frame(minWidth: actionSize)
        .frame(height: actionSize)
        .contentShape(Rectangle())
      }
      .accessibilityLabel(state.model)
      .accessibilityHint(state.nativeModel ? "Change model and reasoning" : "Open session controls")
      .disabled(!ready)
      Spacer(minLength: 0)
      if transfer != nil {
        ProgressView().accessibilityLabel("Attaching file")
        Button(action: cancelTransfer) {
          actionIcon("xmark.circle")
        }
        .accessibilityLabel("Cancel attachment")
      } else if state.canDictate {
        Button {
          perform("dictate")
        } label: {
          actionIcon("mic")
        }
        .accessibilityLabel("Start voice dictation")
        .keyboardShortcut(
          state.ownsKeyboard ? KeyboardShortcut("v", modifiers: [.command, .option]) : nil
        )
        .disabled(!ready)
      }
      if state.interrupt {
        Button(action: stop) {
          actionIcon("stop.circle.fill").font(.title)
        }
        .accessibilityLabel("Interrupt")
        .disabled(acting || state.stopId == nil || draft.marked)
      } else {
        Button {
          perform("send")
        } label: {
          actionIcon("arrow.up.circle.fill").font(.title)
        }
        .accessibilityLabel("Send")
        .keyboardShortcut(
          state.ownsKeyboard ? KeyboardShortcut(.return, modifiers: .command) : nil
        )
        .disabled(!ready || !state.canSend)
      }
    }
    .buttonStyle(.plain)
    .foregroundStyle(Color.accentColor)
  }

  private func actionIcon(_ name: String) -> some View {
    Image(systemName: name)
      .frame(width: actionSize, height: actionSize)
      .contentShape(Rectangle())
  }

  private func editingChanged(_ editing: Bool) {
    onEditingChanged(editing)
    guard editing, !suspended, !state.ownsKeyboard else { return }
    Task { @MainActor in _ = await send(NativeAction("focus", id: state.id)) }
  }

  private func textChanged(_ value: String, offset: Int, marked: Bool) {
    cancelTransfer()
    caret = offset
    draft.change(id: state.id, text: value, caret: offset, marked: marked)
    flush()
  }

  private func editTooLarge() {
    failure = "This edit is too large. Open the full composer and paste there."
  }

  private func reportHeight() async {
    guard let report else { return }
    let action = NativeAction(
      "height", id: report.id, detail: report.size.density, index: report.size.height)
    if await send(action), !Task.isCancelled { acceptedSize = report.size }
  }

  private func suspensionChanged() {
    if suspended {
      acceptedSize = nil
      cancelTransfer()
    } else {
      flush()
    }
  }

  private func stateChanged(from before: NativeComposerState, to after: NativeComposerState) {
    if before.id != after.id || !after.canAttach || after.requiresWeb {
      cancelTransfer()
    }
    if before.id != after.id && draft.settled { caret = nil }
    flush()
  }

  private func restoreDraft() {
    if let saved = recovery.take(
      scope: scope, id: state.id, text: state.text, echoOf: state.echoOf)
    {
      draft = saved
      caret = saved.local?.caret
      flush()
    }
  }

  private func saveDraft() {
    cancelTransfer()
    recovery.save(draft, scope: scope)
  }

  private func flush() {
    if let edit = draft.next(id: state.id, text: state.text, suspended: suspended) {
      Task { @MainActor in
        let accepted = await send(
          NativeAction("edit", id: edit.id, value: edit.text, index: edit.caret))
        if !accepted { draft.reject(edit) }
      }
    } else if draft.settled && state.requiresWeb {
      perform("web")
    }
  }

  private func stop() {
    guard !draft.marked, !acting, let id = state.stopId else { return }
    perform("stop", id: id)
  }

  private func perform(_ type: String, id: String? = nil) {
    guard !suspended, !acting, type == "stop" || draft.settled && transfer == nil else { return }
    acting = true
    let action = NativeAction(type, id: id ?? state.id, index: position)
    Task { @MainActor in
      defer { acting = false }
      if !(await send(action)) {
        failure = "Couldn’t confirm this action. Check the conversation before trying again."
      }
    }
  }

  private func cancelTransfer() {
    if let transfer { transfer.cancel() }
  }

  private func photoChanged() {
    if let photo { selection = .photo(photo) }
    photo = nil
  }

  private func fileSelected(_ result: Result<URL, Error>) {
    switch result {
    case .success(let url): selection = .file(url)
    case .failure: failure = NativeAttachment.ImportError.unavailable.localizedDescription
    }
  }

  private func selectionChanged() {
    guard let selection else { return }
    self.selection = nil
    guard pickerRevision == state.id else {
      failure = NativeAttachment.ImportError.interrupted.localizedDescription
      return
    }
    startAttachment(selection)
  }

  private func pasteImages(_ providers: [NSItemProvider]) {
    guard providers.count == 1, let provider = providers.first else {
      failure = "Paste one image at a time."
      return
    }
    startAttachment(.paste(provider))
  }

  private func startAttachment(_ source: Selection) {
    guard ready, state.canAttach else {
      failure = NativeAttachment.ImportError.interrupted.localizedDescription
      return
    }
    transfer = Task { @MainActor in
      defer { transfer = nil }
      do {
        try Task.checkCancellation()
        try await attach(source)
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled else { return }
        failure = (error as? NativeAttachment.ImportError ?? .unavailable).localizedDescription
      }
    }
  }

  private func attach(_ source: Selection) async throws {
    let attachment: NativeAttachment
    switch source {
    case .file(let url):
      guard url.startAccessingSecurityScopedResource() else {
        throw NativeAttachment.ImportError.unavailable
      }
      defer { url.stopAccessingSecurityScopedResource() }
      attachment = try await NativeAttachment.read(
        url: url, mime: NativeAttachment.mimeType(url), limit: state.maxFileSize)
    case .photo(let photo):
      guard let selected = try await photo.loadTransferable(type: NativeAttachment.self) else {
        throw NativeAttachment.ImportError.unavailable
      }
      attachment = selected
    case .paste(let provider):
      attachment = try await NativeAttachment.pastedImage(from: provider, limit: state.maxFileSize)
    }
    try Task.checkCancellation()
    let id = state.id
    let size = attachment.data.count
    guard size <= state.maxFileSize else { throw NativeAttachment.ImportError.oversized }
    let start = NativeAction(
      "fileStart", id: id, value: attachment.name, detail: attachment.mime, index: size)
    guard await send(start) else { throw NativeAttachment.ImportError.interrupted }
    do {
      try await attachment.transfer { offset, value in
        await send(NativeAction("fileChunk", id: id, value: value, index: offset))
      }
      try Task.checkCancellation()
      guard await send(NativeAction("fileEnd", id: id, index: size)) else {
        throw NativeAttachment.ImportError.interrupted
      }
    } catch {
      _ = await send(NativeAction("fileCancel", id: id))
      throw error
    }
  }
}
