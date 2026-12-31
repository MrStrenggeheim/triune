# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Validate Triune iOS inputs without Xcode, signing credentials or uploads."""

import argparse
import plistlib
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from xml.parsers.expat import ExpatError

IOS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(IOS.parents[1]))

from scripts import mobile_release_check as mobile  # noqa: E402
from scripts import verify_mobile_binaries as binaries  # noqa: E402


def check_native(ios: Path) -> None:
    scheme = ios / "Triune.xcodeproj/xcshareddata/xcschemes/Triune.xcscheme"
    archive = ET.parse(scheme).find("ArchiveAction")
    if archive is None or archive.get("buildConfiguration") != "Release":
        raise ValueError("Triune scheme must archive Release")

    app = ios / "Triune"
    info = plistlib.loads((app / "Info-Release.plist").read_bytes())
    if not isinstance(info, dict):
        raise ValueError("Invalid Info-Release.plist")
    for service in ("Camera", "Microphone", "SpeechRecognition", "LocalNetwork"):
        key = f"NS{service}UsageDescription"
        if not isinstance(info.get(key), str) or not info[key].strip():
            raise ValueError(f"Review missing Release {key}")
    if info.get("ITSAppUsesNonExemptEncryption") is not False:
        raise ValueError("Review changed export compliance declaration before distribution")

    privacy = plistlib.loads((app / "PrivacyInfo.xcprivacy").read_bytes())
    if (
        not isinstance(privacy, dict)
        or privacy.get("NSPrivacyTracking") is not False
        or privacy.get("NSPrivacyTrackingDomains", []) != []
        or privacy.get("NSPrivacyCollectedDataTypes") != []
        or privacy.get("NSPrivacyAccessedAPITypes")
        != [
            {
                "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryUserDefaults",
                "NSPrivacyAccessedAPITypeReasons": ["CA92.1", "AC6B.1"],
            }
        ]
    ):
        raise ValueError("Review changed PrivacyInfo.xcprivacy and update App Privacy answers")


def locale_files(directory: Path) -> list[Path]:
    locale = directory / "en-US"
    if directory.is_symlink() or locale.is_symlink() or not locale.is_dir():
        raise ValueError(f"Provide a local fastlane/{directory.name}/en-US directory")
    if list(directory.iterdir()) != [locale]:
        raise ValueError(f"Review unexpected files or locales in fastlane/{directory.name}")
    files = sorted(locale.iterdir())
    if not all(mobile.regular_file(path) for path in files):
        raise ValueError(f"Expected regular files in fastlane/{directory.name}/en-US")
    return files


def check_listing(fastlane: Path) -> None:
    fields = {"name", "subtitle", "description", "keywords", "promotional_text"}
    if {p.name for p in locale_files(fastlane / "metadata")} != {f"{f}.txt" for f in fields}:
        raise ValueError("Review unexpected or missing en-US listing metadata")
    files = locale_files(fastlane / "screenshots")
    if not all(path.name.startswith(("iphone-", "ipad-")) for path in files):
        raise ValueError("Prefix each reviewed Release capture with iphone- or ipad-")
    for platform in ("iphone", "ipad"):
        captures = [path for path in files if path.name.startswith(platform + "-")]
        if not captures:
            raise ValueError(f"Missing reviewed {platform} Release screenshots")
        binaries.screenshots(platform, captures)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--listing", action="store_true", help="require both Release capture sets")
    parser.add_argument(
        "--require-live-site", action="store_true", help="also fetch the public publisher pages"
    )
    args = parser.parse_args()
    print("Validation only. No signing, Apple login, upload or submission.", flush=True)
    try:
        check_native(IOS)
        print("PASS Release scheme, permission strings and privacy declarations", flush=True)
        if args.listing:
            check_listing(IOS / "fastlane")
            print("PASS en-US listing files and screenshot dimensions", flush=True)
        else:
            print("SKIP listing assets (use --listing before prod)", flush=True)
    except (OSError, ValueError, ET.ParseError, ExpatError, plistlib.InvalidFileException) as exc:
        print(f"BLOCKED {exc}", file=sys.stderr)
        return 1
    if mobile.main(["--require-live-site"] if args.require_live_site else []):
        print("BLOCKED release inputs or publisher pages", file=sys.stderr)
        return 1
    print("MANUAL Confirm seller, build, signing, devices, privacy and export per RELEASE.md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
