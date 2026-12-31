// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI

struct NativeSettingsSheet: View {
  let state: NativeSettingsState
  let send: NativeSend

  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var sending = false
  @State private var failed = false

  var body: some View {
    NavigationStack {
      Form {
        Section("Appearance") {
          if let theme = state.theme {
            Picker("Mode", selection: selection(theme, action: "theme")) {
              Text("System").tag(NativeSettingsState.Mode.system)
              Text("Light").tag(NativeSettingsState.Mode.light)
              Text("Dark").tag(NativeSettingsState.Mode.dark)
            }
          }
          let comfortable = Text("Comfortable")
          let compact = Text("Compact")
          Picker("List density", selection: selection(state.density, action: "density")) {
            comfortable
              .accessibilityIdentifier("settings-density-comfortable")
              .tag(NativeSettingsState.Density.comfortable)
            compact
              .accessibilityIdentifier("settings-density-compact")
              .tag(NativeSettingsState.Density.compact)
          }
          .pickerStyle(.menu)
          .accessibilityIdentifier("settings-density")
          .accessibilityValue(state.density == .comfortable ? comfortable : compact)
        }
        Section {
          Button("Open full settings", systemImage: "gearshape") {
            perform(NativeAction("full"))
          }
        }
      }
      .navigationTitle("Settings")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Close", systemImage: "xmark") {
            perform(NativeAction("dismiss"))
          }
          .labelStyle(.iconOnly)
        }
      }
    }
    .disabled(sending)
    .interactiveDismissDisabled(sending)
    .presentationDetents(typeSize >= .xxLarge ? [.large] : [.medium, .large])
    .presentationDragIndicator(.visible)
    .alert("Settings unavailable", isPresented: $failed) {
      Button("OK", role: .cancel) {}
    } message: {
      Text("Try again or open Settings from the workspace.")
    }
  }

  private func selection<Value: RawRepresentable & Equatable>(
    _ current: Value, action: String
  ) -> Binding<Value> where Value.RawValue == String {
    Binding(
      get: { current },
      set: { next in
        guard next != current else { return }
        perform(NativeAction(action, value: next.rawValue))
      })
  }

  private func perform(_ action: NativeAction) {
    guard state.open, !sending else { return }
    sending = true
    Task { @MainActor in
      failed = !(await send(action))
      sending = false
    }
  }
}
