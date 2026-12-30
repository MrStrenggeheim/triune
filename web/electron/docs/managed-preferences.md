# Managed Preferences (macOS)

<!-- Modified for Triune. -->

Administrators can use macOS MDM Managed Preferences to provide server URLs to
Triune Desktop. People can then choose their organization’s server instead of
typing it.

The preference domain is the desktop bundle identifier:

```text
io.github.mrstrenggeheim.triune.desktop
```

## Keys

| Key          | Type             | Required | Default | Description                                                                       |
| ------------ | ---------------- | -------- | ------- | --------------------------------------------------------------------------------- |
| `serverUrls` | Array of strings | No       | `[]`    | Server URLs to offer, most-preferred first. Each must use `https://`. At most 10. |

A bare host defaults to HTTPS.
A preset can include a server base path.
Use a trusted origin for each independent server because browser permissions may apply across paths on the same origin.

```text
https://team.example.com/triune
```

The first entry for each origin wins.
An invalid type, embedded credentials, a malformed or insecure address, or more than ten entries rejects the whole list.

To give a server a display name, add a `triuneServerName` query parameter
to its entry. Triune removes the parameter before connecting:

```text
https://team.example.com/triune?triuneServerName=Engineering
```

Encode spaces in the display name as `%20`.
Use `triuneServerName` only once.
Omit other query parameters, fragments and conversation links.
The wizard and in-app server switcher can display these names.
The direct form shows the server address.

## Behavior

Managed servers appear under **Provided by your organization** on the connect
screen and in the in-app server switcher. They are offered, not enforced:

- Triune does not connect automatically.
- People can still enter another server URL.
- Managed values are read from macOS on demand rather than copied wholesale
  into `settings.json`.
- An exact preset retains its configured path.

Applying or removing a profile is reflected the next time the server switcher
is opened or the connect screen is loaded.

## Upgrade

Keep the `serverUrls` array and remove obsolete employer-specific switches from your profile.
Use direct HTTPS endpoints for each server.
With presets, setup defaults to the direct form so users can connect without enrolling a host.
A saved server still reconnects first.
See [desktop setup and upgrade](../README.md#upgrading-an-existing-desktop) for CLI and sign-in changes.

## MDM profile example

Use the standard `com.apple.ManagedClient.preferences` payload and the
`io.github.mrstrenggeheim.triune.desktop` application preference domain. Most MDM products expose
this as a custom settings or managed preferences payload.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadContent</key>
      <dict>
        <key>io.github.mrstrenggeheim.triune.desktop</key>
        <dict>
          <key>Forced</key>
          <array>
            <dict>
              <key>mcx_preference_settings</key>
              <dict>
                <key>serverUrls</key>
                <array>
                  <string>https://triune.corp.example.com/?triuneServerName=Engineering</string>
                  <string>https://team.example.com/triune</string>
                </array>
              </dict>
            </dict>
          </array>
        </dict>
      </dict>
      <key>PayloadDisplayName</key>
      <string>Triune Desktop Managed Preferences</string>
      <key>PayloadIdentifier</key>
      <string>com.example.triune.preferences</string>
      <key>PayloadType</key>
      <string>com.apple.ManagedClient.preferences</string>
      <key>PayloadUUID</key>
      <string>45C6C548-5E50-4A42-8319-F437C07D8151</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDisplayName</key>
  <string>Triune Desktop</string>
  <key>PayloadIdentifier</key>
  <string>com.example.triune</string>
  <key>PayloadScope</key>
  <string>User</string>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>984315D8-3729-4D19-BB34-F052A52F546B</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
```

Replace the example organization identifiers and UUIDs before deployment.

## Local verification

For local verification, set the preference in the domain for the app you run.
Packaged release builds use `io.github.mrstrenggeheim.triune.desktop`; packaged local builds and
`just electron-dev` use `io.github.mrstrenggeheim.triune.desktop-dev`. The unpackaged Electron
binary retains Electron's bundle identifier, so the shell reads the dev domain
explicitly via `defaults` (packaged builds use Electron's native user defaults
API). For example, with a release build closed:

```bash
defaults write io.github.mrstrenggeheim.triune.desktop serverUrls -array \
  "https://triune.corp.example.com/?triuneServerName=Engineering" \
  "https://team.example.com/triune"
```

Remove the test values with:

```bash
defaults delete io.github.mrstrenggeheim.triune.desktop serverUrls
```

For development, substitute `io.github.mrstrenggeheim.triune.desktop-dev` in the commands above.
A profile for `io.github.mrstrenggeheim.triune.desktop` doesn't apply to local builds, so they can
be tested on a machine that already has one. `just electron-mdm` manages the
development values:

```bash
just electron-mdm set "https://triune.corp.example.com/?triuneServerName=Engineering"
just electron-mdm import   # copy this Mac's managed values for the release app
just electron-mdm show
just electron-mdm clear
```

To test the onboarding flows with a local build:

| Scenario                     | Commands                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------- |
| New user, no managed servers | `just electron-mdm clear`, then `just electron-run --v2-flow --reset-state`     |
| New user, managed servers    | `just electron-mdm set <url>`, then `just electron-run --v2-flow --reset-state` |
| This Mac's managed setup     | `just electron-mdm import`, then `just electron-run --v2-flow --reset-state`    |
| Returning user               | `just electron-run --v2-flow` after any of the above                            |

`--reset-state` uninstalls the CLI and removes the local build's app data, so
the next launch starts as a new user.

Production deployment should use an MDM-forced preference rather than a local
user default.
