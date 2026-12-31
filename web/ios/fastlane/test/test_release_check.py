# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Run with python3 -B web/ios/fastlane/test/test_release_check.py."""

import plistlib
import shutil
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

IOS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(IOS / "bin"))

import release_check  # noqa: E402


class ReleaseCheckTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.ios = Path(scratch.name).resolve()

    def test_release_scheme_and_declarations(self):
        scheme = Path("Triune.xcodeproj/xcshareddata/xcschemes/Triune.xcscheme")
        for path in (
            scheme,
            Path("Triune/Info-Release.plist"),
            Path("Triune/PrivacyInfo.xcprivacy"),
        ):
            (self.ios / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(IOS / path, self.ios / path)
        release_check.check_native(self.ios)
        for name, key, value in (
            ("Info-Release.plist", "NSMicrophoneUsageDescription", " "),
            ("Info-Release.plist", "ITSAppUsesNonExemptEncryption", True),
            ("PrivacyInfo.xcprivacy", "NSPrivacyTracking", True),
            ("PrivacyInfo.xcprivacy", "NSPrivacyAccessedAPITypes", []),
        ):
            path = self.ios / "Triune" / name
            original = path.read_bytes()
            path.write_bytes(plistlib.dumps({**plistlib.loads(original), key: value}))
            with self.subTest(key=key), self.assertRaises(ValueError):
                release_check.check_native(self.ios)
            path.write_bytes(original)
        (self.ios / scheme).write_text(
            '<Scheme><ArchiveAction buildConfiguration="Debug"/></Scheme>'
        )
        with self.assertRaisesRegex(ValueError, "archive Release"):
            release_check.check_native(self.ios)

    def test_listing_rejects_missing_captures_extra_locales_and_links(self):
        shutil.copytree(IOS / "fastlane/metadata", self.ios / "metadata")
        captures = self.ios / "screenshots/en-US"
        captures.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, "Missing reviewed iphone"):
            release_check.check_listing(self.ios)
        (captures / "preview").symlink_to(self.ios / "metadata/en-US/name.txt")
        with self.assertRaisesRegex(ValueError, "regular files"):
            release_check.check_listing(self.ios)
        (self.ios / "metadata/fr").mkdir()
        with self.assertRaisesRegex(ValueError, "unexpected files or locales"):
            release_check.check_listing(self.ios)


if __name__ == "__main__":
    unittest.main()
