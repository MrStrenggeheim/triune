// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI

/// The browser stays in one SwiftUI position, including when a native pane
/// temporarily relinquishes a rich message, dialog or unsupported control.
struct NativeWorkspaceShell<ServerMenu: View, Detail: View>: View {
  let workspace: NativeWorkspace
  @ViewBuilder let serverMenu: () -> ServerMenu
  @ViewBuilder let detail: (Bool) -> Detail

  var body: some View {
    NativeNavigationContainer(
      workspace: workspace,
      openSettings: {
        guard let slot = workspace.settings else { return }
        let send = workspace.sender(.settings, token: slot.token)
        Task { await send(NativeAction("open")) }
      },
      serverMenu: serverMenu
    ) {
      detail(workspace.navigation != nil && !workspace.suspended)
    }
    .sheet(item: sheetBinding) { request in
      WorkspaceSheet(workspace: workspace, request: request)
    }
  }

  private var sheetBinding: Binding<WorkspacePresentation?> {
    let current = WorkspacePresentation.current(in: workspace)
    return Binding(
      get: { WorkspacePresentation.current(in: workspace) },
      set: { replacement in
        // Swiping away a request means "review later". It is never a decision.
        guard replacement == nil, let current,
          current == WorkspacePresentation.current(in: workspace)
        else { return }
        let send = workspace.sender(current.surface, token: current.id)
        Task { await send(NativeAction("dismiss")) }
      })
  }
}

private struct WorkspacePresentation: Identifiable, Equatable {
  let surface: NativeSurface
  let id: String

  @MainActor static func current(in workspace: NativeWorkspace) -> Self? {
    guard !workspace.suspended else { return nil }
    if let slot = workspace.approval { return Self(surface: .approval, id: slot.token) }
    if let slot = workspace.model, slot.state.open { return Self(surface: .model, id: slot.token) }
    if let slot = workspace.settings, slot.state.open {
      return Self(surface: .settings, id: slot.token)
    }
    return nil
  }
}

private struct WorkspaceSheet: View {
  let workspace: NativeWorkspace
  let request: WorkspacePresentation

  var body: some View {
    let send = workspace.sender(request.surface, token: request.id)
    switch request.surface {
    case .approval:
      if let slot = workspace.approval, slot.token == request.id {
        NativeApprovalSheet(state: slot.state, send: send)
      }
    case .model:
      if let slot = workspace.model, slot.token == request.id {
        NativeModelSheet(state: slot.state, send: send)
      }
    case .settings:
      if let slot = workspace.settings, slot.token == request.id {
        NativeSettingsSheet(state: slot.state, send: send)
      }
    default:
      EmptyView()
    }
  }
}

/// Reserve space in the existing dock. A sibling file, a toolbar and a queue
/// shelf remain interactive even when the active conversation is native.
struct NativeWorkspaceLayers: View {
  let workspace: NativeWorkspace

  var body: some View {
    GeometryReader { geometry in
      if let slot = workspace.transcript {
        let rect = slot.bounds(in: geometry.size) ?? .zero
        let hidden = workspace.suspended || rect.isEmpty
        NativeTranscriptView(
          state: slot.state, send: workspace.sender(.transcript, token: slot.token)
        )
        .id(slot.token)
        .frame(width: rect.width, height: rect.height)
        .clipped()
        .contentShape(Rectangle())
        .opacity(hidden ? 0 : 1)
        .allowsHitTesting(!hidden)
        .accessibilityHidden(hidden)
        .position(x: rect.midX, y: rect.midY)
      }
      // A web popover temporarily covers this editor. Its uncommitted input
      // belongs to the existing token until the matching draft echo arrives.
      if let slot = workspace.composer {
        NativeComposerLayer(workspace: workspace, slot: slot, viewport: geometry.size)
          .id(slot.token)
          .id(ObjectIdentifier(workspace.composerRecovery))
      }
    }
    .clipped()
  }
}

private struct NativeComposerLayer: View {
  let workspace: NativeWorkspace
  let slot: NativeSlot<NativeComposerState>
  let viewport: CGSize
  @State private var editingViewport: CGSize?

  var body: some View {
    let rect = slot.composerBounds(in: viewport, editingViewport: editingViewport) ?? .zero
    let hidden = workspace.suspended || rect.isEmpty
    NativeComposerView(
      state: slot.state, scope: slot.scope, recovery: workspace.composerRecovery,
      send: workspace.sender(.composer, token: slot.token),
      onEditingChanged: { editingViewport = $0 ? viewport : nil },
      suspended: hidden
    )
    .frame(width: rect.width, height: rect.height)
    .contentShape(Rectangle())
    .opacity(hidden ? 0 : 1)
    .allowsHitTesting(!hidden)
    .position(x: rect.midX, y: rect.midY)
  }
}

extension NativeSlot where State == NativeComposerState {
  // UIKit may shorten the host before WebKit moves its anchor. Keep the
  // existing responder in its column until the next in-bounds offer arrives.
  func composerBounds(in viewport: CGSize, editingViewport: CGSize?) -> CGRect? {
    guard state.ownsKeyboard, let editingViewport, editingViewport.width == viewport.width,
      viewport.height > 0, viewport.height < editingViewport.height,
      var rect = bounds(in: editingViewport), rect.maxY > viewport.height
    else { return bounds(in: viewport) }
    rect.origin.y = max(0, viewport.height - rect.height)
    return rect
  }
}
