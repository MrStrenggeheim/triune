"""Check Triune's native release inputs without building or signing.

Offline by default. Only --require-live-site contacts the publisher's pages.
"""

import argparse
import ast
import json
import os
import plistlib
import re
import struct
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from xml.parsers.expat import ExpatError

if __package__:
    from .mobile_site import read_site, verify_public_site
else:
    from mobile_site import read_site, verify_public_site

ROOT = Path(__file__).resolve().parents[1]
BASE = "io.github.mrstrenggeheim.triune"
ANDROID, IOS = f"{BASE}.android", f"{BASE}.ios"
CALLBACK = "/oauth/callback"
SITE_CONFIG = "web/platform-assets/mobile-site.json"
APP = "web/android/app"
MAIN = f"{APP}/src/main"
JAVA = f"{MAIN}/java/{ANDROID.replace('.', '/')}"
PLAY = f"{MAIN}/play"
LISTING = f"{PLAY}/listings/en-US"
FASTLANE = "web/ios/fastlane"
METADATA = f"{FASTLANE}/metadata/en-US"
LEGAL = ("LICENSE", "NOTICE", "LICENSING.md", "MODIFICATIONS.md")
LICENSE_FILES = (
    "Apache-2.0.txt",
    "PolyForm-Noncommercial-1.0.0.txt",
    "Bundled-notices.txt",
    "Triune-changes.txt",
)


def require(condition: object, message: str) -> None:
    if not condition:
        raise ValueError(message)


def regular_file(path: Path) -> bool:
    # A tracked directory can have been replaced with a link in the working tree.
    return not any(p.is_symlink() for p in (*reversed(path.parents), path)) and path.is_file()


def scan(root: Path) -> tuple[set[str], list[str]]:
    notice = root / "NOTICE"
    require(regular_file(notice), "NOTICE must be a regular file")
    match = re.search(rb"^Based on (\S+)", notice.read_bytes(), re.M)
    if not match:
        raise ValueError("NOTICE needs the upstream 'Based on …' attribution")
    upstream = match[1].lower()
    names = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=root
    )
    files, errors = set(), []
    for raw in names.split(b"\0"):
        if not raw:
            continue
        name = os.fsdecode(raw)
        path = root / name
        if upstream in raw.lower():
            errors.append(f"{name}: rename path containing upstream name")
        if not regular_file(path):
            # Inspect the link text only. Never read a linked destination.
            if (
                not any(parent.is_symlink() for parent in reversed(path.parents))
                and path.is_symlink()
                and upstream in os.fsencode(path.readlink()).lower()
            ):
                errors.append(f"{name}: upstream name in link target")
            continue
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            continue
        files.add(name)
        if name != "NOTICE":
            offset = data.lower().find(upstream)
            if offset >= 0:
                errors.append(f"{name}:{data.count(b'\n', 0, offset) + 1}: upstream name")
        if name.startswith((f"{FASTLANE}/metadata/", f"{PLAY}/")) and name.endswith(".txt"):
            if re.search(rb"databricks|open[ -]source", data, re.I):
                errors.append(f"{name}: remove inherited seller or incorrect license claim")
        if name.startswith(f"{APP}/src/") and name.endswith((".kt", ".java")):
            package = re.search(rb"^package\s+([\w.]+)", data, re.M)
            source = path.relative_to(root / APP / "src")
            directory = ".".join(source.parts[2:-1])
            if (
                not package
                or package[1].decode() != directory
                or not (directory == ANDROID or directory.startswith(ANDROID + "."))
            ):
                errors.append(f"{name}: align source path and package under {ANDROID}")
    return files, errors


def android_build(text: str) -> None:
    text = re.sub(r"(?m)^\s*//.*", "", text)
    settings = dict(re.findall(r"(?m)^\s*(?:val )?(\w+)\s*=\s*(.+)", text))
    for key, expected in {
        "triuneAppId": f'"{ANDROID}"',
        "namespace": "triuneAppId",
        "applicationId": "triuneAppId",
        "minSdk": "28",
        "targetSdk": "36",
        "compileSdk": "37",
        "versionCode": "appVersionCode",
        "versionName": "appVersionName",
        "signRelease": 'providers.gradleProperty("triuneSignRelease").orNull == "true"',
    }.items():
        require(settings.get(key) == expected, f"expected {key} = {expected}")
    for key, default in (("appVersionCode", "1"), ("appVersionName", '"0.2.0"')):
        require(settings.get(key, "").endswith(f"?: {default}"), f"default {key} to {default}")
    blocks = dict(re.findall(r"\b(debug|release)\s*\{([^}]*)", text))
    for variant, flag in (("debug", "false"), ("release", "true")):
        field = f'buildConfigField("boolean", "STORE_RELEASE", "{flag}")'
        require(field in blocks.get(variant, ""), f"{variant} must set STORE_RELEASE to {flag}")
    declarations(
        blocks["release"],
        'manifestPlaceholders["workspaceEnabled"] = "false"',
        '"DATABRICKS_OAUTH_CLIENT_ID", quotedBuildConfig("")',
        '"DATABRICKS_OAUTH_REDIRECT_URL", quotedBuildConfig("")',
    )
    declarations(
        text,
        'include("LICENSE", "NOTICE", "LICENSING.md", "MODIFICATIONS.md", "LICENSES/**")',
        "dependsOn(stageDistributionLicenses)",
        ".assets.directories += distributionAssets.get().asFile.absolutePath",
        'buildProperty("databricksOAuthClientId").orEmpty()',
        'buildProperty("databricksOAuthRedirectUrl").orEmpty()',
    )
    require(
        "libs.plugins.play.publisher" not in text and "com.github.triplet.play" not in text,
        "remove the Gradle Play publishing plugin",
    )


def android_manifest(text: str) -> None:
    android = "{http://schemas.android.com/apk/res/android}"
    app = ET.fromstring(text).find("application")
    if app is None:
        raise ValueError("missing application")
    for key, value in {
        "allowBackup": "false",
        "label": "@string/app_name",
        "icon": "@mipmap/ic_launcher",
        "networkSecurityConfig": "@xml/network_security_config",
    }.items():
        require(app.get(android + key) == value, f"set android:{key} to {value}")
    activity = app.find(f"activity[@{android}name='.OAuthCallbackActivity']")
    if activity is None or activity.get(android + "exported") != "true":
        raise ValueError("export .OAuthCallbackActivity for native sign-in")
    filters = activity.findall("intent-filter")
    require(len(filters) == 1, "register one OIDC intent filter")
    intent = filters[0]
    for kind, name in (("action", "VIEW"), ("category", "BROWSABLE"), ("category", "DEFAULT")):
        expected = f"android.intent.{kind}.{name}"
        require(intent.find(f"{kind}[@{android}name='{expected}']") is not None, f"add {expected}")
    data = intent.findall("data")
    expected_data = {android + "scheme": "${applicationId}", android + "sspPrefix": CALLBACK}
    require(len(data) == 1 and data[0].attrib == expected_data, f"register {ANDROID}:{CALLBACK}")
    workspace = app.find(f"activity[@{android}name='.WorkspaceCallbackActivity']")
    require(
        workspace is not None and workspace.get(android + "enabled") == "${workspaceEnabled}",
        "gate workspace callback on workspaceEnabled",
    )


def ios_project(text: str) -> None:
    team = r'\b(?:DEVELOPMENT_TEAM|DevelopmentTeam)(?:\[.*?\])?"?\s*=\s*"?\w'
    require(not re.search(team, text), "remove hardcoded Apple signing team")
    variants = []
    config = r"buildSettings\s*=\s*\{(.*?)\};\s*name\s*=\s*(\w+);"
    for body, variant in re.findall(config, text, re.S):
        settings = dict(re.findall(r'(\w+)\s*=\s*"?([^";]*)"?;', body))
        if variant == "Release":
            require(
                "DEBUG" not in settings.get("SWIFT_ACTIVE_COMPILATION_CONDITIONS", ""),
                "remove DEBUG from Release",
            )
        for key in ("DATABRICKS_OAUTH_CLIENT_ID", "DATABRICKS_OAUTH_REDIRECT_URL"):
            require(not settings.get(key), f"remove {variant} default for {key}")
        if "INFOPLIST_FILE" not in settings:
            continue
        variants.append(variant)
        for key, value in {
            "PRODUCT_BUNDLE_IDENTIFIER": IOS,
            "INFOPLIST_FILE": f"Triune/Info-{variant}.plist",
            "APP_DISPLAY_NAME": "Triune",
            "MARKETING_VERSION": "0.2.0",
            "CURRENT_PROJECT_VERSION": "1",
        }.items():
            require(settings.get(key) == value, f"{variant} expected {key} = {value!r}")
    require(sorted(variants) == ["Debug", "Release"], "expected Debug and Release app settings")
    resources = re.findall(r"isa = PBXResourcesBuildPhase;.*?files = \((.*?)\);", text, re.S)
    for name in (
        "AppIcon.icon",
        "PrivacyInfo.xcprivacy",
        "mobile-site.json",
        *LEGAL,
        *LICENSE_FILES,
    ):
        require(
            resources and f"{name} in Resources" in resources[0], f"bundle {name} in Resources"
        )


def ios_plist(text: str, variant: str) -> None:
    info = plistlib.loads(text.encode())
    for key, setting in {
        "CFBundleIdentifier": "PRODUCT_BUNDLE_IDENTIFIER",
        "CFBundleShortVersionString": "MARKETING_VERSION",
        "CFBundleVersion": "CURRENT_PROJECT_VERSION",
    }.items():
        require(info.get(key) == f"$({setting})", f"set {key} from {setting}")
    schemes = [s for item in info["CFBundleURLTypes"] for s in item["CFBundleURLSchemes"]]
    require(schemes == ["triune"], "register only the triune deep link")
    if variant == "Release":
        require(not info.get("NSAppTransportSecurity"), "remove release transport exceptions")
        require(
            not any(k.startswith("DatabricksOAuth") for k in info),
            "remove workspace OAuth from release plist",
        )


def ios_flags(text: str) -> None:
    debug = r"#if DEBUG\s+static let storeRelease = false\s+"
    release = r"#else\s+static let storeRelease = true\s+#endif"
    require(re.search(debug + release, text), "enable storeRelease only outside DEBUG")


def fastlane(text: str, filename: str) -> None:
    text = re.sub(r"(?m)^\s*#.*", "", text)
    registration = f'app_identifier("{IOS}")' if filename == "Appfile" else f'BUNDLE_ID = "{IOS}"'
    require(registration in text, f"set {registration}")
    team = (
        r"""\b(?:team|(?:itc_|export_)?team_id|development_team)\s*[(=:]?\s*"""
        r"""(?:["'][A-Z0-9]+["']|[A-Z0-9]{10}\b|\d+\b)"""
    )
    require(not re.search(team, text, re.I), "supply signing team through the environment")
    require(
        not re.search(r"(?:submit_for_review|automatic_release):\s*true", text),
        "keep review submission and release manual",
    )


def desktop(text: str) -> None:
    package = json.loads(text)
    build = package["build"]
    require(build.get("appId") == f"{BASE}.desktop", f"set build.appId to {BASE}.desktop")
    require(build.get("productName") == "Triune", "set build.productName to Triune")
    require(
        [s for p in build["protocols"] for s in p["schemes"]] == ["triune"],
        "register only the triune protocol",
    )
    signer = {"identity", "publisherName", "certificateSubjectName", "certificateSha1"}
    for target in ("mac", "mas", "dmg", "win"):
        config = build.get(target, {})
        for key in signer:
            require(not config.get(key), f"remove pinned signer build.{target}.{key}")
    require("Developer ID Application:" not in text, "remove embedded signer")
    require(
        any(
            item.get("to") == "legal" and {*LEGAL, "LICENSES/*.txt"} <= set(item["filter"])
            for item in build["extraResources"]
            if isinstance(item, dict)
        ),
        "include LICENSE, NOTICE, LICENSING.md, MODIFICATIONS.md and LICENSES/*.txt under legal",
    )


def callbacks(text: str) -> None:
    for statement in ast.parse(text).body:
        if not isinstance(statement, ast.AnnAssign | ast.Assign):
            continue
        target = statement.target if isinstance(statement, ast.AnnAssign) else statement.targets[0]
        if not isinstance(target, ast.Name) or target.id != "NATIVE_APP_REDIRECT_URIS":
            continue
        value = statement.value
        if isinstance(value, ast.Call) and ast.unparse(value.func) == "frozenset" and value.args:
            value = value.args[0]
        expected = {f"{app}:{CALLBACK}" for app in (ANDROID, IOS)}
        require(set(ast.literal_eval(value)) == expected, f"expected {sorted(expected)}")
        return
    raise ValueError("missing NATIVE_APP_REDIRECT_URIS")


def listing(text: str, field: str, limit: int) -> None:
    text = text.removesuffix("\n")
    size = len(text.encode()) if field == "keywords" else len(text)
    unit = "UTF-8 bytes" if field == "keywords" else "characters"
    require(text.strip() and size <= limit, f"expected 1–{limit} {unit}, found {size}")
    if field in ("name", "title"):
        require(text == "Triune", "expected Triune")
    if field in ("full-description", "description"):
        for word in ("Triune", "free", "self-hosted", "existing"):
            require(re.search(rf"\b{word}\b", text, re.I), f"explain companion access ({word})")


def png(data: bytes, width: int, height: int) -> None:
    header = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(">II", width, height)
    require(
        data.startswith(header) and b"IDAT" in data and data.endswith(b"IEND\xaeB\x60\x82"),
        f"expected a {width}x{height} PNG",
    )


def android_strings(text: str) -> None:
    strings = ET.fromstring(text)
    require(strings.findtext("string[@name='app_name']") == "Triune", "set app_name to Triune")
    for key in ("privacy_url", "support_url"):
        require(strings.find(f"string[@name='{key}']") is None, f"derive {key} from {SITE_CONFIG}")


def declarations(text: str, *expected: str) -> None:
    code = re.sub(r"(?m)^\s*//.*", "", text)
    for declaration in expected:
        require(declaration in code, f"expected {declaration}")


def check(root: Path) -> list[str]:
    files, errors = scan(root)
    resources = {
        *LEGAL,
        SITE_CONFIG,
        "web/platform-assets/AppIcon.icon/icon.json",
        "web/ios/Triune/PrivacyInfo.xcprivacy",
        f"{MAIN}/res/mipmap-anydpi-v26/ic_launcher.xml",
        f"{JAVA}/OAuthCallbackActivity.kt",
        *(f"LICENSES/{name}" for name in LICENSE_FILES),
    }
    for name in sorted(resources - files):
        errors.append(f"{name}: restore required release input")
    if SITE_CONFIG in files:
        try:
            read_site(root)
        except (OSError, ValueError) as error:
            errors.append(f"{SITE_CONFIG}: {error}")

    def validate(name, validator, *args):
        if name not in files:
            errors.append(f"{name}: missing regular file in working tree")
            return
        try:
            data = (root / name).read_bytes()
            validator(data if validator is png else data.decode(), *args)
        except (
            OSError,
            ValueError,
            SyntaxError,
            ExpatError,
            ET.ParseError,
            plistlib.InvalidFileException,
            KeyError,
            TypeError,
            AttributeError,
        ) as exc:
            errors.append(f"{name}: {exc}")

    validate("triune/server/routes/auth.py", callbacks)
    validate("web/electron/package.json", desktop)
    validate(f"{APP}/build.gradle.kts", android_build)
    validate(f"{MAIN}/AndroidManifest.xml", android_manifest)
    validate(f"{MAIN}/res/values/strings.xml", android_strings)
    validate(
        f"{JAVA}/MainActivity.kt", declarations, "requireCompanion = BuildConfig.STORE_RELEASE"
    )
    validate(
        f"{JAVA}/OidcCredentials.kt",
        declarations,
        "SCHEME = BuildConfig.APPLICATION_ID",
        f'PATH = "{CALLBACK}"',
        'REDIRECT_URI = "$SCHEME:$PATH"',
    )
    validate(
        f"{JAVA}/NativeBridgeScript.kt", declarations, "storeRelease: ${BuildConfig.STORE_RELEASE}"
    )
    validate("web/ios/Triune.xcodeproj/project.pbxproj", ios_project)
    for variant in ("Debug", "Release"):
        validate(f"web/ios/Triune/Info-{variant}.plist", ios_plist, variant)
    for filename in ("Appfile", "Fastfile"):
        validate(f"{FASTLANE}/{filename}", fastlane, filename)
    validate(
        "web/ios/Triune/OidcCredentials.swift",
        declarations,
        f'callbackScheme = "{IOS}"',
        f'redirectURI = "{IOS}:{CALLBACK}"',
        f'callbackPath = "{CALLBACK}"',
    )
    validate("web/ios/Triune/ServerURL.swift", ios_flags)
    validate("web/ios/Triune/TriuneWebView.swift", declarations, r"storeRelease: \(storeRelease)")
    validate(f"{APP}/build.gradle.kts", declarations, "mobile-site.json")
    validate(f"{FASTLANE}/Fastfile", declarations, "--require-live-site")
    for stale in (
        f"{PLAY}/privacy-policy-url.txt",
        f"{PLAY}/contact-website.txt",
        f"{METADATA}/support_url.txt",
        f"{METADATA}/privacy_url.txt",
    ):
        if stale in files:
            errors.append(f"{stale}: derive this link from {SITE_CONFIG}")
    for field, limit in {
        "name": 30,
        "subtitle": 30,
        "description": 4000,
        "promotional_text": 170,
        "keywords": 100,
    }.items():
        validate(f"{METADATA}/{field}.txt", listing, field, limit)
    for field, limit in {"title": 30, "short-description": 80, "full-description": 4000}.items():
        validate(f"{LISTING}/{field}.txt", listing, field, limit)
    for asset, width, height in (("icon", 512, 512), ("feature-graphic", 1024, 500)):
        validate(f"{LISTING}/graphics/{asset}/{asset}.png", png, width, height)
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument(
        "--require-live-site",
        action="store_true",
        help="require the configured public HTTPS pages and print their verified listing URLs",
    )
    args = parser.parse_args(argv)
    site = None
    try:
        errors = check(ROOT)
        if not errors:
            site = read_site(ROOT)
            if args.require_live_site:
                require(
                    site is not None,
                    f"Set the approved baseURL in {SITE_CONFIG} before distribution.",
                )
                verify_public_site(site)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        errors = [str(exc)]
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print("Triune release inputs passed (repository, Android, iOS, Electron).")
    if args.require_live_site:
        for page in ("privacy", "support", "deletion"):
            print(f"{page}: {site}/{page}/")
    elif not site:
        print("Publisher site is unset. Store distribution is on hold.")
    else:
        print("Offline only. Run with --require-live-site before distribution.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
