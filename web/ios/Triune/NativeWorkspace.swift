// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation
import Observation

enum NativeSurface: String, Codable, CaseIterable {
  case navigation, composer, transcript, model, approval, settings
}

struct NativeAction: Codable, Equatable, Sendable {
  let type: String
  let id: String?
  let value: String?
  let detail: String?
  let index: Int?

  init(
    _ type: String, id: String? = nil, value: String? = nil, detail: String? = nil,
    index: Int? = nil
  ) {
    self.type = type
    self.id = id
    self.value = value
    self.detail = detail
    self.index = index
  }
}

typealias NativeSend = @MainActor (NativeAction) async -> Bool

struct NativeSlot<State: Decodable & Equatable>: Equatable {
  let state: State
  let scope: String
  let token: String
  let frame: CGRect?
  let viewportWidth: CGFloat?

  /// The page reports CSS pixels relative to the workspace, never to the screen.
  func bounds(in size: CGSize) -> CGRect? {
    guard let frame, let viewportWidth, size.width > 0, size.height > 0 else { return nil }
    let scale = size.width / viewportWidth
    guard scale.isFinite, scale > 0 else { return nil }
    let rect = CGRect(
      x: frame.minX * scale, y: frame.minY * scale,
      width: frame.width * scale, height: frame.height * scale)
    return rect.intersects(CGRect(origin: .zero, size: size)) ? rect : nil
  }
}

private struct WorkspacePacket: Decodable {
  let v: Int
  let kind: String
  let epoch: String
  let surface: NativeSurface?
  let token: String?
  let scope: String?
  let frame: Frame?
  let suspended: Bool?

  struct Frame: Decodable {
    let x, y, width, height, viewportWidth: CGFloat
    var bounds: CGRect? {
      guard width > 0, height > 0, viewportWidth > 0,
        [x, y, width, height, viewportWidth].allSatisfy({ $0.isFinite && abs($0) < 100_000 })
      else { return nil }
      return CGRect(x: x, y: y, width: width, height: height)
    }
  }

  private struct Body<State: Decodable>: Decodable {
    let state: State
  }

  func slot<State>(_ data: Data) -> NativeSlot<State>? where State: Equatable & Decodable {
    guard let token, !token.isEmpty, token.utf8.count <= 128,
      let scope, !scope.isEmpty, scope.utf8.count <= 2048,
      let body = try? JSONDecoder().decode(Body<State>.self, from: data)
    else { return nil }
    if surface == .composer || surface == .transcript {
      guard frame?.bounds != nil else { return nil }
    } else if frame != nil {
      return nil
    }
    return NativeSlot(
      state: body.state, scope: scope, token: token, frame: frame?.bounds,
      viewportWidth: frame?.viewportWidth)
  }
}

private struct WorkspaceResponse: Encodable {
  let v = 1
  let kind: String
  let epoch: String
  var surface: NativeSurface?
  var token: String?
  var accepted: Bool?
  var serial: Int?
  var action: NativeAction?
}

/// Each side must acknowledge the current document before replacing a control.
/// A different account, mount, pane or conversation invalidates captured actions.
@MainActor
@Observable final class NativeWorkspace {
  private(set) var navigation: NativeSlot<NativeNavigationState>?
  private(set) var composer: NativeSlot<NativeComposerState>?
  private(set) var composerRecovery = NativeComposerRecovery()
  private(set) var transcript: NativeSlot<NativeTranscriptState>?
  private(set) var model: NativeSlot<NativeModelState>?
  private(set) var approval: NativeSlot<NativeApprovalState>?
  private(set) var settings: NativeSlot<NativeSettingsState>?
  private(set) var suspended = false
  private typealias Commit = @MainActor (NativeWorkspace) -> Void
  private struct Pending {
    let token: String
    let id = UUID()
    var commit: Commit
  }
  @ObservationIgnored private var pending: [NativeSurface: Pending] = [:]
  @ObservationIgnored private var epoch: String?
  @ObservationIgnored private var serial = 0

  /// The web view coordinator checks the admitted page at every call.
  @ObservationIgnored var exchange: (@MainActor (String) async -> Bool)?

  func reset() {
    epoch = nil
    // A disappearing editor retains only the old document's recovery object.
    composerRecovery = NativeComposerRecovery()
    pending.removeAll()
    for surface in NativeSurface.allCases where token(for: surface) != nil { clear(surface) }
    if suspended { suspended = false }
  }

  @discardableResult func receive(_ json: String) -> Task<Void, Never>? {
    guard json.utf8.count <= 2 * 1024 * 1024 else { return nil }
    let data = Data(json.utf8)
    guard let message = try? JSONDecoder().decode(WorkspacePacket.self, from: data),
      message.v == 1, !message.epoch.isEmpty, message.epoch.utf8.count <= 128
    else { return nil }
    if message.kind == "ready" {
      // Replies can finish out of order. Only a new epoch replaces this workspace.
      // Each control still needs its own confirmed offer before it appears.
      if epoch != message.epoch { reset() }
      epoch = message.epoch
      return respond(WorkspaceResponse(kind: "ready", epoch: message.epoch))
    }
    guard message.epoch == epoch else { return nil }
    switch message.kind {
    case "end":
      reset()
    case "suspend":
      if let value = message.suspended, value != suspended { suspended = value }
    case "remove":
      if let surface = message.surface, let token = message.token,
        token == self.token(for: surface) || token == pending[surface]?.token
      {
        clear(surface)
      }
    case "offer":
      guard let surface = message.surface, let token = message.token else { return nil }
      var reply = WorkspaceResponse(
        kind: "accept", epoch: message.epoch, surface: surface, token: token, accepted: false)
      guard let commit = prepare(surface, message, data) else {
        clear(surface)
        return respond(reply)
      }
      if self.token(for: surface) == token {
        commit(self)
      } else if pending[surface]?.token == token {
        // Streaming updates can arrive while WebKit is confirming a handoff.
        pending[surface]?.commit = commit
      } else {
        if self.token(for: surface) != nil { clear(surface) }
        let offer = Pending(token: token, commit: commit)
        pending[surface] = offer
        reply.accepted = true
        return respond(reply, offerID: offer.id)
      }
    default:
      break
    }
    return nil
  }

  /// Validate before asking the page to retire the web control. Publish only
  /// when that exact page still owns the request and confirms the handoff.
  private func prepare(_ surface: NativeSurface, _ message: WorkspacePacket, _ data: Data)
    -> Commit?
  {
    func bind<State>(_ path: ReferenceWritableKeyPath<NativeWorkspace, NativeSlot<State>?>)
      -> Commit?
    where State: Equatable & Decodable {
      guard let value: NativeSlot<State> = message.slot(data) else { return nil }
      return { workspace in workspace[keyPath: path] = value }
    }
    switch surface {
    case .navigation: return bind(\.navigation)
    case .composer: return bind(\.composer)
    case .transcript: return bind(\.transcript)
    case .model: return bind(\.model)
    case .approval: return bind(\.approval)
    case .settings: return bind(\.settings)
    }
  }

  private func clear(_ surface: NativeSurface) {
    pending.removeValue(forKey: surface)
    switch surface {
    case .navigation: navigation = nil
    case .composer: composer = nil
    case .transcript: transcript = nil
    case .model: model = nil
    case .approval: approval = nil
    case .settings: settings = nil
    }
  }

  private func token(for surface: NativeSurface) -> String? {
    switch surface {
    case .navigation: navigation?.token
    case .composer: composer?.token
    case .transcript: transcript?.token
    case .model: model?.token
    case .approval: approval?.token
    case .settings: settings?.token
    }
  }

  private func deliver(_ message: WorkspaceResponse) async -> Bool {
    let encoder = JSONEncoder()
    // Escaping slashes can double a Base64 chunk before the envelope size check.
    encoder.outputFormatting = .withoutEscapingSlashes
    guard let exchange, message.epoch == epoch,
      let data = try? encoder.encode(message), data.count <= 512 * 1024,
      let json = String(data: data, encoding: .utf8)
    else { return false }
    return await exchange(json)
  }

  private func respond(_ message: WorkspaceResponse, offerID: UUID? = nil) -> Task<Void, Never> {
    Task { @MainActor [weak self] in
      guard let self, self.epoch == message.epoch else { return }
      if let surface = message.surface, let offerID, self.pending[surface]?.id != offerID { return }
      let handled = await self.deliver(message)
      guard self.epoch == message.epoch else { return }
      if let surface = message.surface, let offerID, self.pending[surface]?.id == offerID {
        let latest = self.pending.removeValue(forKey: surface)
        if handled { latest?.commit(self) }
      }
    }
  }

  func sender(_ surface: NativeSurface, token: String) -> NativeSend {
    let captured = epoch
    // Neither the page epoch nor the offer token is native-issued. Check the
    // local lifetime too if a new page reuses both while an edit is queued.
    return { [weak self, weak composerRecovery] action in
      guard let self, let captured, self.epoch == captured, !self.suspended,
        self.composerRecovery === composerRecovery,
        self.token(for: surface) == token
      else { return false }
      self.serial += 1
      return await self.deliver(
        WorkspaceResponse(
          kind: "action", epoch: captured,
          surface: surface, token: token, serial: self.serial, action: action))
    }
  }
}
