# Managed app configuration (iOS)

<!-- Modified for Triune. -->

Administrators can offer preset servers in the native setup screen and server menu.
Release requires a self-hosted HTTPS server with mobile companion version 1.

## Requirements

The app must be installed as a **managed app** by a device management service.
Both delivery channels support the same key.

| Channel                 | How it is sent                                                             | Requires                                 |
| ----------------------- | -------------------------------------------------------------------------- | ---------------------------------------- |
| Declarative (preferred) | `com.apple.configuration.app.managed` declaration with the `AppConfig` key | Declarative device management; iOS 18.4+ |
| Classic                 | The `com.apple.configuration.managed` app configuration dictionary         | Any MDM that supports app configuration  |

The app uses the declarative list when it has entries and falls back to the classic list otherwise.
Without presets, users enter their own server address.

## Keys

The optional `serverUrls` key accepts up to ten HTTPS addresses as an array of strings in display order.
It defaults to an empty list.
Use a self-hosted server for each entry.

- A bare host is accepted and read as `https://` — `triune.corp.example.com`
  becomes `https://triune.corp.example.com`.
- Include an optional mount path, for example `https://second.example.test/triune`.
- Omit credentials, queries and fragments.
- Entries that resolve to the same origin are collapsed, keeping the first.
- `http://` is rejected. iOS App Transport Security blocks plain HTTP in release
  builds, so an `http://` server could not load even if it were accepted here.
  Terminate TLS in front of an on-premises server.

## Behavior

The setup screen lists presets under **Provided by your organization**, above recent servers.

- The app does not connect to one automatically. The person still chooses.
- The person can still type any other server URL.
- Selecting a preset can save it as the last server and add it to recents after a successful connection.
- Removing a preset leaves previously selected addresses intact.

The app applies declarative updates as they arrive.
It checks the classic configuration each time the app becomes active.

## Example

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
    "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>configuration</key>
    <dict>
        <key>serverUrls</key>
        <array>
            <string>https://triune.corp.example.com</string>
            <string>https://second.example.test/triune</string>
        </array>
    </dict>
</dict>
</plist>
```

## Errors

An invalid `serverUrls` value rejects the entire list for that channel.

- **Declarative:** the device reports the failure to the management service and
  records the code and message below in its event log, which you can retrieve
  with a device log request.
- **Classic:** there is no mechanism to report anything back, so an invalid
  configuration is silently ignored and no servers are offered. If preset servers
  don't appear, check the value against the codes below.

| Code  | Meaning                                  | Fix                                                           |
| ----- | ---------------------------------------- | ------------------------------------------------------------- |
| `100` | An entry is not a valid server URL.      | Check for typos, stray whitespace, or a missing host.         |
| `101` | An entry does not use `https://`.        | Use `https://`; see the note on App Transport Security above. |
| `102` | More than 10 entries.                    | Reduce the list to 10 or fewer.                               |
| `103` | `serverUrls` is not an array of strings. | Send an array, even for a single URL.                         |

Codes at or above `1879048192` (`0x70000000`) are reserved by the system; the
codes above are all in the app-specific range.
