// Modified for Triune.
import SwiftUI
import UIKit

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
    NavigationStack {
      ScrollViewReader { reader in
        Form {
          introduction

          if !managedConfiguration.serverURLs.isEmpty {
            serverSection(
              title: "Provided by your organization",
              servers: managedConfiguration.serverURLs.map(\.absoluteString),
              symbol: "building.2",
              identifier: "managed-servers"
            )
          }

          if !visibleRecentServers.isEmpty {
            serverSection(
              title: "Recent servers",
              servers: visibleRecentServers,
              symbol: "clock",
              identifier: "recent-servers"
            )
          }

          addressSection
          connectButton
            .id("connect")
        }
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: message, initial: true) { _, message in
          if message != nil {
            reader.scrollTo("connect", anchor: .bottom)
          }
        }
      }
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if !InfoLink.bundled.isEmpty {
          ToolbarItem(placement: .topBarTrailing) {
            infoMenu
          }
        }
      }
    }
    .tint(
      colorScheme == .dark
        ? Color(red: 0.79, green: 0.70, blue: 0.96)
        : Color(red: 0.40, green: 0.30, blue: 0.59)
    )
    .sheet(item: $infoLink) { link in
      SafariView(url: link.url)
        .ignoresSafeArea()
    }
  }

  private var introduction: some View {
    VStack(spacing: 10) {
      logo
        .accessibilityHidden(true)
      Text("Connect to Triune")
        .font(.title.bold())
        .accessibilityAddTraits(.isHeader)
      Text("Open your own workspace.")
        .foregroundStyle(.secondary)
    }
    .multilineTextAlignment(.center)
    .frame(maxWidth: .infinity)
    .listRowBackground(Color.clear)
  }

  @ViewBuilder private var logo: some View {
    if let icons = Bundle.main.infoDictionary?["CFBundleIcons"] as? [String: Any],
      let primary = icons["CFBundlePrimaryIcon"] as? [String: Any],
      let files = primary["CFBundleIconFiles"] as? [String],
      let name = files.last, let icon = UIImage(named: name)
    {
      Image(uiImage: icon)
        .resizable()
        .frame(width: 76, height: 76)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
    } else {
      Image(colorScheme == .dark ? "TriuneLogoReverse" : "TriuneLogo")
        .resizable()
        .scaledToFit()
        .frame(maxHeight: 76)
    }
  }

  private var addressSection: some View {
    Section {
      HStack {
        Image(systemName: "link")
          .foregroundStyle(.tint)
          .accessibilityHidden(true)
        VStack(alignment: .leading) {
          Text("Server URL")
            .font(.caption)
            .foregroundStyle(.secondary)
          TextField("Server URL", text: $serverURL, prompt: Text(defaultServerURL))
            .textContentType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.URL)
            .accessibilityIdentifier("server-url-field")
            .submitLabel(.go)
            .onSubmit(connect)
            .disabled(isConnecting)
        }
      }
      if let message {
        Text(message)
          .font(.subheadline)
          .foregroundStyle(.red)
          .accessibilityIdentifier("connection-error")
      }
    } header: {
      Text("Add a server").textCase(nil)
    } footer: {
      Text("Your server handles sign-in and stores your conversations.")
    }
  }

  private var connectButton: some View {
    Button(action: connect) {
      HStack {
        if isConnecting {
          ProgressView()
            .tint(.white)
        }
        Text(isConnecting ? "Connecting…" : "Continue")
          .font(.headline)
      }
      .frame(maxWidth: .infinity)
    }
    .buttonStyle(.borderedProminent)
    .controlSize(.large)
    .tint(
      colorScheme == .dark
        ? Color(red: 0.53, green: 0.38, blue: 0.72)
        : Color(red: 0.41, green: 0.32, blue: 0.55)
    )
    .accessibilityIdentifier("connect-button")
    .disabled(isConnecting)
    .sensoryFeedback(.impact(weight: .light), trigger: isConnecting)
    .listRowInsets(EdgeInsets())
    .listRowBackground(Color.clear)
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
      Image(systemName: "ellipsis")
    }
    .accessibilityLabel("About Triune")
  }

  private var visibleRecentServers: [String] {
    ManagedServers.recents(
      settings.recentServers, excludingManaged: managedConfiguration.serverURLs)
  }

  private func serverSection(
    title: String, servers: [String], symbol: String, identifier: String
  ) -> some View {
    Section {
      ForEach(servers, id: \.self) { server in
        Button {
          serverURL = server
          connect()
        } label: {
          HStack {
            Image(systemName: symbol)
              .foregroundStyle(.tint)
            VStack(alignment: .leading) {
              if let url = URL(string: server) {
                Text(url.triuneHostLabel)
                  .foregroundStyle(.primary)
              }
              Text(server)
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
            Spacer()
            Image(systemName: "chevron.forward")
              .font(.caption.bold())
              .foregroundStyle(.tertiary)
          }
          .contentShape(Rectangle())
        }
        .accessibilityLabel(Text(server))
        .accessibilityIdentifier("\(identifier)-row")
      }
    } header: {
      Text(title).textCase(nil)
    }
    .disabled(isConnecting)
  }

  private func connect() {
    guard !isConnecting else { return }
    isConnecting = true
    message = nil

    do {
      onConnect(try ServerURL.connectionURL(serverURL))
    } catch {
      isConnecting = false
      message = error.localizedDescription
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

private let defaultServerURL: String = {
  #if DEBUG
    "http://localhost:6767"
  #else
    "https://"
  #endif
}()
