// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI

/// A compact split can pop its entire detail controller. Keep the workspace's SwiftUI
/// tree alive across that pop, including while its web view has no window.
@MainActor
final class WorkspaceHost<Content: View>: ObservableObject {
  private var controller: UIHostingController<Content>?

  func mounted(_ content: Content) -> UIHostingController<Content> {
    if let controller {
      controller.rootView = content
      return controller
    }
    let mounted = UIHostingController(rootView: content)
    // The workspace already positions its layers using the measured keyboard viewport.
    mounted.safeAreaRegions = .container
    controller = mounted
    return mounted
  }
}

private struct WorkspaceDetail<Content: View>: UIViewControllerRepresentable {
  let host: WorkspaceHost<Content>
  let content: Content

  func makeUIViewController(context: Context) -> UIHostingController<Content> {
    host.mounted(content)
  }

  func updateUIViewController(_ controller: UIHostingController<Content>, context: Context) {
    controller.rootView = content
  }
}

struct NativeNavigationContainer<Content: View, ServerMenu: View>: View {
  let workspace: NativeWorkspace
  let openSettings: () -> Void
  @ViewBuilder let serverMenu: () -> ServerMenu
  @ViewBuilder let content: () -> Content

  @StateObject private var host = WorkspaceHost<Content>()
  @State private var visibility: NavigationSplitViewVisibility = .all
  @State private var compact = NativeCompactNavigation()
  @State private var viewsToken: String?
  @State private var chatPosition: NativeChatPosition?
  @Environment(\.horizontalSizeClass) private var width

  private var slot: NativeSlot<NativeNavigationState>? {
    workspace.suspended ? nil : workspace.navigation
  }

  private var preferredColumn: Binding<NavigationSplitViewColumn> {
    guard let token = slot?.token else { return .constant(.detail) }
    return Binding(
      get: { compact.showsChats ? .sidebar : .detail },
      set: { column in
        compact.systemChanged(
          showsChats: column == .sidebar, compact: width == .compact, active: slot?.token == token)
      })
  }

  var body: some View {
    NavigationSplitView(
      columnVisibility: slot == nil ? .constant(.detailOnly) : $visibility,
      preferredCompactColumn: preferredColumn
    ) {
      if let slot {
        NativeChats(
          state: slot.state,
          send: workspace.sender(.navigation, token: slot.token),
          showDetail: { compact.showsChats = false },
          openSettings: workspace.settings == nil ? nil : openSettings,
          serverMenu: serverMenu,
          position: $chatPosition
        )
      }
    } detail: {
      WorkspaceDetail(host: host, content: content())
        .navigationTitle(slot?.state.title ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(slot == nil)
        .toolbar(slot == nil ? .hidden : .visible, for: .navigationBar)
        .toolbar {
          if let slot {
            NativeNavigationBar(
              state: slot.state,
              send: workspace.sender(.navigation, token: slot.token),
              openViews: { viewsToken = slot.token },
              openSettings: workspace.settings == nil ? nil : openSettings)
          }
        }
    }
    .navigationSplitViewStyle(.balanced)
    .onChange(of: slot?.token) { viewsToken = nil }
    .onChange(of: slot?.state.views.focusedViewID, initial: true) { _, id in
      compact.focusChanged(to: id)
    }
    .onChange(of: workspace.approval?.token) { viewsToken = nil }
    .onChange(of: workspace.model?.state.open) { viewsToken = nil }
    .onChange(of: workspace.settings?.state.open) { viewsToken = nil }
    .sheet(
      isPresented: Binding(
        get: { viewsToken != nil && viewsToken == slot?.token },
        set: { if !$0 { viewsToken = nil } })
    ) {
      if let slot, slot.token == viewsToken {
        NativeViews(state: slot.state.views, send: workspace.sender(.navigation, token: slot.token))
          .id(slot.token)
      }
    }
  }
}

struct NativeViewsButton: View {
  let title: String
  let openViews: () -> Void

  var body: some View {
    Button(action: openViews) {
      HStack {
        Text(title)
          .font(.headline)
          .lineLimit(1)
          .truncationMode(.tail)
        Image(systemName: "chevron.down")
          .font(.caption)
          .foregroundStyle(.secondary)
          .fixedSize()
          .layoutPriority(1)
      }
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(title)
    .accessibilityIdentifier("workspace-views")
    .accessibilityHint("Switch, open or split views")
  }
}

private struct NativeNavigationBar: ToolbarContent {
  let state: NativeNavigationState
  let send: NativeSend
  let openViews: () -> Void
  let openSettings: (() -> Void)?
  @State private var submitting = false

  var body: some ToolbarContent {
    ToolbarItem(placement: .title) {
      NativeViewsButton(title: state.title, openViews: openViews)
    }
    ToolbarItemGroup(placement: .topBarTrailing) {
      if let meters = state.usage {
        Button {
          perform(NativeAction("usage"))
        } label: {
          if meters.isEmpty {
            Image(systemName: "gauge.with.dots.needle.50percent")
          } else {
            VStack {
              ForEach(meters) { meter in
                ProgressView(value: min(max(meter.percent, 0), 100), total: 100)
                  .progressViewStyle(.linear)
                  .tint(meter.percent >= 100 ? .red : .accentColor)
              }
            }
            .frame(width: UIFont.preferredFont(forTextStyle: .title2).pointSize)
          }
        }
        .accessibilityLabel("Usage")
        .accessibilityIdentifier("workspace-usage")
        .accessibilityValue(
          meters.map { meter in
            "\(meter.label) \(meter.percent.rounded().formatted())% used"
              + (meter.age.map { ", reported \($0) ago" } ?? "")
          }.joined(separator: ", ")
        )
        .disabled(submitting)
      }
      Menu {
        if let parent = state.parent {
          Button("Parent chat", systemImage: "arrow.turn.up.left") {
            perform(NativeAction("parent", id: parent))
          }
        }
        Button("Search or run a command", systemImage: "magnifyingglass") {
          perform(NativeAction("palette"))
        }
        if let unread = state.unread {
          Button(unread > 0 ? "Notifications (\(unread))" : "Notifications", systemImage: "bell") {
            perform(NativeAction("notifications"))
          }
        }
        ForEach(state.commands) { command in
          Button(command.label) { perform(NativeAction("command", id: command.id)) }
        }
        Divider()
        Button("Show web controls", systemImage: "ellipsis.rectangle") {
          perform(NativeAction("web"))
        }
        if let openSettings {
          Button("Settings", systemImage: "gearshape", action: openSettings)
        }
      } label: {
        Label("More", systemImage: (state.unread ?? 0) > 0 ? "ellipsis.badge" : "ellipsis")
      }
      .disabled(submitting)
    }
  }

  private func perform(_ action: NativeAction) {
    guard !submitting else { return }
    submitting = true
    Task { @MainActor in
      _ = await send(action)
      submitting = false
    }
  }
}
