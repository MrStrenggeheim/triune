// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI

struct NativeChats<ServerMenu: View>: View {
  let state: NativeNavigationState
  let send: NativeSend
  let showDetail: () -> Void
  let openSettings: (() -> Void)?
  let serverMenu: () -> ServerMenu
  @Binding var firstRow: Int?
  @State private var query = ""
  @State private var submitting = false
  @State private var rejected = false
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.horizontalSizeClass) private var width

  var body: some View {
    ScrollViewReader { reader in
      chats.onAppear {
        let rows = state.sections.flatMap(\.rows)
        if let firstRow, firstRow > 0, rows.indices.contains(firstRow) {
          reader.scrollTo(rows[firstRow].id, anchor: .top)
        }
      }
    }
  }

  private var chats: some View {
    List {
      if !query.isEmpty {
        Button("Search all chats", systemImage: "magnifyingglass") { search() }
      }
      ForEach(state.sections) { group in
        let rows = group.matching(query)
        if query.isEmpty || !rows.isEmpty {
          Section {
            ForEach(rows) { row in
              chat(row)
                .id(row.id)
                .onGeometryChange(for: Bool.self) { geometry in
                  let frame = geometry.frame(in: .scrollView)
                  return frame.minY <= 0 && frame.maxY > 0
                } action: { atTop in
                  if atTop && query.isEmpty {
                    firstRow = state.sections.flatMap(\.rows).firstIndex { $0.id == row.id }
                  }
                }
            }
          } header: {
            Button {
              perform(NativeAction("group", id: group.id))
            } label: {
              Label(group.title, systemImage: group.collapsed ? "chevron.right" : "chevron.down")
                .font(.subheadline.weight(.semibold))
            }
            .accessibilityValue(group.collapsed ? "Collapsed" : "Expanded")
          }
        }
      }
      if state.loading {
        ProgressView("Loading chats")
      } else if state.more {
        Button("Load more chats") { perform(NativeAction("moreChats")) }
      } else if state.sections.allSatisfy({ $0.rows.isEmpty && !$0.collapsed }) {
        Text("No chats").foregroundStyle(.secondary)
      }
      if rejected {
        Text("This action is no longer available. Check the current chat.")
          .foregroundStyle(.secondary)
      }
      Section {
        if query.isEmpty {
          Button("Search all chats", systemImage: "magnifyingglass") { search() }
        }
        Button("All sidebar controls", systemImage: "sidebar.left") {
          perform(NativeAction("sidebar"))
        }
        if let openSettings {
          Button("Settings", systemImage: "gearshape", action: openSettings)
        }
      }
    }
    .listStyle(.insetGrouped)
    .navigationTitle("Chats")
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always))
    .onSubmit(of: .search, search)
    .toolbar {
      ToolbarItem(placement: .topBarLeading) { serverMenu() }
      ToolbarItemGroup(placement: .topBarTrailing) {
        Menu {
          ForEach(state.filters) { filter in
            Button {
              perform(NativeAction("filter", id: filter.id))
            } label: {
              if filter.id == state.filter {
                Label(filter.label, systemImage: "checkmark")
              } else {
                Text(filter.label)
              }
            }
          }
          Divider()
          Button("Group, sort and manage chats", systemImage: "sidebar.left") {
            perform(NativeAction("sidebar"))
          }
        } label: {
          Label("Filter chats", systemImage: "line.3.horizontal.decrease")
        }
        Button("New chat", systemImage: "square.and.pencil") {
          perform(NativeAction("newChat"))
        }
      }
    }
    .disabled(submitting)
  }

  private func chat(_ row: NativeNavigationState.Chat) -> some View {
    HStack {
      if let expanded = row.expanded {
        Button(
          expanded ? "Collapse subchats" : "Expand subchats",
          systemImage: expanded ? "chevron.down" : "chevron.right"
        ) {
          perform(NativeAction("branch", id: row.id))
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.borderless)
      }
      Button {
        perform(NativeAction("chat", id: row.id))
      } label: {
        HStack {
          if row.depth > 0 {
            Image(systemName: "arrow.turn.down.right").foregroundStyle(.secondary)
          }
          indicator(row)
          VStack(alignment: .leading) {
            HStack(alignment: .firstTextBaseline) {
              Text(row.title).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
              Spacer()
              if !typeSize.isAccessibilitySize { updated(row) }
            }
            if !row.subtitle.isEmpty {
              Text(row.subtitle)
                .font(.subheadline).foregroundStyle(.secondary)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            }
            if typeSize.isAccessibilitySize { updated(row) }
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityAddTraits(row.selected ? .isSelected : [])
    }
    .listRowBackground(row.selected && width == .regular ? Color.accentColor.opacity(0.15) : nil)
    .swipeActions(edge: .leading, allowsFullSwipe: false) { pin(row) }
    .swipeActions(edge: .trailing, allowsFullSwipe: false) { archive(row) }
    .contextMenu { rowActions(row) }
    .accessibilityActions { rowActions(row) }
  }

  @ViewBuilder private func updated(_ row: NativeNavigationState.Chat) -> some View {
    if let seconds = row.updated {
      let date = Date(timeIntervalSince1970: seconds)
      Text(date, style: Calendar.current.isDateInToday(date) ? .time : .date)
        .font(.caption).foregroundStyle(.secondary)
    }
  }

  @ViewBuilder private func indicator(_ row: NativeNavigationState.Chat) -> some View {
    if row.pinned {
      Image(systemName: "pin").foregroundStyle(.tint).accessibilityLabel("Pinned")
    } else if row.status == "draft" {
      Image(systemName: "pencil").foregroundStyle(.secondary).accessibilityHidden(true)
    } else if row.status == "unseen" {
      Image(systemName: "circle.fill").font(.caption2).foregroundStyle(.tint)
        .accessibilityHidden(true)
    } else if let status = row.status {
      Image(systemName: "circle.fill")
        .font(.caption2)
        .foregroundStyle(status == "running" || status == "starting" ? Color.green : Color.orange)
        .accessibilityHidden(true)
    } else {
      Image(systemName: "message").foregroundStyle(.secondary).accessibilityHidden(true)
    }
  }

  @ViewBuilder private func pin(_ row: NativeNavigationState.Chat) -> some View {
    if row.canPin {
      Button(row.pinned ? "Unpin" : "Pin", systemImage: row.pinned ? "pin.slash" : "pin") {
        perform(NativeAction(row.pinned ? "unpinChat" : "pinChat", id: row.id))
      }
      .tint(.accentColor)
    }
  }

  @ViewBuilder private func archive(_ row: NativeNavigationState.Chat) -> some View {
    if row.canArchive {
      Button(row.archived ? "Unarchive" : "Archive", systemImage: "archivebox") {
        perform(NativeAction(row.archived ? "restoreChat" : "archiveChat", id: row.id))
      }
      .tint(.orange)
    }
  }

  @ViewBuilder private func rowActions(_ row: NativeNavigationState.Chat) -> some View {
    pin(row)
    archive(row)
    if row.canManage {
      Button("More actions", systemImage: "ellipsis") {
        perform(NativeAction("chatMenu", id: row.id))
      }
    }
  }

  private func search() {
    perform(NativeAction("search", value: query))
  }

  private func perform(_ action: NativeAction) {
    guard !submitting else { return }
    submitting = true
    rejected = false
    Task { @MainActor in
      defer { submitting = false }
      guard await send(action) else {
        rejected = true
        return
      }
      switch action.type {
      case "chat", "newChat", "sidebar", "chatMenu", "search": showDetail()
      default: break
      }
    }
  }
}
