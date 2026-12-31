// Modified for Triune.
import Combine
import Foundation
import WebKit

enum WebViewMode: String {
  case chat
  case terminal
}

@MainActor
final class WebViewModel: ObservableObject {
  let workspace = NativeWorkspace()
  @Published var currentURL: URL?
  @Published var isLoading = false
  @Published var isAuthenticating = false
  /// Covers the previous server's page while the next server is prepared.
  @Published var hidesPage = false
  var cancelAuthentication: (() -> Void)?
  var signOut: (() -> Void)?
  #if DEBUG
    /// Set only while a native-OIDC connection is attached; answers with what to expect next.
    var injectOidcDebugFault: ((OidcDebugFault) async -> String)?
  #endif
  @Published var serverSwitcherHidden = true

  /// Whether the native Chat/Terminal switcher should be shown. The web app owns
  /// this truth and pushes it via `setViewMode`; we only render when it asks us to.
  @Published var bottomBarVisible = false
  /// Currently selected mode, kept in sync with the web app in both directions.
  @Published var viewMode: WebViewMode = .chat
  /// Whether the Terminal option is selectable (web is connected to a session).
  @Published var terminalEnabled = false
  /// Terminal is booting but not yet openable — drives a spinner on the segment.
  @Published var terminalStartingUp = false

  weak var webView: WKWebView?

  /// Reveal the native menu if the page never sets the switcher visibility.
  private static let bridgeLivenessTimeout: TimeInterval = 6

  private var serverSwitcherWatchdog: Task<Void, Never>?

  func reload() {
    webView?.reload()
  }

  /// Arm (or re-arm) the liveness watchdog. Called whenever a navigation
  /// begins. The switcher has just been hidden for the load; if the page never
  /// claims it back over the bridge, the watchdog reveals it as an escape hatch.
  func armServerSwitcherWatchdog() {
    serverSwitcherWatchdog?.cancel()
    serverSwitcherWatchdog = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(Self.bridgeLivenessTimeout * 1_000_000_000))
      guard !Task.isCancelled, let self else { return }
      self.serverSwitcherHidden = false
      self.serverSwitcherWatchdog = nil
    }
  }

  /// Stop waiting once the page sets visibility or the connection ends.
  func cancelServerSwitcherWatchdog() {
    serverSwitcherWatchdog?.cancel()
    serverSwitcherWatchdog = nil
  }

  private var routes = RouteQueue()
  var routesRevoked: Bool { routes.revoked }
  private(set) var routeDocument = UUID()
  var routeAdmitted: (() -> Bool)?
  var subscription: RouteSubscription? { routes.subscription }

  func resetRoutes(discardPending: Bool = false) {
    routeDocument = UUID()
    routes.subscribe(nil, revoked: discardPending)
  }

  func bindRoutes() {
    guard routeAdmitted?() == true else { return }
    webView?.evaluateJavaScript(
      "window.__triuneNativeBindRoutes?.(\(Self.javascriptString(routeDocument.uuidString)))")
  }

  func updateRoutes(_ state: RouteSubscription, revoked: Bool) {
    guard state.document == routeDocument else { return }
    routes.subscribe(state, revoked: revoked)
    dispatchRoutes()
  }

  func enqueueRoutes(_ activations: [RouteActivation]) {
    guard !routes.revoked else { return }
    routes.enqueue(activations)
    dispatchRoutes()
  }

  func dispatchRoutes() {
    guard !isLoading, !isAuthenticating, !hidesPage, routeAdmitted?() == true,
      let webView, let delivery = routes.begin()
    else { return }
    let route = delivery.activation.route
    let target = delivery.subscription
    Task { @MainActor [weak self, weak webView] in
      guard let self else { return }
      var receipt: String? = "unavailable"
      if let webView, self.webView === webView, self.routeAdmitted?() == true,
        self.subscription == target, !self.isAuthenticating, !self.hidesPage, !self.isLoading
      {
        do {
          receipt =
            try await webView.callAsyncJavaScript(
              "return window.__triuneNativeActivate?.(doc, token, id, notification, path)",
              arguments: [
                "doc": target.document.uuidString, "token": target.token, "id": route.id.uuidString,
                "notification": delivery.activation.notification, "path": route.path,
              ], in: nil, contentWorld: .page
            ) as? String
        } catch {
          // A lost reply after invocation is ambiguous. Never navigate twice.
          receipt = nil
        }
      }
      if self.routes.finish(delivery, receipt: receipt) == .unconfirmed {
        NSLog("[triune] route delivery could not be confirmed")
      }
      self.dispatchRoutes()
    }
  }

  /// Push the footprint (in CSS px, excluding the OS safe area which the web
  /// layer adds via `env()`) of the native floating bars to the web app. The
  /// web side folds these into its `--triune-inset-*` variables so page
  /// content reserves the right amount of space — making native bar dimensions
  /// the single source of truth instead of magic numbers duplicated in CSS.
  func emitInsets(topBar: CGFloat, bottomBar: CGFloat) {
    let script =
      "window.__triuneNativeEmitInsets?.(\(jsNumber(topBar)), \(jsNumber(bottomBar)));"
    webView?.evaluateJavaScript(script)
  }

  /// Settle the page's pending `signOutOfServer()` calls.
  func emitSignOutResult(_ handled: Bool) {
    webView?.evaluateJavaScript("window.__triuneNativeEmitSignOutResult?.(\(handled));")
  }

  /// Tell the web app the user tapped a segment in the native switcher.
  func emitViewModeChanged(_ mode: WebViewMode) {
    let script =
      "window.__triuneNativeEmitViewModeChanged?.(\(Self.javascriptString(mode.rawValue)));"
    webView?.evaluateJavaScript(script)
  }

  func emitSidebarDrag(phase: String, progress: Double) {
    let clamped = max(0, min(1, progress))
    let script =
      "window.__triuneNativeEmitSidebarDrag?.(\(Self.javascriptString(phase)), \(clamped));"
    webView?.evaluateJavaScript(script)
  }

  /// Format a CGFloat as a bare JS number literal (no units, finite-guarded).
  private func jsNumber(_ value: CGFloat) -> String {
    guard value.isFinite else { return "0" }
    return String(format: "%g", Double(value))
  }

  nonisolated static func javascriptString(_ value: String) -> String {
    guard let data = try? JSONEncoder().encode(value),
      let encoded = String(data: data, encoding: .utf8)
    else {
      return "\"\""
    }
    return encoded
  }
}
