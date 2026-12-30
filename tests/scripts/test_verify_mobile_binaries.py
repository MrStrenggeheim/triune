# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the offline mobile verifier with synthetic archive members and image headers."""

import plistlib
import struct
import subprocess
import zipfile
import zlib
from pathlib import Path

import pytest

from scripts import verify_mobile_binaries as verify

IOS = "Payload/Triune.app/"
LEGAL = "base/assets/legal/"
MANIFEST = b"""<manifest xmlns:android="http://schemas.android.com/apk/res/android"
 package="io.github.mrstrenggeheim.triune.android"
 android:versionName="0.2.0" android:versionCode="1">
 <application android:networkSecurityConfig="@xml/network_security_config"
              android:usesCleartextTraffic="false">
   <activity android:name=".OAuthCallbackActivity" android:exported="true">
     <intent-filter>
       <action android:name="android.intent.action.VIEW"/>
       <category android:name="android.intent.category.DEFAULT"/>
       <category android:name="android.intent.category.BROWSABLE"/>
       <data android:scheme="io.github.mrstrenggeheim.triune.android"
             android:sspPrefix="/oauth/callback"/>
     </intent-filter>
   </activity>
 </application></manifest>"""


def archive(path, entries):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as bundle:
        for name, data in entries.items():
            bundle.writestr(name, data)
    return str(path)


def legal(root, *, flat=False):
    return {
        root + (Path(name).name if flat else name): (verify.ROOT / name).read_bytes()
        for name in verify.PACKAGE_FILES
    }


def ios(*, flat=True, **info):
    plist = {
        "CFBundleIdentifier": "io.github.mrstrenggeheim.triune.ios",
        "CFBundleShortVersionString": "0.2.0",
        "CFBundleVersion": "1",
        "CFBundlePackageType": "APPL",
        "CFBundleExecutable": "Triune",
        "CFBundleURLTypes": [
            {
                "CFBundleURLName": "io.github.mrstrenggeheim.triune.ios.deeplink",
                "CFBundleURLSchemes": ["triune"],
            }
        ],
        **info,
    }
    return {
        **legal(IOS, flat=flat),
        IOS + "mobile-site.json": verify.PUBLISHER_CONFIG.read_bytes(),
        IOS + "Info.plist": plistlib.dumps(plist, fmt=plistlib.FMT_BINARY),
        IOS + "PrivacyInfo.xcprivacy": verify.IOS_PRIVACY.read_bytes(),
        IOS + "Triune": b"\xcf\xfa\xed\xfe" + bytes(32),
    }


@pytest.mark.parametrize("flat", [True, False])
def test_ipa_legal_and_signing_evidence(tmp_path, capsys, flat):
    entries = ios(flat=flat)
    path = tmp_path / "signed.ipa"
    args = ["--ipa", archive(path, entries)]
    assert verify.main(args) == 0
    assert "unsigned or incomplete" in capsys.readouterr().out
    args.append("--require-signature-markers")
    assert verify.main(args) == 1
    entries[IOS + "_CodeSignature/CodeResources"] = b"marker"
    archive(path, entries)
    assert verify.main(args) == 0
    assert "Signing unverified" in capsys.readouterr().out


@pytest.mark.parametrize(
    "info",
    [
        {"CFBundleIdentifier": "other"},
        {"CFBundleVersion": "2"},
        {"CFBundleVersion": 1},
        {"CFBundleURLTypes": []},
        {
            "CFBundleURLTypes": [
                {
                    "CFBundleURLName": "io.github.mrstrenggeheim.triune.android.deeplink",
                    "CFBundleURLSchemes": ["triune"],
                }
            ]
        },
        {
            "CFBundleURLTypes": [
                {
                    "CFBundleURLName": "io.github.mrstrenggeheim.triune.ios.deeplink",
                    "CFBundleURLSchemes": ["io.github.mrstrenggeheim.triune.ios"],
                }
            ]
        },
        {"NSAppTransportSecurity": {"NSAllowsArbitraryLoadsInWebContent": True}},
        {"NSAppTransportSecurity~ipad": {"NSExceptionDomains": {"test.invalid": {}}}},
        {"OAuthClientID": "private-value"},
        {"OIDC_REDIRECT_URI": ""},
    ],
)
def test_ipa_rejects_non_release_metadata(tmp_path, capsys, info):
    assert verify.main(["--ipa", archive(tmp_path / "test.ipa", ios(**info))]) == 1
    assert "private-value" not in capsys.readouterr().err


def test_ipa_packaged_privacy_manifest(tmp_path, capsys):
    entries = ios()
    name = IOS + "PrivacyInfo.xcprivacy"
    privacy = plistlib.loads(entries.pop(name))
    path = tmp_path / "release.ipa"

    # A framework manifest cannot stand in for the app's own resource.
    entries[IOS + "Frameworks/SDK.framework/PrivacyInfo.xcprivacy"] = plistlib.dumps(privacy)
    args = ["--ipa", archive(path, entries)]
    assert verify.main(args) == 1
    assert "missing packaged PrivacyInfo.xcprivacy" in capsys.readouterr().err

    entries[name] = plistlib.dumps(privacy, fmt=plistlib.FMT_BINARY)
    archive(path, entries)
    assert verify.main(args) == 0

    entries[name] = plistlib.dumps({**privacy, "NSPrivacyTracking": 0})
    archive(path, entries)
    assert verify.main(args) == 1
    assert "unexpected iOS PrivacyInfo.xcprivacy contents" in capsys.readouterr().err

    entries[name] = b"malformed plist"
    archive(path, entries)
    assert verify.main(args) == 1


@pytest.mark.parametrize(
    "name",
    [IOS + "NOTICE", IOS + "LICENSES/Apache-2.0.txt", "../unsafe", "/bad", r"..\bad", "key.p8"],
)
def test_ipa_stale_ambiguous_or_unsafe(tmp_path, name):
    entries = {**ios(), name: b"bad"}
    assert verify.main(["--ipa", archive(tmp_path / "test.ipa", entries)]) == 1


def test_duplicate_member(tmp_path):
    path = tmp_path / "duplicate.ipa"
    archive(path, ios())
    with zipfile.ZipFile(path, "a") as bundle, pytest.warns(UserWarning, match="Duplicate"):
        bundle.writestr(IOS + "NOTICE", b"duplicate")
    assert verify.main(["--ipa", str(path)]) == 1


def network_policy(value=b"false", *, extra=b""):
    # Minimal AAPT2 XmlNode with raw attribute value and source position.
    def field(number, data):
        return bytes([8 * number + 2, len(data)]) + data

    attr = field(2, b"cleartextTrafficPermitted") + field(3, value)
    base = field(1, field(3, b"base-config") + field(4, attr))
    root = field(3, b"network-security-config") + field(5, base) + extra
    return field(1, root) + field(3, b"\x08\x01")


def test_policy_allows_whitespace_only():
    verify.check_policy(network_policy(extra=b"\x2a\x03\x12\x01\n"))
    with pytest.raises(verify.Invalid):
        verify.check_policy(network_policy(extra=b"\x2a\x03\x12\x01x"))


@pytest.fixture
def android(tmp_path):
    entries = {
        **legal(LEGAL),
        "base/assets/mobile-site.json": verify.PUBLISHER_CONFIG.read_bytes(),
        "BundleConfig.pb": b"config",
        "base/resources.pb": b"table",
        "base/dex/classes.dex": b"dex\n039\0",
        "base/manifest/AndroidManifest.xml": b"binary manifest",
        "base/res/xml/network_security_config.xml": network_policy(),
    }
    manifest = tmp_path / "AndroidManifest.xml"
    manifest.write_bytes(MANIFEST)
    return entries, manifest


@pytest.mark.parametrize("stale", [False, True])
def test_archives_require_matching_publisher_configuration(tmp_path, android, stale):
    aab, manifest = android
    ipa = ios()
    for entries, root in ((ipa, IOS), (aab, "base/assets/")):
        name = root + "mobile-site.json"
        if stale:
            entries[name] = b'{"baseURL":"https://another.example.com/triune"}'
        else:
            del entries[name]
    assert verify.main(["--ipa", archive(tmp_path / "candidate.ipa", ipa)]) == 1
    assert (
        verify.main(
            [
                "--aab",
                archive(tmp_path / "candidate.aab", aab),
                "--android-manifest",
                str(manifest),
            ]
        )
        == 1
    )


def test_aab_requires_evidence_and_checks_actual_members(tmp_path, capsys, android):
    entries, manifest = android
    path = tmp_path / "release.aab"
    args = ["--aab", archive(path, entries)]
    assert verify.main(args) == 1
    args.extend(["--android-manifest", str(manifest)])
    assert verify.main(args) == 0
    assert "linkage unverified" in capsys.readouterr().out
    assert verify.main([*args, "--require-signature-markers"]) == 1
    entries["base/res/xml/network_security_config.xml"] = network_policy(b"true")
    archive(path, entries)
    assert verify.main(args) == 1
    entries["base/res/xml/network_security_config.xml"] = network_policy()
    entries[LEGAL + "Apache-2.0.txt"] = entries.pop(LEGAL + "LICENSES/Apache-2.0.txt")
    archive(path, entries)
    assert verify.main(args) == 1


def test_explicit_builds_match_both_archives(tmp_path, capsys, android):
    entries, manifest = android
    manifest.write_bytes(MANIFEST.replace(b'versionCode="1"', b'versionCode="2100000000"'))
    args = [
        "--ipa",
        archive(tmp_path / "release.ipa", ios(CFBundleVersion="9999")),
        "--aab",
        archive(tmp_path / "release.aab", entries),
        "--android-manifest",
        str(manifest),
    ]
    ios_build = ["--ios-build", "9999"]
    android_build = ["--android-build", "2100000000"]
    assert verify.main([*args, *ios_build, *android_build]) == 0
    assert verify.main([*args, *android_build]) == 1
    assert "unexpected iOS CFBundleVersion" in capsys.readouterr().err
    assert verify.main([*args, *ios_build]) == 1
    assert "unexpected Android build" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("old", "new"),
    [
        (b'package="io.github.mrstrenggeheim.triune.android"', b'package="other"'),
        (b"0.2.0", b"0.2.1"),
        (b'CleartextTraffic="false"', b'CleartextTraffic="true"'),
        (b'usesCleartextTraffic="false"', b'debuggable="true"'),
        (b'exported="true"', b'exported="true" android:enabled="false"'),
        (
            b"</application>",
            b'<activity android:name=".OtherCallbackActivity" android:enabled="false"/>'
            b"</application>",
        ),
        (
            b"</application>",
            b'<activity-alias><intent-filter><data android:scheme="example"/>'
            b"</intent-filter></activity-alias></application>",
        ),
        (b'android:scheme="io.github.mrstrenggeheim.triune.android"', b'android:scheme="triune"'),
        (b"/oauth/callback", b"/mobile-redirect"),
        (b".OAuthCallbackActivity", b".OtherActivity"),
        (b'exported="true"', b'exported="false"'),
        (b"category.BROWSABLE", b"category.LAUNCHER"),
    ],
)
def test_android_manifest(old, new):
    with pytest.raises(verify.Invalid):
        verify.check_manifest(MANIFEST.replace(old, new))


def test_trusted_bundletool_links_resources(tmp_path, android, monkeypatch):
    entries, _ = android
    for name in ("MANIFEST.MF", "UPLOAD.SF", "UPLOAD.RSA"):
        entries["META-INF/" + name] = b"marker"
    jar = tmp_path / "trusted tool.jar"
    jar.write_bytes(b"fixture")
    path = tmp_path / "release.aab"
    resources = (
        b"0x7f010203 - xml/network_security_config\n"
        b"\t(default) - [FILE] res/xml/network_security_config.xml\n"
    )

    def run(command, **options):
        assert command[:4] == ["java", "-jar", str(jar), "dump"]
        assert command[5] == f"--bundle={path}"
        assert options["stderr"] == subprocess.DEVNULL and options["check"]
        if command[4] == "manifest":
            output = (
                MANIFEST.replace(b"@xml/network_security_config", b"0x7f010203")
                .replace(b'versionCode="1"', b'versionCode="12"')
                .replace(
                    b'".OAuthCallbackActivity"',
                    b'"io.github.mrstrenggeheim.triune.android.OAuthCallbackActivity"',
                )
            )
        else:
            assert command[6:] == ["--resource=xml/network_security_config", "--values"]
            output = resources
        return subprocess.CompletedProcess(command, 0, stdout=output)

    monkeypatch.setattr(subprocess, "run", run)
    args = [
        "--aab",
        archive(path, entries),
        "--bundletool",
        str(jar),
        "--require-signature-markers",
    ]
    assert verify.main(args) == 1
    args.extend(["--android-build", "12"])
    assert verify.main(args) == 0
    resources = resources.replace(b"010203", b"010204")
    assert verify.main(args) == 1


def png(width, height, color=2):
    def chunk(tag, data):
        crc = struct.pack(">I", zlib.crc32(tag + data))
        return struct.pack(">I", len(data)) + tag + data + crc

    header = struct.pack(">IIBBBBB", width, height, 8, color, 0, 0, 0)
    pixels = zlib.compress(bytes((1 + width * (4 if color == 6 else 3)) * height))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", pixels)
        + chunk(b"IEND", b"")
    )


def test_device_screenshots(tmp_path):
    iphone = tmp_path / "iphone.png"
    ipad = tmp_path / "ipad.PNG"
    iphone.write_bytes(png(2556, 1179))
    ipad.write_bytes(png(2064, 2752))
    args = ["--iphone-screenshots", str(iphone), "--ipad-screenshots", str(ipad)]
    assert verify.main(args) == 0
    assert verify.main(["--iphone-screenshots", str(ipad)]) == 1
    iphone.write_bytes(png(1206, 2622, 6))
    assert verify.main(args) == 1


def test_iphone_limit_per_display(tmp_path):
    args = ["--iphone-screenshots", str(tmp_path)]
    (tmp_path / "large.png").write_bytes(png(1320, 2868))
    assert verify.main(args) == 1
    medium = png(1206, 2622)
    for index in range(10):
        (tmp_path / f"{index}.png").write_bytes(medium)
    assert verify.main(args) == 0
    (tmp_path / "extra.png").write_bytes(medium)
    assert verify.main(args) == 1


def test_play_screenshot_limits_and_formats(tmp_path):
    args = ["--phone-screenshots", str(tmp_path)]
    assert verify.main(args) == 1
    (tmp_path / "first.png").write_bytes(png(320, 736))
    assert verify.main(args) == 1
    other = tmp_path / "second.jpeg"
    # Synthetic SOI, APP1, SOF0, SOS, entropy byte and EOI.
    other.write_bytes(
        b"\xff\xd8\xff\xe1\x00\x04xx\xff\xc0\x00\x0b\x08\x02\xd0\x01\x95\x01\x01\x11\x00"
        b"\xff\xda\x00\x08\x01\x01\x00\x00\x3f\x00x\xff\xd9"
    )
    assert verify.main(args) == 0
    other.write_bytes(png(320, 500))
    assert verify.main(args) == 1
    other.rename(tmp_path / "second.png")
    for data in (png(320, 737), png(319, 400), png(320, 360, 6), png(360, 600)[:-1]):
        (tmp_path / "first.png").write_bytes(data)
        assert verify.main(args) == 1


@pytest.mark.parametrize("args", [[], ["--iphone-screenshots", ""], ["--aab", " "]])
def test_missing_paths(args):
    with pytest.raises(SystemExit) as exc:
        verify.main(args)
    assert exc.value.code == 2


@pytest.mark.parametrize(
    ("flag", "archive_flag", "above_max"),
    [
        ("--ios-build", "--ipa", "10000"),
        ("--android-build", "--aab", "2100000001"),
    ],
)
def test_invalid_build_arguments(tmp_path, capsys, flag, archive_flag, above_max):
    for value in ("", "0", "-1", "+1", "01", "1.0", "1e2", "1_0", " 1", "1\n", "١", above_max):
        with pytest.raises(SystemExit) as exc:
            verify.main([archive_flag, str(tmp_path), f"{flag}={value}"])
        assert exc.value.code == 2
        assert "expected a whole decimal build number" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("flag", "archive_flag", "other_archive"),
    [
        ("--ios-build", "--ipa", "--aab"),
        ("--android-build", "--aab", "--ipa"),
    ],
)
def test_build_arguments_require_corresponding_archive(
    tmp_path, capsys, flag, archive_flag, other_archive
):
    with pytest.raises(SystemExit) as exc:
        verify.main([other_archive, str(tmp_path), flag, "1"])
    assert exc.value.code == 2
    assert f"{flag} requires {archive_flag}" in capsys.readouterr().err
