// Modified for Triune.
import SwiftUI

@main
struct TriuneApp: App {
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var settings = SettingsStore()
  @StateObject private var router = AppRouter()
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
        .onAppear {
          NativeNotificationManager.shared.setActivationHandler { route in
            router.routeNotification(route)
          }
        }
    }
  }
}

/// Never deliver a pending navigation to a different server after a switch.
struct ServerRoute: Equatable {
  let origin: String
  let path: String

  init?(origin: String, path: String) {
    guard !origin.isEmpty, path.hasPrefix("/"), !path.hasPrefix("//"),
      !path.contains("\\"),
      !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
    else { return nil }
    self.origin = origin
    self.path = path
  }
}

@MainActor
final class AppRouter: ObservableObject {
  @Published private(set) var pendingNotification: ServerRoute?
  @Published private(set) var pendingOpen: ServerRoute?

  func routeNotification(_ route: ServerRoute) {
    pendingNotification = route
  }

  func consumeNotificationPath(for origin: String?) -> String? {
    defer { pendingNotification = nil }
    return pendingNotification?.origin == origin ? pendingNotification?.path : nil
  }

  func requestOpenPath(_ path: String, origin: String) {
    pendingOpen = ServerRoute(origin: origin, path: path)
  }

  func consumeOpenPath(for origin: String?) -> String? {
    defer { pendingOpen = nil }
    return pendingOpen?.origin == origin ? pendingOpen?.path : nil
  }
}
