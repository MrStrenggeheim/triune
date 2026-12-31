// Modified for Triune.
import Foundation

#if canImport(UserNotifications)
  import CryptoKit
  import UserNotifications
#endif

struct ServerRoute: Equatable {
  let origin: String
  let path: String
  let id: UUID
  let audience: String?

  init?(origin: String, path: String, id: UUID = UUID(), audience: String? = nil) {
    guard let url = URL(string: origin), let host = url.host, !host.isEmpty,
      url.scheme == "https" || url.scheme == "http", url.user == nil, url.password == nil,
      url.port.map({ (1...65535).contains($0) }) ?? true,
      url.path.isEmpty, url.query == nil, url.fragment == nil,
      path.utf8.count <= 1024, path.hasPrefix("/c/"), path.count > 3,
      path.dropFirst(3).allSatisfy({
        $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_")
      })
    else { return nil }
    if let audience {
      guard audience.utf8.count == 64,
        audience.allSatisfy({ $0.isASCII && $0.isHexDigit && !$0.isUppercase })
      else { return nil }
    }
    self.origin = origin
    self.path = path
    self.id = id
    self.audience = audience
  }

  init?(identifier: String, info: [AnyHashable: Any]) {
    guard identifier.hasPrefix("triune."),
      let id = UUID(uuidString: String(identifier.dropFirst(7))),
      let origin = info["origin"] as? String, let path = info["navigatePath"] as? String,
      let audience = info["audience"] as? String
    else { return nil }
    self.init(origin: origin, path: path, id: id, audience: audience)
  }

  var notificationInfo: [String: String]? {
    guard let audience else { return nil }
    return ["origin": origin, "navigatePath": path, "audience": audience]
  }

  #if canImport(UserNotifications)
    static func audience(server: URL, viewer: String) -> String? {
      guard let origin = server.triuneOrigin, ServerURL.permitsServer(server),
        !viewer.isEmpty, viewer.utf8.count <= 1024,
        viewer.rangeOfCharacter(from: .controlCharacters) == nil
      else { return nil }
      let key = origin + OidcWebSession.mountPath(of: server) + "\0" + viewer
      return SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }
  #endif
}

struct RouteActivation: Equatable {
  let route: ServerRoute
  let notification: Bool
}

/// One snapshot describes the subscribers and viewer of a single document.
struct RouteSubscription: Equatable {
  let document: UUID
  let token: String
  let audience: String?
  let notifications: Bool
  let links: Bool
}

struct RouteQueue {
  struct Delivery: Equatable {
    let activation: RouteActivation
    let subscription: RouteSubscription
  }

  private var pending: [RouteActivation] = []
  private var sending: Delivery?
  private(set) var subscription: RouteSubscription?
  private(set) var revoked = false

  mutating func enqueue(_ routes: [RouteActivation]) {
    guard !revoked else { return }
    for activation in routes {
      if activation.notification {
        guard let audience = activation.route.audience else { continue }
        if let current = subscription?.audience, current != audience { continue }
      }
      guard !pending.contains(where: { $0.route.id == activation.route.id }) else { continue }
      pending.append(activation)
    }
  }

  mutating func subscribe(_ next: RouteSubscription?, revoked: Bool = false) {
    self.revoked = revoked
    if revoked {
      pending.removeAll()
      sending = nil
    }
    subscription = next
    if let audience = next?.audience {
      pending.removeAll { $0.notification && $0.route.audience != audience }
    }
  }

  mutating func begin() -> Delivery? {
    guard !revoked, sending == nil, let subscription else { return nil }
    guard
      let activation = pending.first(where: {
        $0.notification
          ? subscription.notifications && subscription.audience != nil : subscription.links
      })
    else { return nil }
    let delivery = Delivery(activation: activation, subscription: subscription)
    sending = delivery
    return delivery
  }

  /// Only an explicit refusal before invoking the callback is safe to retry.
  enum Result {
    case delivered, deferred, stale, unconfirmed
  }

  mutating func finish(_ delivery: Delivery, receipt: String?) -> Result {
    guard delivery == sending else { return .stale }
    sending = nil
    if receipt == "unavailable" {
      if subscription == delivery.subscription { subscription = nil }
      return .deferred
    }
    let id = delivery.activation.route.id
    pending.removeAll { $0.route.id == id }
    return receipt == id.uuidString ? .delivered : .unconfirmed
  }
}

#if canImport(UserNotifications)

  @MainActor
  final class NativeNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NativeNotificationManager()

    private let center = UNUserNotificationCenter.current()
    // The delegate may receive a cold-start response before the first scene appears.
    let router = AppRouter()

    private override init() {
      super.init()
    }

    func start() {
      center.delegate = self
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

    static func request(for route: ServerRoute?) -> UNNotificationRequest {
      let content = UNMutableNotificationContent()
      content.title = "Triune"
      content.body = "You have a session update."
      content.sound = .default
      if let info = route?.notificationInfo { content.userInfo = info }
      return UNNotificationRequest(
        identifier: "triune.\((route?.id ?? UUID()).uuidString)", content: content, trigger: nil)
    }

    func notify(route: ServerRoute?, isCurrent: @escaping @MainActor () -> Bool) {
      Task {
        guard isCurrent() else { return }
        let granted = await requestAuthorizationIfNeeded()
        guard granted, isCurrent() else { return }

        do {
          try await center.add(Self.request(for: route))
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
      let request = response.notification.request
      guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
        let route = ServerRoute(identifier: request.identifier, info: request.content.userInfo)
      else {
        completionHandler()
        return
      }
      Task { @MainActor in
        router.routeNotification(route)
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
#endif
