// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Combine
import Foundation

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
    let rect = frame.applying(CGAffineTransform(scaleX: scale, y: scale))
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
final class NativeWorkspace: ObservableObject {
  @Published private(set) var navigation: NativeSlot<NativeNavigationState>?
  @Published private(set) var composer: NativeSlot<NativeComposerState>?
  @Published private(set) var transcript: NativeSlot<NativeTranscriptState>?
  @Published private(set) var model: NativeSlot<NativeModelState>?
  @Published private(set) var approval: NativeSlot<NativeApprovalState>?
  @Published private(set) var settings: NativeSlot<NativeSettingsState>?
  @Published private(set) var suspended = false
  private var epoch: String?
  private var serial = 0

  /// The web view coordinator checks the admitted page at every call.
  var exchange: (@MainActor (String) async -> Bool)?

  func reset() {
    epoch = nil
    for surface in NativeSurface.allCases where token(for: surface) != nil { clear(surface) }
    if suspended { suspended = false }
  }

  func receive(_ json: String) {
    guard json.utf8.count <= 2 * 1024 * 1024 else { return }
    let data = Data(json.utf8)
    guard let message = try? JSONDecoder().decode(WorkspacePacket.self, from: data),
      message.v == 1, !message.epoch.isEmpty, message.epoch.utf8.count <= 128
    else { return }
    if message.kind == "ready" {
      if epoch != message.epoch { reset() }
      epoch = message.epoch
      respond(WorkspaceResponse(kind: "ready", epoch: message.epoch))
      return
    }
    guard message.epoch == epoch else { return }
    switch message.kind {
    case "end":
      reset()
    case "suspend":
      if let value = message.suspended, value != suspended { suspended = value }
    case "remove":
      if let surface = message.surface, let token = message.token, token == self.token(for: surface)
      {
        clear(surface)
      }
    case "offer":
      guard let surface = message.surface, let token = message.token else { return }
      let previous = self.token(for: surface)
      let accepted = install(surface, message, data)
      if !accepted || previous != token {
        respond(
          WorkspaceResponse(
            kind: "accept", epoch: message.epoch, surface: surface,
            token: token, accepted: accepted))
      }
    default:
      return
    }
  }

  private func install(_ surface: NativeSurface, _ message: WorkspacePacket, _ data: Data) -> Bool {
    switch surface {
    case .navigation: navigation = message.slot(data)
    case .composer: composer = message.slot(data)
    case .transcript: transcript = message.slot(data)
    case .model: model = message.slot(data)
    case .approval: approval = message.slot(data)
    case .settings: settings = message.slot(data)
    }
    return token(for: surface) != nil
  }

  private func clear(_ surface: NativeSurface) {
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
    guard let exchange, message.epoch == epoch,
      let data = try? JSONEncoder().encode(message), data.count <= 512 * 1024,
      let json = String(data: data, encoding: .utf8)
    else { return false }
    return await exchange(json)
  }

  private func respond(_ message: WorkspaceResponse) {
    Task { @MainActor [weak self] in
      guard let self, self.epoch == message.epoch else { return }
      if let surface = message.surface, message.accepted == true,
        self.token(for: surface) != message.token
      {
        return
      }
      let handled = await self.deliver(message)
      guard !handled, self.epoch == message.epoch else { return }
      if let surface = message.surface {
        if self.token(for: surface) == message.token { self.clear(surface) }
      } else {
        self.reset()
      }
    }
  }

  func sender(_ surface: NativeSurface, token: String) -> NativeSend {
    let captured = epoch
    return { [weak self] action in
      guard let self, let captured, self.epoch == captured, !self.suspended,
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
