"""Exercise the offline checks on disposable files without modifying the checkout."""

import base64
import json
import plistlib
import subprocess
from pathlib import Path

import pytest

from scripts import mobile_release_check as release


@pytest.fixture
def tree(tmp_path: Path) -> Path:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    (tmp_path / "NOTICE").write_text("Credits\nBased on Previous (example)\n")
    return tmp_path


def test_scan_working_files_and_only_root_notice(tree):
    for name in ("LICENSE", "LICENSING.md", "MODIFICATIONS.md"):
        (tree / name).write_text("Previous")
    (tree / ".gitignore").write_text("private\n")
    (tree / "private").write_text("Previous")
    (tree / "linked").symlink_to("private")
    (tree / "dangling").symlink_to("missing")
    (tree / "PrEVious client\n.txt").touch()
    (tree / "docs").mkdir()
    (tree / "docs/NOTICE").write_bytes(b"first\n\x00\xffPREVIOUS")
    files, errors = release.scan(tree)
    assert files.isdisjoint({"linked", "private", "dangling"})
    assert len(errors) == 5
    for name in ("LICENSE", "LICENSING.md", "MODIFICATIONS.md"):
        assert f"{name}:1: upstream name" in errors
    assert any("PrEVious client\n.txt" in error for error in errors)
    assert any("docs/NOTICE:2" in error for error in errors)


def test_scan_cached_paths_uses_current_contents_and_skips_missing_or_linked_parents(
    tree, monkeypatch
):
    (tree / "changed").write_text("previous")
    (tree / "redirect").symlink_to(tree, target_is_directory=True)
    monkeypatch.setattr(
        subprocess, "check_output", lambda *args, **kwargs: b"changed\0gone\0redirect/changed\0"
    )
    files, errors = release.scan(tree)
    assert files == {"changed"}
    assert len(errors) == 1 and "changed:1" in errors[0]


def test_missing_attribution_fails_closed(tree):
    (tree / "NOTICE").write_text("Credits\n")
    with pytest.raises(ValueError, match="Based on"):
        release.scan(tree)


def test_link_names_and_targets_are_checked_without_following_them(tree):
    (tree / "PreVious-command").symlink_to("missing")
    (tree / "run").symlink_to("../previous-client")
    files, errors = release.scan(tree)
    assert files == {"NOTICE"}
    assert set(errors) == {
        "PreVious-command: rename path containing upstream name",
        "run: upstream name in link target",
    }


def test_diagnostics_name_each_broken_release_input(tree):
    for name, value in {
        "web/electron/package.json": "{",
        f"{release.JAVA}/MainActivity.kt": "package wrong.app",
        f"{release.FASTLANE}/metadata/copyright.txt": "Databricks Inc.",
        f"{release.PLAY}/contact-website.txt": "https://example.test/",
        f"{release.LISTING}/short-description.txt": "x" * 81,
        f"{release.METADATA}/keywords.txt": "é" * 51,
    }.items():
        path = tree / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)
    errors = "\n".join(release.check(tree))
    assert "package.json: Expecting" in errors
    assert "MainActivity.kt: align source path" in errors
    assert "copyright.txt: remove inherited seller" in errors
    assert f"contact-website.txt: derive this link from {release.SITE_CONFIG}" in errors
    assert "short-description.txt: expected 1–80 characters, found 81" in errors
    assert "keywords.txt: expected 1–100 UTF-8 bytes, found 102" in errors


def test_offline_preparation_never_connects_and_unset_site_blocks_distribution(
    monkeypatch, capsys
):
    monkeypatch.setattr(release, "check", lambda root: [])
    monkeypatch.setattr(release, "read_site", lambda root: None)
    monkeypatch.setattr(
        release, "verify_public_site", lambda site: pytest.fail("unexpected request")
    )
    assert release.main([]) == 0
    assert "distribution is on hold" in capsys.readouterr().out
    assert release.main(["--require-live-site"]) == 1
    assert release.SITE_CONFIG in capsys.readouterr().err


def test_live_check_is_explicit_and_prints_links_only_on_success(monkeypatch, capsys):
    base = "https://studio.example.com/triune"
    checked = []
    monkeypatch.setattr(release, "check", lambda root: [])
    monkeypatch.setattr(release, "read_site", lambda root: base)
    monkeypatch.setattr(release, "verify_public_site", checked.append)
    assert release.main([]) == 0 and not checked
    assert base not in capsys.readouterr().out
    assert release.main(["--require-live-site"]) == 0 and checked == [base]
    output = capsys.readouterr().out
    for page in ("privacy", "support", "deletion"):
        assert f"{base}/{page}/" in output

    def unavailable(site):
        raise ValueError("unavailable")

    monkeypatch.setattr(release, "verify_public_site", unavailable)
    assert release.main(["--require-live-site"]) == 1
    assert base not in capsys.readouterr().out


def test_callbacks_validate_the_allowlist_without_executing_server_code():
    urls = {f"{app}:/oauth/callback" for app in (release.IOS, release.ANDROID)}
    source = f"NATIVE_APP_REDIRECT_URIS: frozenset[str] = frozenset({urls!r})"
    release.callbacks(f"{source}\nraise RuntimeError")
    with pytest.raises(ValueError, match="expected"):
        release.callbacks(f"# {source}\nNATIVE_APP_REDIRECT_URIS = {urls | {'other:/callback'}!r}")


def test_manifest_checks_the_exported_callback_receiver():
    manifest = """<manifest xmlns:a="http://schemas.android.com/apk/res/android">
      <application a:label="@string/app_name" a:allowBackup="false" a:icon="@mipmap/ic_launcher"
                   a:networkSecurityConfig="@xml/network_security_config">
        <activity a:name=".OAuthCallbackActivity" a:exported="true">
          <intent-filter>
            <action a:name="android.intent.action.VIEW"/>
            <category a:name="android.intent.category.BROWSABLE"/>
            <category a:name="android.intent.category.DEFAULT"/>
            <data a:scheme="${applicationId}" a:sspPrefix="/oauth/callback"/>
          </intent-filter>
        </activity>
      </application></manifest>"""
    release.android_manifest(manifest)
    with pytest.raises(ValueError, match="secondary"):
        release.android_manifest(
            manifest.replace(
                "</application>",
                '<activity a:name=".OtherCallbackActivity" a:enabled="false"/></application>',
            )
        )
    with pytest.raises(ValueError, match="callback"):
        release.android_manifest(manifest.replace("${applicationId}", "other"))
    with pytest.raises(ValueError, match="BROWSABLE"):
        release.android_manifest(manifest.replace("BROWSABLE", "DEFAULT"))


def test_android_rejects_drift_between_namespace_and_installed_app():
    settings = f'val triuneAppId = "{release.ANDROID}"\nnamespace = triuneAppId\n'
    with pytest.raises(ValueError, match="applicationId"):
        release.android_build(settings + 'applicationId = "wrong"')


def test_ios_team_and_store_configuration():
    with pytest.raises(ValueError, match="signing team"):
        release.ios_project('DEVELOPMENT_TEAM = "ABCDEF1234";')
    flags = """#if DEBUG
    static let storeRelease = false
    #else
    static let storeRelease = true
    #endif"""
    release.ios_flags(flags)
    with pytest.raises(ValueError, match="storeRelease"):
        release.ios_flags(flags.replace("true", "false"))


def test_plist_rejects_debug_transport_in_release():
    info = {
        "CFBundleIdentifier": "$(PRODUCT_BUNDLE_IDENTIFIER)",
        "CFBundleShortVersionString": "$(MARKETING_VERSION)",
        "CFBundleVersion": "$(CURRENT_PROJECT_VERSION)",
        "CFBundleURLTypes": [{"CFBundleURLSchemes": ["triune"]}],
        "NSAppTransportSecurity": {"NSAllowsArbitraryLoadsInWebContent": True},
    }
    data = plistlib.dumps(info).decode()
    release.ios_plist(data, "Debug")
    with pytest.raises(ValueError, match="fixed iOS"):
        release.ios_plist(
            plistlib.dumps({**plistlib.loads(data.encode()), "OAuthClientID": ""}).decode(),
            "Debug",
        )
    with pytest.raises(ValueError, match="transport"):
        release.ios_plist(data, "Release")


@pytest.mark.parametrize(
    "line",
    [
        'team_id("ABCDEF1234")',
        "export_team_id: 'ABCDEF1234'",
        'xcargs = "DEVELOPMENT_TEAM=ABCDEF1234"',
    ],
)
def test_fastlane_rejects_pinned_teams(line):
    source = f'app_identifier("{release.IOS}")\nteam_id(ENV["TEAM"])\n'
    release.fastlane(source, "Appfile")
    with pytest.raises(ValueError, match="signing team"):
        release.fastlane(source + line, "Appfile")


def test_electron_signing_and_legal_resources():
    build = {
        "appId": f"{release.BASE}.desktop",
        "productName": "Triune",
        "protocols": [{"schemes": ["triune"]}],
        "extraResources": [{"to": "legal", "filter": [*release.LEGAL, "LICENSES/*.txt"]}],
    }
    release.desktop(json.dumps({"build": build}))
    with pytest.raises(ValueError, match="signer"):
        release.desktop(json.dumps({"build": {**build, "mac": {"identity": "Fixed"}}}))
    with pytest.raises(ValueError, match="NOTICE"):
        release.desktop(json.dumps({"build": {**build, "extraResources": []}}))


def test_listing_boundaries_account_for_trailing_newline_and_utf8():
    release.listing("é" * 50 + "\n", "keywords", 100)
    release.listing("é" * 80 + "\n", "short-description", 80)
    with pytest.raises(ValueError, match="existing"):
        release.listing("Triune is free and self-hosted", "description", 4000)


def test_graphic_dimensions_and_truncation():
    image = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUB"
        "AScY42YAAAAASUVORK5CYII="
    )
    release.png(image, 1, 1)
    with pytest.raises(ValueError, match="1x1"):
        release.png(image[:-12], 1, 1)
    with pytest.raises(ValueError, match="1024x500"):
        release.png(image, 1024, 500)
