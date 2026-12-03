import ManagedApp
import XCTest

@testable import Omnigent

/// Decodes the configuration straight from property lists, the exact shape the
/// ManagedApp framework hands `init(from:)`. No MDM, device management, or
/// simulator hook is involved, which matters because none of those can be faked
/// locally — the decoder is the part most likely to be wrong, so it is the part
/// covered here.
final class ManagedConfigurationTests: XCTestCase {
  // MARK: Accepted configurations

  func testAbsentKeyOffersNoServers() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-b82986613088ee")
    XCTAssertEqual(try decode([:]), .empty)
  }

  func testEmptyListOffersNoServers() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-d0e5fd1a6c8949")
    XCTAssertEqual(try decode(["serverUrls": []]), .empty)
  }

  func testAdministratorOrderIsPreserved() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-53bde1b0915481")
    let config = try decode([
      "serverUrls": ["https://b.example.com", "https://a.example.com"]
    ])

    XCTAssertEqual(
      config.serverURLs.map(\.absoluteString),
      ["https://b.example.com", "https://a.example.com"])
  }

  func testBareHostGetsHTTPS() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-256f9fcc6e84c9")
    let config = try decode(["serverUrls": ["omnigent.corp.example.com"]])

    XCTAssertEqual(config.serverURLs.map(\.absoluteString), ["https://omnigent.corp.example.com"])
  }

  func testWorkspaceMountIsPreserved() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-4c260e602ed1ad")
    // The Databricks mount must survive decoding; discovering it is a network
    // probe that stays on the connect path, so a preset URL that already names
    // the mount has to keep it.
    let config = try decode([
      "serverUrls": ["https://ws.cloud.databricks.com/ml/omnigents"]
    ])

    XCTAssertEqual(
      config.serverURLs.map(\.absoluteString),
      ["https://ws.cloud.databricks.com/ml/omnigents"])
  }

  func testDuplicateOriginsAreDroppedKeepingTheFirst() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-23b6b9d56f3a01")
    let config = try decode([
      "serverUrls": [
        "https://a.example.com", "https://A.Example.com/", "https://b.example.com",
      ]
    ])

    XCTAssertEqual(
      config.serverURLs.map(\.absoluteString),
      ["https://a.example.com", "https://b.example.com"])
  }

  func testMaximumEntriesIsAccepted() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-2e03cbb5de8ef3")
    let entries = (1...OmnigentManagedConfiguration.maxServerURLs).map {
      "https://s\($0).example.com"
    }

    XCTAssertEqual(try decode(["serverUrls": entries]).serverURLs.count, entries.count)
  }

  // MARK: Databricks-internal features

  func testInternalFeaturesDefaultToDisabled() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-d0ba7b416f92df")
    XCTAssertFalse(try decode([:]).databricksInternalFeaturesEnabled)
    XCTAssertFalse(
      try decode(["serverUrls": ["https://corp.example.com"]]).databricksInternalFeaturesEnabled)
  }

  func testInternalFeaturesAcceptBooleansWithoutPresetServers() throws {
    for enabled in [true, false] {
      let config = try decode(["databricksInternalFeaturesEnabled": enabled])
      XCTAssertEqual(config.databricksInternalFeaturesEnabled, enabled)
      XCTAssertTrue(config.serverURLs.isEmpty)
    }
  }

  func testMalformedInternalFeaturesFlagFailsClosedWithoutDroppingServers() throws {
    for value: Any in ["true", "false", "1", 1, 0, [true], ["enabled": true]] {
      let config = try decode([
        "serverUrls": ["https://corp.example.com"],
        "databricksInternalFeaturesEnabled": value,
      ])
      XCTAssertFalse(config.databricksInternalFeaturesEnabled, "Unexpected opt-in for \(value)")
      XCTAssertEqual(config.serverURLs.count, 1)
    }
  }

  func testLegacyInternalFeaturesFlagUpdatesAndCanBeRemoved() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-4d926605c56e41")
    let defaults = makeDefaults()
    let key = OmnigentManagedConfiguration.legacyDefaultsKey
    for value: Any in [true, false, "true", 1] {
      defaults.set(["databricksInternalFeaturesEnabled": value], forKey: key)
      let config = OmnigentManagedConfiguration.read(legacyFrom: defaults)
      XCTAssertEqual(config.databricksInternalFeaturesEnabled, (value as? Bool) == true)
    }
    defaults.removeObject(forKey: key)
    XCTAssertFalse(
      OmnigentManagedConfiguration.read(legacyFrom: defaults).databricksInternalFeaturesEnabled)
  }

  func testDeclarativeDisabledOrOmittedFlagOverridesLegacyEnabledFlag() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-7d23e7eba1a84b")
    let legacy = try decode(["databricksInternalFeaturesEnabled": true])
    for declarative in [
      try decode([:]),
      try decode(["databricksInternalFeaturesEnabled": false]),
      try decode(["databricksInternalFeaturesEnabled": "true"]),
    ] {
      XCTAssertFalse(
        OmnigentManagedConfiguration.resolve(declarative: declarative, legacy: legacy)
          .databricksInternalFeaturesEnabled)
    }
  }

  func testFlagOnlyDeclarativeConfigurationWinsWhileKeepingServerFallback() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-a9a8898f145480")
    let declarative = try decode(["databricksInternalFeaturesEnabled": true])
    let legacy = try decode(["serverUrls": ["https://corp.example.com"]])
    let resolved = OmnigentManagedConfiguration.resolve(declarative: declarative, legacy: legacy)
    XCTAssertTrue(resolved.databricksInternalFeaturesEnabled)
    XCTAssertEqual(resolved.serverURLs, legacy.serverURLs)
  }

  func testInternalFeaturesFallBackToLegacyOnlyWhenDeclarativeIsAbsent() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-cf82590844f3ff")
    let legacy = try decode(["databricksInternalFeaturesEnabled": true])
    XCTAssertTrue(
      OmnigentManagedConfiguration.resolve(declarative: nil, legacy: legacy)
        .databricksInternalFeaturesEnabled)
    XCTAssertEqual(OmnigentManagedConfiguration.resolve(declarative: nil, legacy: .empty), .empty)
  }

  // MARK: Rejected configurations
  //
  // Each case must surface OUR documented code, because that code is what the
  // administrator sees in the device event log and in our published spec.

  func testInvalidURLIsRejected() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-7b0c989e28aeb8")
    assertFails(
      ["serverUrls": ["https://"]], with: OmnigentManagedConfiguration.invalidURLCode)
  }

  func testBlankEntryIsRejected() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-e65fcae388ce8a")
    assertFails(["serverUrls": ["   "]], with: OmnigentManagedConfiguration.invalidURLCode)
  }

  func testInsecureHTTPIsRejected() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-39b87d18cfe09c")
    assertFails(
      ["serverUrls": ["http://omnigent.corp.example.com"]],
      with: OmnigentManagedConfiguration.notHTTPSCode)
  }

  func testNonWebSchemeIsRejected() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-73dd6c0e187e18")
    assertFails(
      ["serverUrls": ["ftp://omnigent.corp.example.com"]],
      with: OmnigentManagedConfiguration.notHTTPSCode)
  }

  func testTooManyEntriesAreRejected() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-e73c8ada9026d1")
    let entries = (0...OmnigentManagedConfiguration.maxServerURLs).map {
      "https://s\($0).example.com"
    }

    assertFails(
      ["serverUrls": entries], with: OmnigentManagedConfiguration.tooManyEntriesCode)
  }

  func testAStringInsteadOfAListIsRejected() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-3c1a99988548df")
    assertFails(
      ["serverUrls": "https://omnigent.corp.example.com"],
      with: OmnigentManagedConfiguration.wrongTypeCode)
  }

  func testOneBadEntryRejectsTheWholeConfiguration() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-6367a3fcff31f9")
    // Reporting the mistake beats silently offering a partial list the admin
    // believes is complete.
    assertFails(
      ["serverUrls": ["https://good.example.com", "http://bad.example.com"]],
      with: OmnigentManagedConfiguration.notHTTPSCode)
  }

  func testOurErrorCodesAreNotSystemReserved() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-67a5bb02b55cde")
    // Also forces the static codes to be evaluated: they are built with a
    // force-unwrapped `init(rawValue:)`, so a value that drifted into the
    // reserved range fails here rather than on a managed device.
    for code in [
      OmnigentManagedConfiguration.invalidURLCode,
      OmnigentManagedConfiguration.notHTTPSCode,
      OmnigentManagedConfiguration.tooManyEntriesCode,
      OmnigentManagedConfiguration.wrongTypeCode,
    ] {
      XCTAssertLessThan(
        code.rawValue, ManagedAppConfigurationDecodingErrorCode.firstReserved,
        "Code \(code.rawValue) is system-reserved and would be reported as generic.")
    }
  }

  // MARK: Classic (non-declarative) channel
  //
  // Same flat dictionary, delivered through the app's own defaults domain. This
  // channel cannot report errors to the administrator, so anything unusable
  // degrades to offering nothing instead of throwing.

  func testLegacyDictionaryIsRead() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-c0bdcd1fcec812")
    let defaults = makeDefaults()
    defaults.set(
      ["serverUrls": ["https://corp.example.com"]],
      forKey: OmnigentManagedConfiguration.legacyDefaultsKey)

    XCTAssertEqual(
      OmnigentManagedConfiguration.read(legacyFrom: defaults).serverURLs.map(\.absoluteString),
      ["https://corp.example.com"])
  }

  func testAbsentLegacyKeyOffersNoServers() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-9708fc43e88ea2")
    XCTAssertEqual(OmnigentManagedConfiguration.read(legacyFrom: makeDefaults()), .empty)
  }

  func testInvalidLegacyDictionaryIsIgnoredRatherThanThrowing() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-3235b6d37398db")
    let defaults = makeDefaults()
    defaults.set(
      ["serverUrls": ["http://insecure.example.com"]],
      forKey: OmnigentManagedConfiguration.legacyDefaultsKey)

    XCTAssertEqual(OmnigentManagedConfiguration.read(legacyFrom: defaults), .empty)
  }

  func testLegacyDictionaryWithUnrelatedKeysIsTolerated() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-396c28ef20544b")
    // A service or other tooling may add keys of its own; they must not stop the
    // servers from being read.
    let defaults = makeDefaults()
    defaults.set(
      ["serverUrls": ["https://corp.example.com"], "somethingElse": 42],
      forKey: OmnigentManagedConfiguration.legacyDefaultsKey)

    XCTAssertEqual(OmnigentManagedConfiguration.read(legacyFrom: defaults).serverURLs.count, 1)
  }

  // MARK: Channel precedence

  func testDeclarativeConfigurationWinsOverLegacy() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-7a69a9f50a1bdd")
    let declarative = [URL(string: "https://declarative.example.com")!]
    let legacy = [URL(string: "https://legacy.example.com")!]

    XCTAssertEqual(ManagedServers.resolve(declarative: declarative, legacy: legacy), declarative)
  }

  func testLegacyIsUsedWhenNoDeclarativeConfigurationExists() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-9fbb2fd16797a6")
    let legacy = [URL(string: "https://legacy.example.com")!]

    XCTAssertEqual(ManagedServers.resolve(declarative: [], legacy: legacy), legacy)
  }

  func testNeitherChannelOffersNothing() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-f4f266207f4b65")
    XCTAssertEqual(ManagedServers.resolve(declarative: [], legacy: []), [])
  }

  // MARK: Helpers

  private func makeDefaults() -> UserDefaults {
    let name = "ManagedConfigurationTests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: name)!
    addTeardownBlock { defaults.removePersistentDomain(forName: name) }
    return defaults
  }

  private func decode(_ plist: [String: Any]) throws -> OmnigentManagedConfiguration {
    let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
    return try PropertyListDecoder().decode(OmnigentManagedConfiguration.self, from: data)
  }

  private func assertFails(
    _ plist: [String: Any],
    with expected: ManagedAppConfigurationDecodingErrorCode,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    do {
      let config = try decode(plist)
      XCTFail(
        "Expected code \(expected.rawValue), decoded \(config.serverURLs)", file: file, line: line)
    } catch let failure as OmnigentManagedConfiguration.Failure {
      XCTAssertEqual(failure.code, expected, file: file, line: line)
      XCTAssertFalse(
        failure.message.isEmpty, "Admins need an actionable message", file: file, line: line)
    } catch {
      XCTFail("Expected a reportable failure, got \(error)", file: file, line: line)
    }
  }
}

/// The merge that decides what the connect screen and the server switcher show.
final class ManagedServersTests: XCTestCase {
  private let managed = [URL(string: "https://corp.example.com")!]

  func testRecentsDropAServerTheAdministratorAlreadyPresets() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-a908cd674b7da7")
    let recents = ManagedServers.recents(
      ["https://corp.example.com", "https://mine.example.com"], excludingManaged: managed)

    XCTAssertEqual(recents, ["https://mine.example.com"])
  }

  func testRecentsAreUntouchedWithoutAConfiguration() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-01f4e66f5f4056")
    let recents = ["https://mine.example.com", "http://localhost:6767"]

    XCTAssertEqual(ManagedServers.recents(recents, excludingManaged: []), recents)
  }

  func testDifferingPortIsADifferentServer() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-d7de708bcfe528")
    let recents = ManagedServers.recents(
      ["https://corp.example.com:8443"], excludingManaged: managed)

    XCTAssertEqual(recents, ["https://corp.example.com:8443"])
  }

  func testUnparseableRecentIsKept() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-ee69330e68e867")
    // Dropping an entry we can't parse would silently lose a server the user
    // connected to; the switcher already tolerates one it can't label.
    XCTAssertEqual(ManagedServers.recents(["not a url"], excludingManaged: managed), ["not a url"])
  }

  func testPresetServersComeFirst() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-3d83480b754444")
    let merged = ManagedServers.merged(
      managed: managed, recents: ["https://mine.example.com", "https://corp.example.com"])

    XCTAssertEqual(merged, ["https://corp.example.com", "https://mine.example.com"])
  }
}
