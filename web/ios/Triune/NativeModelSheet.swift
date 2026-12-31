// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI

struct NativeModelSheet: View {
  let state: NativeModelState
  let send: NativeSend

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var draft: NativeModelState.Selection?
  @State private var submitting = false
  @State private var rejected = false

  private var choice: NativeModelState.Selection { draft ?? state.current }
  private var efforts: [NativeModelState.Effort] {
    state.models.first { $0.id == choice.model }?.efforts ?? []
  }

  static func detents(for models: [NativeModelState.Model], typeSize: DynamicTypeSize)
    -> Set<PresentationDetent>
  {
    // Keep the sheet height stable when a different model changes the reasoning list.
    let longList = models.count > 4 || models.contains { $0.efforts.count > 4 }
    return typeSize >= .xxLarge || longList ? [.large] : [.height(480), .large]
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("Account or agent") {
          Button {
            perform(NativeAction("configure"))
          } label: {
            HStack {
              Image(systemName: "person.crop.circle")
                .foregroundStyle(Color.accentColor)
              VStack(alignment: .leading) {
                Text(state.accountOrAgent).foregroundStyle(.primary)
                if !state.harness.isEmpty && state.accountOrAgent != state.harness {
                  Text(state.harness).font(.subheadline).foregroundStyle(.secondary)
                }
              }
              .fixedSize(horizontal: false, vertical: true)
              Spacer()
              if state.loading { ProgressView() }
              Image(systemName: "chevron.right").font(.footnote).foregroundStyle(.secondary)
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityHint("Opens session settings for accounts, agents and other options.")
        }
        if typeSize >= .xxLarge {
          Section("Model") { modelRows }
          Section {
            effortRows
          } header: {
            Text("Reasoning")
          } footer: {
            footer
          }
        } else {
          Section {
            HStack(alignment: .top) {
              column { modelRows }
              column { effortRows }
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
          } header: {
            HStack {
              Text("Model").frame(maxWidth: .infinity, alignment: .leading)
              Text("Reasoning").frame(maxWidth: .infinity, alignment: .leading)
            }
          } footer: {
            footer
          }
        }
      }
      .lineLimit(nil)
      .listSectionSpacing(.compact)
      .scrollContentBackground(.hidden)
      .navigationTitle("Model & reasoning")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel", systemImage: "xmark") {
            perform(NativeAction("dismiss"))
          }
          .labelStyle(.iconOnly)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            let action = NativeAction(
              "confirm", id: choice.model, value: choice.effort, detail: state.revision)
            perform(action)
          } label: {
            Label("Apply", systemImage: "checkmark")
              .foregroundStyle(DesignTokens.accentForeground(colorScheme))
          }
          .labelStyle(.iconOnly)
          .buttonStyle(.borderedProminent)
          .disabled(!state.canConfirm(choice))
        }
      }
    }
    .disabled(submitting)
    .interactiveDismissDisabled(submitting)
    .presentationSizing(.form)
    .presentationBackground(Color(uiColor: .systemGroupedBackground))
    .presentationDetents(Self.detents(for: state.models, typeSize: typeSize))
    .presentationDragIndicator(.visible)
    .onChange(of: state.current) { draft = nil }
  }

  private var modelRows: some View {
    ForEach(state.models) { model in
      row(model.label, selected: choice.model == model.id) {
        draft = choice.selecting(model)
      }
      if typeSize < .xxLarge && model.id != state.models.last?.id { Divider() }
    }
  }

  @ViewBuilder private var effortRows: some View {
    if choice.model == nil {
      Text("Choose a model first").foregroundStyle(.secondary)
    } else if efforts.isEmpty {
      Text("No reasoning options").foregroundStyle(.secondary)
    } else {
      ForEach(efforts) { effort in
        row(effort.label, selected: choice.effort == effort.id) {
          draft = .init(model: choice.model, effort: effort.id)
        }
        if typeSize < .xxLarge && effort.id != efforts.last?.id { Divider() }
      }
    }
  }

  @ViewBuilder private var footer: some View {
    if rejected {
      Text("Couldn’t apply this choice. Check the current model and try again.")
    } else if !efforts.isEmpty && !state.canConfirm(choice) && !state.loading {
      Text("Choose a reasoning level for this model.")
    } else {
      Text("Applies to your next message.")
    }
  }

  private func column<Content: View>(@ViewBuilder rows: () -> Content) -> some View {
    GroupBox {
      LazyVStack(alignment: .leading, spacing: 0) { rows() }
    }
    .backgroundStyle(Color(uiColor: .secondarySystemGroupedBackground))
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func row(_ label: String, selected: Bool, action: @escaping () -> Void) -> some View {
    Button {
      rejected = false
      action()
    } label: {
      HStack {
        Text(label).fontWeight(selected ? .semibold : .regular)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        if selected { Image(systemName: "checkmark").accessibilityHidden(true) }
      }
      .foregroundStyle(selected ? Color.accentColor : Color.primary)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private func perform(_ action: NativeAction) {
    guard state.open, !submitting else { return }
    submitting = true
    Task { @MainActor in
      if !(await send(action)) {
        submitting = false
        rejected = true
      }
    }
  }
}
