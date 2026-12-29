// Modified for Triune.
import Foundation
import UserNotifications

@MainActor
final class NativeNotificationManager: NSObject, UNUserNotificationCenterDelegate {
  static let shared = NativeNotificationManager()

  private let center = UNUserNotificationCenter.current()
  private var activationHandler: ((ServerRoute) -> Void)?

  private override init() {
    super.init()
  }

  func start() {
    center.delegate = self
  }

  func setActivationHandler(_ handler: @escaping (ServerRoute) -> Void) {
    activationHandler = handler
  }

  func setBadgeCount(_ count: Int) {
    Task {
      // A page reporting its initial badge count must not prompt for notification access.
      let settings = await center.notificationSettings()
      guard settings.badgeSetting == .enabled else { return }
      do {
        try await center.setBadgeCount(max(0, count))
      } catch {
        NSLog("[triune] failed to set badge count: \((error as NSError).code)")
      }
    }
  }

  func notify(origin: String, title: String, body: String?, navigatePath: String?) {
    Task {
      let granted = await requestAuthorizationIfNeeded()
      guard granted else { return }

      let content = UNMutableNotificationContent()
      #if DEBUG
        content.title = title
        content.body = body ?? ""
      #else
        content.title = "Triune"
        content.body = "You have a session update."
      #endif
      content.sound = .default
      if let navigatePath, let route = ServerRoute(origin: origin, path: navigatePath) {
        content.userInfo = ["origin": route.origin, "navigatePath": route.path]
      }

      let request = UNNotificationRequest(
        identifier: "triune.\(UUID().uuidString)",
        content: content,
        trigger: nil
      )

      do {
        try await center.add(request)
      } catch {
        NSLog("[triune] failed to add notification: \((error as NSError).code)")
      }
    }
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let info = response.notification.request.content.userInfo
    let origin = info["origin"] as? String
    let path = info["navigatePath"] as? String
    Task { @MainActor in
      if let origin, let path, let route = ServerRoute(origin: origin, path: path) {
        activationHandler?(route)
      }
      completionHandler()
    }
  }

  private func requestAuthorizationIfNeeded() async -> Bool {
    #if DEBUG
      guard !ProcessInfo.processInfo.isTriuneScreenshotRun else { return false }
    #endif

    let settings = await center.notificationSettings()
    switch settings.authorizationStatus {
    case .authorized, .provisional, .ephemeral:
      return true
    case .denied:
      return false
    case .notDetermined:
      do {
        return try await center.requestAuthorization(options: [.alert, .sound, .badge])
      } catch {
        return false
      }
    @unknown default:
      return false
    }
  }
}

#if DEBUG
  extension ProcessInfo {
    fileprivate var isTriuneScreenshotRun: Bool {
      environment["TRIUNE_SCREENSHOT_APP_URL"] != nil
        || arguments.contains("-FASTLANE_SNAPSHOT")
    }
  }
#endif
