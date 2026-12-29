// Modified for Triune.
import SwiftUI

struct ConnectView: View {
  let prefill: String?
  let error: String?
  let onConnect: (URL) -> Void

  @Environment(\.colorScheme) private var colorScheme
  @EnvironmentObject private var settings: SettingsStore
  @EnvironmentObject private var managedConfiguration: ManagedConfigurationProvider
  @State private var serverURL: String
  @State private var message: String?
  @State private var isConnecting = false
  @State private var infoLink: InfoLink?

  init(prefill: String?, error: String?, onConnect: @escaping (URL) -> Void) {
    self.prefill = prefill
    self.error = error
    self.onConnect = onConnect
    _serverURL = State(initialValue: prefill ?? defaultServerURL)
    _message = State(initialValue: error)
  }

  var body: some View {
    VStack {
      Spacer(minLength: 24)

      VStack(spacing: 0) {
        Image(colorScheme == .dark ? "TriuneLogoReverse" : "TriuneLogo")
          .resizable()
          .scaledToFit()
          .frame(height: 80)
          .padding(.bottom, 12)

        Text("Enter the URL of the Triune server.")
          .font(.system(size: 14))
          .lineSpacing(2)
          .multilineTextAlignment(.center)
          .foregroundStyle(DesignTokens.mutedForeground(colorScheme))
          .padding(.bottom, 24)

        VStack(alignment: .leading, spacing: 8) {
          Text("Server URL")
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(DesignTokens.foreground(colorScheme))

          TextField(defaultServerURL, text: $serverURL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.URL)
            .accessibilityIdentifier("server-url-field")
            .font(.system(size: 14))
            .padding(.horizontal, 12)
            .frame(height: 38)
            .overlay {
              RoundedRectangle(cornerRadius: DesignTokens.radius)
                .stroke(DesignTokens.border(colorScheme), lineWidth: 1)
            }
            .submitLabel(.go)
            .onSubmit(connect)
            .disabled(isConnecting)
        }

        Button(action: connect) {
          if isConnecting {
            HStack(spacing: 8) {
              ProgressView()
                .tint(primaryForeground)
              Text("Connecting…")
            }
          } else {
            Text("Connect")
          }
        }
        .buttonStyle(PrimaryButtonStyle(background: primary, foreground: primaryForeground))
        .accessibilityIdentifier("connect-button")
        .padding(.top, 16)
        .disabled(isConnecting)
        // Fires the moment connect() flips isConnecting, so the tap is
        // acknowledged by touch even before the spinner appears.
        .sensoryFeedback(.impact(weight: .light), trigger: isConnecting)

        Text(message ?? "")
          .font(.system(size: 13))
          .lineSpacing(2)
          .foregroundStyle(Color(red: 0.784, green: 0.196, blue: 0.298))
          .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
          .padding(.top, 12)

        // Preset servers sit above recents under their own heading, so an entry
        // the organization vouches for doesn't read as something the user
        // happened to type before.
        if !managedConfiguration.serverURLs.isEmpty {
          serverSection(
            title: "Provided by your organization",
            servers: managedConfiguration.serverURLs.map(\.absoluteString),
            identifier: "managed-servers"
          )
        }

        if !visibleRecentServers.isEmpty {
          serverSection(
            title: "Recent servers",
            servers: visibleRecentServers,
            identifier: "recent-servers"
          )
        }
      }
      .frame(maxWidth: 384)

      Spacer(minLength: 24)
    }
    .padding(.horizontal, 16)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(DesignTokens.background(colorScheme))
    .overlay(alignment: .topTrailing) {
      if !InfoLink.bundled.isEmpty {
        infoMenu
          .padding(.trailing, 16)
          .padding(.top, 8)
      }
    }
    .sheet(item: $infoLink) { link in
      SafariView(url: link.url)
        .ignoresSafeArea()
    }
  }

  private var infoMenu: some View {
    Menu {
      ForEach(InfoLink.bundled) { link in
        Button {
          infoLink = link
        } label: {
          switch link {
          case .support: Label("Support", systemImage: "questionmark.circle")
          case .website: Label("Website", systemImage: "globe")
          case .docs: Label("Documentation", systemImage: "book")
          case .privacy: Label("Privacy Policy", systemImage: "hand.raised")
          }
        }
      }
    } label: {
      Image(systemName: "info.circle")
        .font(.system(size: 20))
        .foregroundStyle(DesignTokens.mutedForeground(colorScheme))
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .accessibilityLabel("About Triune")
  }

  private var visibleRecentServers: [String] {
    ManagedServers.recents(
      settings.recentServers, excludingManaged: managedConfiguration.serverURLs)
  }

  private func serverSection(title: String, servers: [String], identifier: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title)
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(DesignTokens.mutedForeground(colorScheme))

      ForEach(servers, id: \.self) { server in
        Button {
          serverURL = server
          connect()
        } label: {
          Text(server)
            .font(.system(size: 14))
            .lineLimit(1)
            .truncationMode(.middle)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .frame(height: 36)
            .overlay {
              RoundedRectangle(cornerRadius: DesignTokens.radius)
                .stroke(DesignTokens.border(colorScheme), lineWidth: 1)
            }
            // Without this only the URL's glyphs are hit-testable, so a tap on
            // the empty part of the pill does nothing.
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radius))
        }
        .buttonStyle(.plain)
        .foregroundStyle(DesignTokens.foreground(colorScheme))
        .accessibilityIdentifier("\(identifier)-row")
      }
    }
    .padding(.top, 12)
    .disabled(isConnecting)
  }

  private var primary: Color {
    colorScheme == .dark ? DesignTokens.darkForeground : DesignTokens.lightForeground
  }

  private var primaryForeground: Color {
    colorScheme == .dark ? DesignTokens.lightForeground : .white
  }

  private func connect() {
    guard !isConnecting else { return }
    isConnecting = true
    message = nil

    Task {
      do {
        let normalized = try ServerURL.connectionURL(serverURL)
        let expanded = await WorkspaceURLExpander.expandIfNeeded(normalized)
        await MainActor.run {
          isConnecting = false
          onConnect(expanded)
        }
      } catch {
        await MainActor.run {
          isConnecting = false
          message = (error as? LocalizedError)?.errorDescription ?? String(describing: error)
        }
      }
    }
  }
}

// External links surfaced from the info menu, presented in an in-app Safari
// sheet. Identifiable so `.sheet(item:)` can drive the presentation.
enum InfoLink: Identifiable, Equatable {
  case website
  case docs
  case support(URL)
  case privacy(URL)

  var id: URL { url }

  var url: URL {
    switch self {
    case .website: URL(string: "https://github.com/MrStrenggeheim/triune")!
    case .docs: URL(string: "https://github.com/MrStrenggeheim/triune#readme")!
    case .support(let url), .privacy(let url): url
    }
  }

  static let bundled: [InfoLink] = {
    let resource = Bundle.main.url(forResource: "mobile-site", withExtension: "json")
    let data = resource.flatMap { try? Data(contentsOf: $0) }
    return menu(siteData: data, storeRelease: ServerURL.storeRelease)
  }()

  static func menu(siteData: Data?, storeRelease: Bool) -> [InfoLink] {
    var links: [InfoLink] = storeRelease ? [] : [.website, .docs]
    guard let site = publicSite(siteData) else { return links }
    if storeRelease {
      links.append(.support(site.appendingPathComponent("support", isDirectory: true)))
    }
    links.append(.privacy(site.appendingPathComponent("privacy", isDirectory: true)))
    return links
  }

  private static func publicSite(_ data: Data?) -> URL? {
    let label = #"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"#
    // One ASCII URL needs no commas. Reject duplicate keys before decoding.
    guard let data, data.allSatisfy({ $0 > 0 && $0 < 128 && $0 != 0x2C }),
      let config = try? JSONDecoder().decode([String: String].self, from: data),
      let base = config["baseURL"],
      base.utf8.count <= "https://".utf8.count + 253 + "/triune".utf8.count,
      base.range(
        of: #"\Ahttps://(?:\#(label)\.)+[A-Za-z]{2,63}/triune\z"#,
        options: .regularExpression) != nil,
      let url = URL(string: base, encodingInvalidCharacters: false),
      let suffix = url.host?.lowercased().split(separator: ".").last
    else { return nil }
    let excluded = [
      "alt", "arpa", "example", "home", "internal", "invalid", "lan", "local", "localhost",
      "onion", "test",
    ]
    return excluded.contains(String(suffix)) ? nil : url
  }
}

// Primary (filled) button appearance plus an instant touch-down response.
// `.buttonStyle(.plain)` gave no press feedback, so the tap felt dead until
// the spinner swapped in; the opacity/scale here acknowledges the press the
// moment the finger lands.
private struct PrimaryButtonStyle: ButtonStyle {
  let background: Color
  let foreground: Color

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 14, weight: .medium))
      .frame(maxWidth: .infinity)
      .frame(height: 38)
      .background(background)
      .foregroundStyle(foreground)
      .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radius))
      .opacity(configuration.isPressed ? 0.85 : 1)
      .scaleEffect(configuration.isPressed ? 0.98 : 1)
      .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

private let defaultServerURL: String = {
  #if DEBUG
    "http://localhost:6767"
  #else
    "https://"
  #endif
}()
