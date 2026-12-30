// Modified for Triune.
import CryptoKit
import Foundation
import Security
import UIKit
import WebKit

/// Ticket sign-in in Safari for OIDC servers whose manifest lacks this app's native redirect.
/// Deprecated: removal targeted for iOS 0.5.0, once servers ship native sign-in.
final class OidcLoginManager {
  @MainActor
  private var loginTask: Task<Void, Never>?

  @MainActor
  var isInFlight: Bool { loginTask != nil }

  @MainActor
  func start(serverURL: URL, cookieStore: WKHTTPCookieStore, onSession: @escaping () -> Void) {
    guard loginTask == nil, ServerURL.permitsServer(serverURL) else { return }

    loginTask = Task { [weak self] in
      defer { self?.loginTask = nil }
      do {
        let codeVerifier = Self.generateCodeVerifier()
        let ticket = try await Self.requestTicket(
          origin: serverURL, codeChallenge: Self.deriveCodeChallenge(codeVerifier))
        guard await UIApplication.shared.open(ticket.loginURL) else { return }
        guard
          let token = try await Self.pollForToken(
            origin: serverURL, ticket: ticket.id, codeVerifier: codeVerifier)
        else { return }
        let cookie = try Self.sessionCookie(origin: serverURL, token: token)
        await cookieStore.setCookie(cookie)
        guard !Task.isCancelled else { return }
        onSession()
      } catch is CancellationError {
        return
      } catch {
        return
      }
    }
  }

  @MainActor
  func cancel() {
    loginTask?.cancel()
    loginTask = nil
  }

  struct Ticket: Equatable {
    let id: String
    let loginURL: URL
  }

  static func ticket(from data: Data, origin: URL) throws -> Ticket {
    let response = try JSONDecoder().decode(TicketResponse.self, from: data)
    guard ServerURL.permitsServer(origin), !response.ticket.isEmpty,
      response.loginURL.hasPrefix("/"),
      !response.loginURL.hasPrefix("//"),
      let route = URLComponents(string: response.loginURL),
      route.host == nil, route.fragment == nil,
      ["/auth/login", "/auth/cli-consent", "/auth/cli-upgrade"].contains(route.percentEncodedPath),
      let endpoint = origin.triuneEndpoint(route.percentEncodedPath),
      var components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)
    else { throw LoginError.invalidResponse }
    components.percentEncodedQuery = route.percentEncodedQuery
    guard let loginURL = components.url, loginURL.triuneOrigin == origin.triuneOrigin
    else { throw LoginError.invalidResponse }
    return Ticket(id: response.ticket, loginURL: loginURL)
  }

  static func token(from data: Data) throws -> String {
    let response = try JSONDecoder().decode(PollResponse.self, from: data)
    guard isJWTShaped(response.token) else { throw LoginError.invalidResponse }
    return response.token
  }

  static func sessionCookie(origin: URL, token: String) throws -> HTTPCookie {
    let name = origin.scheme?.lowercased() == "https" ? "__Host-ap_session" : "ap_session"
    guard ServerURL.permitsServer(origin), isJWTShaped(token),
      let cookie = OidcSessionToken(token: token, expiresAt: nil)
        .sessionCookie(named: name, serverURL: origin)
    else { throw LoginError.invalidResponse }
    return cookie
  }

  static func generateCodeVerifier() -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
      // SystemRandomNumberGenerator is also cryptographically secure.
      bytes = bytes.map { _ in UInt8.random(in: .min ... .max) }
    }
    return base64URL(Data(bytes))
  }

  static func deriveCodeChallenge(_ codeVerifier: String) -> String {
    base64URL(Data(SHA256.hash(data: Data(codeVerifier.utf8))))
  }

  private static func base64URL(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  static func requestTicket(origin: URL, codeChallenge: String) async throws -> Ticket {
    guard ServerURL.permitsServer(origin), let url = origin.triuneEndpoint("/auth/cli-login")
    else { throw LoginError.invalidResponse }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "code_challenge": codeChallenge,
      "code_challenge_method": "S256",
    ])
    request.timeoutInterval = requestTimeout
    let (data, response) = try await OidcCredentials.defaultSession.data(
      for: request, delegate: OidcRedirectBlocker())
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
      throw LoginError.invalidResponse
    }
    return try ticket(from: data, origin: origin)
  }

  static func pollForToken(
    origin: URL, ticket: String, codeVerifier: String
  ) async throws -> String? {
    guard ServerURL.permitsServer(origin), let poll = origin.triuneEndpoint("/auth/cli-poll")
    else { throw LoginError.invalidResponse }
    let clock = ContinuousClock()
    let deadline = clock.now + pollTimeout
    while clock.now < deadline {
      try await Task.sleep(for: pollInterval)
      var components = URLComponents(url: poll, resolvingAgainstBaseURL: false)
      components?.queryItems = [URLQueryItem(name: "ticket", value: ticket)]
      guard let url = components?.url else { throw LoginError.invalidResponse }
      var request = URLRequest(url: url)
      request.setValue(codeVerifier, forHTTPHeaderField: "X-Triune-Code-Verifier")
      request.timeoutInterval = requestTimeout
      do {
        let (data, response) = try await OidcCredentials.defaultSession.data(
          for: request, delegate: OidcRedirectBlocker())
        guard let status = (response as? HTTPURLResponse)?.statusCode else { return nil }
        switch status {
        case 200:
          return try token(from: data)
        case 202:
          continue
        case 300..<400, 400, 403, 410:
          // Rejected outright: verifier mismatch, or expired/denied ticket.
          return nil
        default:
          continue
        }
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        continue
      }
    }
    return nil
  }

  private static func isJWTShaped(_ value: String) -> Bool {
    let parts = value.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3 else { return false }
    let allowed = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
    return parts.allSatisfy {
      !$0.isEmpty && $0.unicodeScalars.allSatisfy(allowed.contains)
    }
  }

  private struct TicketResponse: Decodable {
    let ticket: String
    let loginURL: String

    enum CodingKeys: String, CodingKey {
      case ticket
      case loginURL = "login_url"
    }
  }

  private struct PollResponse: Decodable {
    let token: String
  }

  private enum LoginError: Error {
    case invalidResponse
  }

  private static let pollInterval = Duration.seconds(2)
  private static let pollTimeout = Duration.seconds(300)
  private static let requestTimeout: TimeInterval = 10
}
