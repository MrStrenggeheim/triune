// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI

struct NativeApprovalSheet: View {
  let state: NativeApprovalState
  let send: NativeSend

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var submission = NativeApprovalSubmission()
  @State private var expanded = true
  @State private var closing = false

  var body: some View {
    NavigationStack {
      Form {
        Section {
          Label {
            VStack(alignment: .leading) {
              Text(verbatim: state.title)
              Text(verbatim: state.requester).font(.subheadline).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
          } icon: {
            Image(systemName: "checkmark.shield").foregroundStyle(Color.accentColor)
          }
        }
        Section {
          VStack(alignment: .leading) {
            Text(verbatim: state.request).font(.title3.bold()).accessibilityAddTraits(.isHeader)
            if let reason = state.reason, !reason.isEmpty {
              Text(verbatim: reason).foregroundStyle(.secondary)
            }
          }
          .fixedSize(horizontal: false, vertical: true)
          .listRowBackground(Color.clear)
          .listRowSeparator(.hidden)
          target
        } footer: {
          Text(scopeDescription)
        }
        Section {
          if !state.canDecide || submission.unconfirmed {
            Text(
              submission.unconfirmed
                ? "Delivery unconfirmed. Close and check the request in chat."
                : "Close and review the full request in chat."
            )
          } else if submission.decision != nil {
            ProgressView("Sending decision…")
          } else {
            decisions
          }
        }
        .listRowBackground(Color.clear)
      }
      .lineLimit(nil)
      .listSectionSpacing(.compact)
      .scrollContentBackground(.hidden)
      .navigationTitle("Review request")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Close", systemImage: "xmark", role: .cancel) {
            guard !closing else { return }
            closing = true
            Task { @MainActor in
              if !(await send(NativeAction("dismiss"))) { closing = false }
            }
          }
        }
      }
      .disabled(closing)
    }
    .presentationSizing(.form)
    .presentationBackground(Color(uiColor: .systemGroupedBackground))
    .presentationDetents(typeSize >= .xxLarge ? [.large] : [.height(540), .large])
    .presentationDragIndicator(.visible)
  }

  @ViewBuilder private var target: some View {
    let label = Label {
      Text(verbatim: state.target)
        .font(.body.monospaced())
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
    } icon: {
      Image(systemName: targetSymbol).foregroundStyle(Color.accentColor)
    }
    if state.kind == .file, let details = state.details {
      DisclosureGroup(isExpanded: $expanded) {
        Text(verbatim: details).font(.callout.monospaced()).textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      } label: {
        label
      }
    } else {
      label
      if state.kind == .command, let directory = state.details {
        VStack(alignment: .leading) {
          Text("Working directory").font(.subheadline).foregroundStyle(.secondary)
          Text(verbatim: directory).font(.callout.monospaced()).textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }

  private var targetSymbol: String {
    switch state.kind {
    case .file: "doc.text"
    case .directory: "folder"
    case .command: "terminal"
    case .tool: "wrench.and.screwdriver"
    }
  }

  private var scopeDescription: LocalizedStringKey {
    switch state.kind {
    case .file: "Only this edit will be allowed."
    case .directory: "This request allows writes under the directory shown."
    case .command: "Only this command will be allowed."
    case .tool: "Only this request will be allowed."
    }
  }

  private var decisions: some View {
    let layout = typeSize >= .xxLarge ? AnyLayout(VStackLayout()) : AnyLayout(HStackLayout())
    return layout {
      Button {
        decide(.decline)
      } label: {
        Text("Decline").frame(maxWidth: .infinity)
      }
      .buttonStyle(.bordered)
      Button {
        decide(.accept)
      } label: {
        Text("Allow once")
          .foregroundStyle(DesignTokens.accentForeground(colorScheme))
          .frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent)
    }
    .controlSize(.large)
    .buttonBorderShape(.capsule)
  }

  private func decide(_ choice: NativeApprovalSubmission.Decision) {
    guard !closing, submission.begin(choice, for: state) else { return }
    let action = NativeAction(choice.rawValue, id: state.id)
    Task { @MainActor in
      if !(await send(action)) { submission.markUnconfirmed() }
    }
  }
}
