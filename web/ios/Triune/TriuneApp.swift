// Modified for Triune.
import SwiftUI

@main
struct TriuneApp: App {
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var settings = SettingsStore()
  @StateObject private var router = NativeNotificationManager.shared.router
  @StateObject private var managedConfiguration = ManagedConfigurationProvider()

  init() {
    NativeNotificationManager.shared.start()
  }

  var body: some Scene {
    WindowGroup {
      AppRootView()
        .environmentObject(settings)
        .environmentObject(router)
        .environmentObject(managedConfiguration)
        #if !DEBUG
          .overlay {
            if scenePhase != .active {
              Color(uiColor: DesignTokens.nativeBackground).ignoresSafeArea()
            }
          }
        #endif
    }
  }
}

@MainActor
final class AppRouter: ObservableObject {
  @Published private(set) var pending: [RouteActivation] = []
  private var received: [UUID] = []

  func routeNotification(_ route: ServerRoute) {
    guard !received.contains(route.id) else { return }
    received.append(route.id)
    if received.count > 128 { received.removeFirst() }
    pending.append(RouteActivation(route: route, notification: true))
  }

  func requestOpenPath(_ path: String, origin: String) {
    guard let route = ServerRoute(origin: origin, path: path) else { return }
    pending.append(RouteActivation(route: route, notification: false))
  }

  func takeRoutes(for origin: String?) -> [RouteActivation] {
    guard !pending.isEmpty else { return [] }
    defer { pending.removeAll() }
    return pending.filter { $0.route.origin == origin }
  }

  // Origin-only consumers cannot take a viewer-bound notification.
  func consumeNotificationPath(for origin: String?) -> String? {
    consumeLegacyPath(for: origin, notification: true)
  }

  func consumeOpenPath(for origin: String?) -> String? {
    consumeLegacyPath(for: origin, notification: false)
  }

  private func consumeLegacyPath(for origin: String?, notification: Bool) -> String? {
    guard
      let index = pending.firstIndex(where: {
        $0.notification == notification && $0.route.audience == nil
      })
    else { return nil }
    let route = pending.remove(at: index).route
    return route.origin == origin ? route.path : nil
  }
}
