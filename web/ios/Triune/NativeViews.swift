// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI

struct NativeViews: View {
  let state: NativeNavigationState.Views
  let send: NativeSend
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var destination: String?
  @State private var submitting = false
  @State private var rejected = false

  private var target: String { state.destination(destination) }

  var body: some View {
    NavigationStack {
      List {
        ForEach(state.panes) { pane in
          Section(state.panes.count == 1 ? "Open views" : pane.name) {
            if pane.views.isEmpty {
              Button("Empty pane", systemImage: "square") { destination = pane.id }
            }
            ForEach(pane.views) { view in
              row(view, in: pane)
                .moveDisabled(view.busy)
            }
            .onMove { offsets, boundary in
              if let move = pane.move(from: offsets, to: boundary) {
                perform(
                  NativeAction(
                    "move", id: move.id, value: pane.id,
                    detail: pane.id, index: move.index))
              }
            }
          }
        }
        if !state.presets.isEmpty || state.panes.count == 1 {
          Section("Layout") {
            if state.panes.count == 1 {
              HStack {
                Label("Single panel", systemImage: "square")
                Spacer()
                Image(systemName: "checkmark")
              }
              .foregroundStyle(.tint)
              .accessibilityAddTraits(.isSelected)
            }
            ForEach(state.presets) { preset in
              Button(preset.label, systemImage: symbol(preset.id)) {
                perform(NativeAction("layout", id: preset.id), leave: true)
              }
            }
          }
        }
        if !state.actions.isEmpty {
          Section {
            if state.panes.count > 1 {
              Picker("Open in", selection: Binding(get: { target }, set: { destination = $0 })) {
                ForEach(state.panes) { pane in Text(pane.name).tag(pane.id) }
              }
            }
            Menu {
              ForEach(state.actions) { action in
                Button(action.label) {
                  perform(NativeAction("open", id: action.id, value: target), leave: true)
                }
              }
            } label: {
              Label("Open another view", systemImage: "plus")
            }
          }
        }
        if rejected {
          Text("The workspace changed. Check the current views and try again.")
            .foregroundStyle(.secondary)
        }
      }
      .navigationTitle("Views")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Done", systemImage: "xmark") { dismiss() }
            .labelStyle(.iconOnly)
        }
        if state.panes.contains(where: { $0.views.count > 1 }) {
          ToolbarItem(placement: .primaryAction) { EditButton() }
        }
      }
    }
    .disabled(submitting)
    .interactiveDismissDisabled(submitting)
    .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private func row(_ view: NativeNavigationState.Tab, in pane: NativeNavigationState.Pane)
    -> some View
  {
    let selected = view.selected && pane.id == target
    return HStack {
      Button {
        if state.panes.count > 1 && view.selected && !state.collapsed {
          destination = pane.id
        } else {
          perform(NativeAction("select", id: view.id, value: pane.id), leave: true)
        }
      } label: {
        HStack {
          Label(view.title, systemImage: symbol(view.kind))
          Spacer()
          if view.pinned { Image(systemName: "pin").accessibilityLabel("Pinned") }
          if selected { Image(systemName: "checkmark") }
        }
        .contentShape(Rectangle())
        .foregroundStyle(selected ? Color.accentColor : Color.primary)
      }
      .buttonStyle(.plain)
      .accessibilityAddTraits(selected ? .isSelected : [])
      if view.busy {
        ProgressView()
      } else {
        Menu {
          actions(view, in: pane)
        } label: {
          Label("Actions for \(view.title)", systemImage: "ellipsis").labelStyle(.iconOnly)
        }
      }
    }
    .disabled(view.busy)
    .contextMenu { actions(view, in: pane) }
  }

  @ViewBuilder private func actions(
    _ view: NativeNavigationState.Tab, in pane: NativeNavigationState.Pane
  ) -> some View {
    if view.canPin {
      Button(view.pinned ? "Unpin" : "Pin", systemImage: view.pinned ? "pin.slash" : "pin") {
        perform(NativeAction(view.pinned ? "unpin" : "pin", id: view.id, value: pane.id))
      }
    }
    if view.temporary {
      Button("Keep open", systemImage: "bookmark") {
        perform(NativeAction("keep", id: view.id, value: pane.id))
      }
    }
    if let index = pane.views.firstIndex(of: view) {
      if index > 0 {
        Button("Move up", systemImage: "arrow.up") {
          perform(
            NativeAction(
              "move", id: view.id, value: pane.id,
              detail: pane.id, index: index - 1))
        }
      }
      if index + 1 < pane.views.count {
        Button("Move down", systemImage: "arrow.down") {
          perform(
            NativeAction(
              "move", id: view.id, value: pane.id,
              detail: pane.id, index: index + 1))
        }
      }
    }
    ForEach(state.panes.filter { $0.id != pane.id }) { targetPane in
      Button("Move to \(targetPane.name.lowercased())") {
        perform(NativeAction("move", id: view.id, value: pane.id, detail: targetPane.id))
      }
    }
    ForEach(pane.edges, id: \.self) { edge in
      Button("Split \(edge == "bottom" ? "down" : edge == "top" ? "up" : edge)") {
        perform(NativeAction("split", id: view.id, value: pane.id, detail: edge), leave: true)
      }
    }
    Divider()
    Button("Close view", systemImage: "xmark", role: .destructive) {
      // Reveal the original editor before React asks whether to discard a dirty resource.
      perform(NativeAction("close", id: view.id, value: pane.id), leave: true)
    }
  }

  private func perform(_ action: NativeAction, leave: Bool = false) {
    guard !submitting else { return }
    submitting = true
    if leave { dismiss() }
    Task { @MainActor in
      rejected = !(await send(action))
      submitting = false
    }
  }

  private func symbol(_ kind: String) -> String {
    switch kind {
    case "conversation": "message"
    case "files": "folder"
    case "terminal", "agent-terminal": "terminal"
    case "single": "square"
    case "columns": "rectangle.split.2x1"
    case "thirds": "rectangle.split.3x1"
    case "rows": "rectangle.split.1x2"
    case "grid": "square.grid.2x2"
    case "browser": "globe"
    default: "doc.text"
    }
  }
}
