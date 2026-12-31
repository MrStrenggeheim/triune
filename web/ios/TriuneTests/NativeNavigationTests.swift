// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation
import XCTest

@testable import Triune

final class NativeNavigationTests: XCTestCase {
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
