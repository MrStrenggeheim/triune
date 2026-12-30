// Modified for Triune.
import CryptoKit
import Foundation
import WebKit

extension URL {
  /// Keep the established persistent WebKit store for this origin across upgrades.
  var triuneStoreIdentifier: UUID {
    let key = "triune.server.web.v1:" + triuneOriginIdentity
    var bytes = Array(SHA256.hash(data: Data(key.utf8)).prefix(16))
    bytes[6] = (bytes[6] & 0x0F) | 0x80
    bytes[8] = (bytes[8] & 0x3F) | 0x80
    return UUID(
      uuid: (
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
      ))
  }

  var triuneOrigin: String? {
    guard let scheme, let host else { return nil }
    var components = URLComponents()
    components.scheme = scheme.lowercased()
    components.host = host.lowercased()
    if port != (scheme.lowercased() == "https" ? 443 : 80) {
      components.port = port
    }
    return components.url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  }

  /// `routePath` (absolute, e.g. `/auth/login`) under this server URL's mount, without its
  /// query or fragment: `https://h/triune/` + `/v1/me` is `https://h/triune/v1/me`.
  func triuneEndpoint(_ routePath: String) -> URL? {
    guard routePath.hasPrefix("/"),
      let encodedRoute = routePath.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
      var components = URLComponents(url: self, resolvingAgainstBaseURL: false)
    else { return nil }
    var mount = Substring(components.percentEncodedPath)
    while mount.hasSuffix("/") { mount = mount.dropLast() }
    components.percentEncodedPath = String(mount) + encodedRoute
    components.percentEncodedQuery = nil
    components.percentEncodedFragment = nil
    return components.url
  }

  var triuneHostLabel: String {
    guard let host else { return absoluteString }
    if let port {
      return "\(host):\(port)"
    }
    return host
  }
}

extension WKSecurityOrigin {
  var triuneOrigin: String? {
    guard !self.protocol.isEmpty, !host.isEmpty else { return nil }
    var components = URLComponents()
    components.scheme = self.protocol.lowercased()
    components.host = host.lowercased()
    if port > 0 && !Self.isDefaultPort(port, for: self.protocol) {
      components.port = port
    }
    return components.url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  }

  private static func isDefaultPort(_ port: Int, for scheme: String) -> Bool {
    (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
  }
}
