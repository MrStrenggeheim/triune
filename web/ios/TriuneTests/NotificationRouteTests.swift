// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@testable import Triune

#if canImport(JavaScriptCore)
  import JavaScriptCore
#endif

final class NotificationRouteTests: XCTestCase {
  private let origin = "https://server.example.test"
  private let first = String(repeating: "1", count: 64)
  private let second = String(repeating: "2", count: 64)

  private func tap(_ path: String, _ audience: String) throws -> RouteActivation {
    let route = try XCTUnwrap(ServerRoute(origin: origin, path: path, audience: audience))
    let info = try XCTUnwrap(route.notificationInfo)
    let restored = try XCTUnwrap(ServerRoute(identifier: "triune.\(route.id)", info: info))
    XCTAssertEqual(route, restored)
    return RouteActivation(route: restored, notification: true)
  }

  private func subscriber(_ audience: String?, listening: Bool = true) -> RouteSubscription {
    RouteSubscription(
      document: UUID(), token: "1", audience: audience, notifications: listening, links: true)
  }

  func testLoginAndLateSubscriberDrainEachMatchingTapOnce() throws {
    var queue = RouteQueue()
    let a = try tap("/c/chat-a", first)
    let b = try tap("/c/chat_b", first)
    queue.enqueue([a, a, b])
    XCTAssertNil(queue.begin())
    queue.subscribe(subscriber(nil))
    XCTAssertNil(queue.begin())
    queue.subscribe(nil)
    queue.subscribe(subscriber(first, listening: false))
    XCTAssertNil(queue.begin())
    queue.subscribe(subscriber(first))
    let delivery = try XCTUnwrap(queue.begin())
    XCTAssertEqual(delivery.activation, a)
    XCTAssertNil(queue.begin())
    XCTAssertEqual(queue.finish(delivery, receipt: a.route.id.uuidString), .delivered)
    let next = try XCTUnwrap(queue.begin())
    XCTAssertEqual(next.activation, b)
    XCTAssertEqual(queue.finish(delivery, receipt: a.route.id.uuidString), .stale)
    XCTAssertNil(queue.begin())
    XCTAssertEqual(queue.finish(next, receipt: b.route.id.uuidString), .delivered)
    XCTAssertNil(queue.begin())
  }

  func testOnlyExplicitPreDispatchRefusalCanRetry() throws {
    var queue = RouteQueue()
    let activation = try tap("/c/chat", first)
    queue.enqueue([activation])
    queue.subscribe(subscriber(first))
    let old = try XCTUnwrap(queue.begin())
    let replacement = subscriber(first)
    queue.subscribe(replacement)
    XCTAssertEqual(queue.finish(old, receipt: "unavailable"), .deferred)
    let live = try XCTUnwrap(queue.begin())
    XCTAssertEqual(live.subscription, replacement)
    XCTAssertEqual(queue.finish(old, receipt: activation.route.id.uuidString), .stale)
    XCTAssertEqual(queue.finish(live, receipt: UUID().uuidString), .unconfirmed)
    queue.subscribe(subscriber(first))
    XCTAssertNil(queue.begin())
  }

  func testKnownMismatchDiscardsInsteadOfReplayingOnSwitchBack() throws {
    var queue = RouteQueue()
    queue.enqueue([try tap("/c/old", first)])
    queue.subscribe(subscriber(second))
    queue.enqueue([try tap("/c/late", first)])
    XCTAssertNil(queue.begin())
    queue.subscribe(subscriber(first))
    XCTAssertNil(queue.begin())
  }

  func testLegacyLinksRemainSeparateFromUnboundNotifications() throws {
    var queue = RouteQueue()
    let link = try XCTUnwrap(ServerRoute(origin: origin, path: "/c/demo"))
    XCTAssertNil(link.notificationInfo)
    queue.enqueue([
      RouteActivation(route: link, notification: true),
      RouteActivation(route: link, notification: false),
    ])
    queue.subscribe(subscriber(nil))
    let delivery = try XCTUnwrap(queue.begin())
    XCTAssertFalse(delivery.activation.notification)
    XCTAssertEqual(queue.finish(delivery, receipt: link.id.uuidString), .delivered)
    queue.subscribe(subscriber(first))
    XCTAssertNil(queue.begin())
  }

  func testRejectsUnboundAndMalformedPayloads() throws {
    let id = "triune.\(UUID())"
    var info = ["origin": origin, "navigatePath": "/c/chat"]
    XCTAssertNil(ServerRoute(identifier: id, info: info))
    info["audience"] = first
    XCTAssertNil(ServerRoute(identifier: "triune.bad", info: info))
    for path in [
      "//other.test", "/login", "/c/", "/c/../secret", "/c/%2F", "/c/a#b", "/c/a?x",
      "/c/a\n", "/c/a\\b", "/c/" + String(repeating: "x", count: 1024),
    ] {
      info["navigatePath"] = path
      XCTAssertNil(ServerRoute(identifier: id, info: info))
    }
    XCTAssertNil(ServerRoute(origin: "https://u@server.test", path: "/c/chat"))
    XCTAssertNil(ServerRoute(origin: origin, path: "/c/chat", audience: "invalid"))
  }

  func testRevocationRetiresPendingAndLateTaps() throws {
    var queue = RouteQueue()
    queue.subscribe(subscriber(first))
    queue.enqueue([try tap("/c/chat", first), try tap("/c/pending", first)])
    let active = try XCTUnwrap(queue.begin())
    queue.subscribe(nil, revoked: true)
    queue.enqueue([try tap("/c/late", first)])
    queue.subscribe(subscriber(first))
    XCTAssertEqual(queue.finish(active, receipt: "unavailable"), .stale)
    XCTAssertNil(queue.begin())
    let fresh = try tap("/c/next", first)
    queue.enqueue([fresh])
    XCTAssertEqual(queue.begin()?.activation, fresh)
  }

  #if canImport(UserNotifications)
    @MainActor
    func testColdTapBeforeSceneIsBoundToMountAndViewer() throws {
      let a = try ServerURL.connectionURL(origin + "/team/")
      let b = try ServerURL.connectionURL(origin + "/other")
      let viewer = "synthetic@example.test"
      let audience = try XCTUnwrap(ServerRoute.audience(server: a, viewer: viewer))
      XCTAssertEqual(
        audience,
        ServerRoute.audience(server: try ServerURL.connectionURL(origin + "/team"), viewer: viewer))
      XCTAssertNotEqual(audience, ServerRoute.audience(server: b, viewer: viewer))
      XCTAssertNotEqual(audience, ServerRoute.audience(server: a, viewer: "other"))
      let activation = try tap("/c/first", audience)
      let request = NativeNotificationManager.request(for: activation.route)
      let content = request.content
      XCTAssertFalse(content.title.contains(viewer) || content.body.contains(viewer))
      XCTAssertFalse(String(describing: content.userInfo).contains(viewer))
      XCTAssertEqual(
        ServerRoute(identifier: request.identifier, info: content.userInfo), activation.route)
      XCTAssertTrue(NativeNotificationManager.request(for: nil).content.userInfo.isEmpty)
      let router = AppRouter()
      router.routeNotification(try XCTUnwrap(ServerRoute(origin: origin, path: "/c/unknown")))
      XCTAssertTrue(router.pending.isEmpty)
      router.routeNotification(activation.route)
      router.routeNotification(activation.route)
      XCTAssertEqual(router.takeRoutes(for: origin), [activation])
      router.routeNotification(activation.route)
      XCTAssertTrue(router.pending.isEmpty)
      router.routeNotification(try tap("/c/second", audience).route)
      XCTAssertTrue(router.takeRoutes(for: "https://other.example.test").isEmpty)
      XCTAssertTrue(router.takeRoutes(for: origin).isEmpty)
    }
  #endif

  #if canImport(JavaScriptCore)
    @MainActor
    func testInjectedSubscriptionSnapshotAndReceipt() throws {
      for distributed in [false, true] {
        let context = try XCTUnwrap(JSContext())
        context.exceptionHandler = { _, error in XCTFail(error?.toString() ?? "Script failed") }
        context.evaluateScript(
          """
          const window = globalThis, document = { addEventListener() {} };
          const events = {};
          window.addEventListener = (name, callback) => { events[name] = callback; };
          const packets = [], paths = [];
          window.webkit = { messageHandlers: { triuneNative: {
            postMessage: value => packets.push(value)
          } } };
          """)
        context.evaluateScript(TriuneWebView.nativeBridgeScript(storeRelease: distributed))
        let result = context.evaluateScript(
          """
          __triuneNativeBindRoutes("page");
          triuneNative.setRouteViewer("synthetic");
          const subscribe = () => triuneNative.onNotificationActivated(p => paths.push(p));
          const send = (packet, id) =>
            __triuneNativeActivate(packet.document, packet.token, id, true, "/c/test");
          const before = packets.at(-1);
          const remove = subscribe(), old = packets.at(-1);
          remove();
          subscribe();
          const live = packets.at(-1);
          const results = [send(before, "one"), send(old, "one"), send(live, "one"),
                           send(live, "one")];
          triuneNative.setRouteViewer(null);
          results.push(send(live, "two"));
          triuneNative.setRouteViewer("synthetic");
          results.push(send(packets.at(-1), "two"));
          events.pagehide({persisted: true});
          triuneNative.setRouteViewer(null);
          events.pageshow({persisted: true});
          results.push(send(packets.at(-1), "three"));
          triuneNative.setRoutePaused(true);
          triuneNative.setRouteViewer("synthetic");
          results.push(send(packets.at(-1), "three"));
          triuneNative.setRoutePaused(false);
          results.push(send(packets.at(-1), "three"));
          triuneNative.setRouteViewer("other");
          results.push(send(packets.at(-1), "four"));
          results.concat(paths);
          """)
        XCTAssertEqual(
          result?.toArray() as? [String],
          [
            "unavailable", "unavailable", "one", "one", "unavailable", "two", "unavailable",
            "unavailable", "three", "unavailable", "/c/test", "/c/test", "/c/test",
          ])
      }
    }
  #endif
}
