// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation
import XCTest

@testable import Triune

#if canImport(UIKit)
  import SwiftUI
#endif

final class NativeNavigationTests: XCTestCase {
  #if canImport(UIKit)
    @MainActor
    func testViewsButtonFitsNarrowTitleSlotsWithoutWrapping() {
      let cases: [(String, LayoutDirection, DynamicTypeSize)] = [
        ("Scripted demo · Paper planes", .leftToRight, .large),
        ("عرض توضيحي · الطائرات الورقية", .rightToLeft, .accessibility2),
      ]
      for (title, direction, size) in cases {
        let button = NativeViewsButton(title: title, openViews: {})
          .environment(\.layoutDirection, direction)
          .dynamicTypeSize(size)
        let host = UIHostingController(rootView: button)
        let wide = host.sizeThatFits(in: CGSize(width: 1024, height: 200))
        let narrow = host.sizeThatFits(in: CGSize(width: 160, height: 200))
        XCTAssertGreaterThan(wide.width, 160)
        XCTAssertLessThanOrEqual(narrow.width, 160)
        XCTAssertGreaterThanOrEqual(narrow.width, 44)
        XCTAssertEqual(narrow.height, wide.height)
      }
    }
  #endif

  private func decode() throws -> NativeNavigationState {
    let source = #"""
      {
        "title":"Chat + File","filter":"mine","filters":[{"value":"mine","label":"My sessions"}],
        "loading":false,"more":true,"commands":[],"unread":2,
        "usage":[{"label":"5h","percent":24,"age":null}],
        "sections":[{"id":"Chats","title":"Chats","collapsed":false,"rows":[
          {"id":"a","title":"Café","subtitle":"Running","selected":true,"depth":0,
           "pinned":false,"archived":false,"canPin":true,"canArchive":false,"canManage":true},
          {"id":"b","title":"Notes","subtitle":"Shared session","selected":false,"depth":1,
           "pinned":false,"archived":false,"canPin":false,"canArchive":false,"canManage":false}
        ]}],
        "views":{"focused":"main","collapsed":true,"actions":[],
          "presets":[{"id":"single","label":"Single panel"}],
          "panes":[{"id":"main","name":"Top pane","edges":[],"views":[
            {"id":"a","kind":"conversation","title":"Café","selected":true,"busy":false,
             "temporary":false,"pinned":false,"canPin":true},
            {"id":"b","kind":"files","title":"Finder","selected":false,"busy":true,
             "temporary":false,"pinned":false,"canPin":true},
            {"id":"c","kind":"terminal","title":"Terminal","selected":false,"busy":false,
             "temporary":false,"pinned":true,"canPin":true}
          ]},{"id":"extra","name":"Bottom pane","edges":[],"views":[]}]
        }
      }
      """#
    return try JSONDecoder().decode(NativeNavigationState.self, from: Data(source.utf8))
  }

  func testSearchPreservesOrderAndPermissions() throws {
    let state = try decode()
    let group = try XCTUnwrap(state.sections.first)
    XCTAssertEqual(group.matching("").map(\.id), ["a", "b"])
    XCTAssertEqual(group.matching("CAFÉ").map(\.id), ["a"])
    XCTAssertEqual(group.matching("shared").map(\.id), ["b"])
    XCTAssertTrue(group.matching("private").isEmpty)
    XCTAssertFalse(group.rows.contains(where: \.canArchive))
  }

  func testBackSurvivesTemporaryFallbackAndExpansionUntilAnotherViewOpens() throws {
    let active = try XCTUnwrap(decode().views.focusedViewID)
    var navigation = NativeCompactNavigation()
    navigation.focusChanged(to: active)
    XCTAssertFalse(navigation.showsChats)
    navigation.systemChanged(showsChats: true, compact: true, active: true)
    XCTAssertTrue(navigation.showsChats)

    navigation.focusChanged(to: nil)
    navigation.systemChanged(showsChats: false, compact: true, active: false)
    navigation.systemChanged(showsChats: false, compact: false, active: true)
    navigation.focusChanged(to: active)
    XCTAssertTrue(navigation.showsChats)

    navigation.focusChanged(to: "other-chat")
    XCTAssertFalse(navigation.showsChats)
  }

  func testCompactNavigationHonorsForwardAndIgnoresInactiveBack() {
    var navigation = NativeCompactNavigation()
    navigation.systemChanged(showsChats: true, compact: true, active: false)
    XCTAssertFalse(navigation.showsChats)
    navigation.systemChanged(showsChats: true, compact: true, active: true)
    navigation.systemChanged(showsChats: false, compact: true, active: true)
    XCTAssertFalse(navigation.showsChats)
  }

  func testChatPositionFollowsIdentityThroughReorderingAndPrepending() throws {
    let order = try decode().sections.flatMap { $0.rows.map(\.id) }
    let first = try XCTUnwrap(NativeChatPosition(id: "a", order: order))
    XCTAssertEqual(first.restoredID(in: ["new", "b", "a"]), "a")
    let second = try XCTUnwrap(NativeChatPosition(id: "b", order: order))
    XCTAssertEqual(second.restoredID(in: ["b", "a"]), "b")
    XCTAssertNil(second.restoredID(in: []))
    XCTAssertEqual(second.restoredID(in: order), "b")
  }

  func testArchivedChatRestoresASurvivingNeighborOnly() throws {
    let order = ["before", "archived", "after"]
    let position = try XCTUnwrap(NativeChatPosition(id: "archived", order: order))
    XCTAssertEqual(position.restoredID(in: ["after", "before"]), "after")
    XCTAssertEqual(position.restoredID(in: ["other", "before"]), "before")
    XCTAssertNil(position.restoredID(in: ["other"]))
    XCTAssertNil(NativeChatPosition(id: "missing", order: order))
  }

  func testMoveUsesFinalTabOrderAndRejectsBusyOrMissingRows() throws {
    let state = try decode()
    let pane = try XCTUnwrap(state.views.panes.first)
    let moved = try XCTUnwrap(pane.move(from: [0], to: 3))
    XCTAssertEqual(moved.id, "a")
    XCTAssertEqual(moved.index, 2)
    XCTAssertEqual(pane.move(from: [2], to: 0)?.index, 0)
    XCTAssertNil(pane.move(from: [1], to: 0))
    XCTAssertNil(pane.move(from: [0], to: 1))
    XCTAssertNil(pane.move(from: [9], to: 1))
    XCTAssertNil(pane.move(from: [0, 2], to: 1))
    XCTAssertNil(pane.move(from: [2], to: 4))
  }

  func testPaneDestinationSurvivesTemporaryCollapse() throws {
    let views = try decode().views
    XCTAssertEqual(views.destination("extra"), "extra")
    XCTAssertEqual(views.destination("closed"), "main")
    XCTAssertEqual(views.destination(nil), "main")
  }
}
