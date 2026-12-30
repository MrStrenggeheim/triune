# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Inspect local Triune release archives and single-locale screenshot sets offline.

Only requested inputs are checked. Unsigned builds can pass content checks.
Verify signatures separately with platform tools and review actual captures before submission.
"""

import argparse
import plistlib
import re
import stat
import struct
import subprocess
import sys
import zipfile
import zlib
from functools import partial
from pathlib import Path
from xml.etree import ElementTree
from xml.parsers.expat import ExpatError

if __package__:
    from .attribution import PACKAGE_FILES
else:
    from attribution import PACKAGE_FILES

ROOT = Path(__file__).resolve().parents[1]
APP = "io.github.mrstrenggeheim.triune"
IOS_APP_ID = APP + ".ios"
ANDROID_APP_ID = APP + ".android"
VERSION = "0.2.0"
DEFAULT_BUILD = "1"
# Apple's four-digit first CFBundleVersion component and Google Play's versionCode limit.
IOS_BUILD_MAX = 9_999
ANDROID_BUILD_MAX = 2_100_000_000
IOS_PRIVACY = ROOT / "web/ios/Triune/PrivacyInfo.xcprivacy"
PUBLISHER_CONFIG = ROOT / "web/platform-assets/mobile-site.json"
ANDROID = "{http://schemas.android.com/apk/res/android}"
POLICY = "xml/network_security_config"
MAX_METADATA = 2 * 1024 * 1024
# The server supplies the OIDC configuration for the selected connection.
FIXED_OAUTH = re.compile(r"(?:oauth|oidc)_?(?:client_?(?:id|secret)|redirect_?ur[il])", re.I)


class Invalid(ValueError):
    """Report only fixed diagnostics, never manifest values, paths or tool output."""


def require(condition: object, message: str) -> None:
    if not condition:
        raise Invalid(message)


def check_entries(archive: zipfile.ZipFile) -> None:
    seen = set()
    for entry in archive.infolist():
        name = entry.filename.removesuffix("/")
        require(
            entry.orig_filename == entry.filename
            and "\\" not in name
            and ":" not in name
            and not {"", ".", ".."}.intersection(name.split("/"))
            and not stat.S_ISLNK(entry.external_attr >> 16),
            "unsafe ZIP entry",
        )
        require(name not in seen, "duplicate ZIP entry")
        require(
            not name.lower().endswith((".jks", ".keystore", ".p8", ".p12", ".pfx")),
            "possible signing key in archive",
        )
        seen.add(name)


def metadata(archive: zipfile.ZipFile, name: str) -> bytes:
    try:
        entry = archive.getinfo(name)
    except KeyError as error:
        raise Invalid(f"missing packaged {Path(name).name}") from error
    require(0 < entry.file_size <= MAX_METADATA, "invalid metadata size")
    return archive.read(name)


def check_legal(archive: zipfile.ZipFile, root: str, *, flat: bool = False) -> None:
    names = set(archive.namelist())
    for source in PACKAGE_FILES:
        paths = {root + source}
        if flat:
            paths.add(root + Path(source).name)
        found = paths & names
        require(len(found) == 1, f"missing or ambiguous packaged {source}")
        require(metadata(archive, found.pop()) == (ROOT / source).read_bytes(), f"stale {source}")


def check_site(archive: zipfile.ZipFile, root: str) -> None:
    require(
        metadata(archive, root + PUBLISHER_CONFIG.name) == PUBLISHER_CONFIG.read_bytes(),
        "packaged publisher site differs from the release checkout",
    )


def check_ipa(archive: zipfile.ZipFile, expected_build: str = DEFAULT_BUILD) -> bool:
    roots = [
        name.removesuffix("Info.plist")
        for name in archive.namelist()
        if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)
    ]
    require(len(roots) == 1, "expected one top-level iOS application")
    root = roots[0]
    info = plistlib.loads(metadata(archive, root + "Info.plist"))
    require(isinstance(info, dict), "invalid iOS Info.plist")
    for key, expected in {
        "CFBundleIdentifier": IOS_APP_ID,
        "CFBundleShortVersionString": VERSION,
        "CFBundleVersion": expected_build,
        "CFBundlePackageType": "APPL",
    }.items():
        require(info.get(key) == expected, f"unexpected iOS {key}")
    # Native sign-in passes its app-ID callback scheme to ASWebAuthenticationSession.
    url_types = info.get("CFBundleURLTypes")
    require(
        isinstance(url_types, list)
        and len(url_types) == 1
        and isinstance(url_types[0], dict)
        and url_types[0].get("CFBundleURLName") == IOS_APP_ID + ".deeplink"
        and url_types[0].get("CFBundleURLSchemes") == ["triune"],
        "unexpected iOS deep link registration",
    )
    privacy = plistlib.loads(metadata(archive, root + IOS_PRIVACY.name))
    expected_privacy = plistlib.loads(IOS_PRIVACY.read_bytes())
    require(
        isinstance(privacy, dict) and plistlib.dumps(privacy) == plistlib.dumps(expected_privacy),
        "unexpected iOS PrivacyInfo.xcprivacy contents",
    )
    executable = info.get("CFBundleExecutable")
    require(isinstance(executable, str) and executable and "/" not in executable, "bad executable")
    with archive.open(root + executable) as binary:
        require(binary.read(4) in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"), "expected Mach-O")
    for key, value in info.items():
        require(isinstance(key, str), "invalid iOS metadata key")
        if key.startswith("NSAppTransportSecurity"):
            require(
                isinstance(value, dict)
                and all(
                    (isinstance(name, str) and name.startswith("NSAllows") and flag is False)
                    or (name == "NSExceptionDomains" and flag == {})
                    for name, flag in value.items()
                ),
                "unexpected iOS transport exception",
            )
        require(not FIXED_OAUTH.search(key), "unexpected fixed iOS sign-in configuration")
    check_legal(archive, root, flat=True)
    check_site(archive, root)
    return any(
        item.filename == root + "_CodeSignature/CodeResources" and item.file_size
        for item in archive.infolist()
    )


def dump(jar: Path, bundle: Path, target: str, *options: str) -> bytes:
    require(jar.is_file() and jar.stat().st_size, "supply a trusted bundletool JAR")
    result = subprocess.run(
        [
            "java",
            "-jar",
            str(jar.resolve()),
            "dump",
            target,
            f"--bundle={bundle.resolve()}",
            *options,
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=60,
        check=True,
    )
    require(0 < len(result.stdout) <= MAX_METADATA, "invalid bundletool dump size")
    return result.stdout


def xml_fields(data: bytes, *, element: bool = False) -> dict[int, bytes]:
    """Accept only the unique length-delimited fields of Triune's two-element AAPT2 XML.

    See tools/aapt2/Resources.proto in AOSP (XmlNode, XmlElement and XmlAttribute).
    Reject additional children or attributes rather than ignoring alternate policies.
    """
    fields = {}
    offset = 0
    while offset < len(data):
        field, wire = divmod(data[offset], 8)
        offset += 1
        require(wire == 2 and 0 < field < 16, "unexpected XML field")
        length = 0
        for shift in range(0, 21, 7):
            byte = data[offset]
            offset += 1
            length |= (byte & 127) << shift
            if byte < 128:
                break
        require(byte < 128 and offset + length <= len(data), "invalid XML field size")
        value = data[offset : offset + length]
        offset += length
        if element and field == 5:
            # AAPT2 can preserve whitespace text nodes between XML elements.
            child = xml_fields(value)
            if 2 in child and child.keys() <= {2, 3} and not child[2].strip():
                continue
        require(field not in fields, "unexpected repeated XML field")
        fields[field] = value
    return fields


def check_policy(data: bytes) -> None:
    """Check the packaged network policy itself, including compiled boolean overrides."""
    message = "expected only a cleartext-disabled Android base-config"

    def element(node: bytes) -> dict[int, bytes]:
        fields = xml_fields(node)
        fields.pop(3, None)  # SourcePosition
        require(fields.keys() == {1}, message)
        return xml_fields(fields[1], element=True)

    root = element(data)
    require(root.keys() == {3, 5} and root[3] == b"network-security-config", message)
    base = element(root[5])
    require(base.keys() == {3, 4} and base[3] == b"base-config", message)
    attr = xml_fields(base[4])
    attr.pop(4, None)  # SourcePosition
    compiled = attr.pop(6, None)
    # Item.prim.boolean_value = false, or a compiled string literal.
    require(
        compiled in (None, b":\x02@\x00", b"\x12\x07\n\x05false", b"\x1a\x07\n\x05false"), message
    )
    require(attr == {2: b"cleartextTrafficPermitted", 3: b"false"}, message)


def check_android_callback(app: ElementTree.Element, scheme: str = ANDROID_APP_ID) -> None:
    activity_name = ".OAuthCallbackActivity"
    callbacks = [
        activity
        for activity in app.findall("activity")
        if activity.get(ANDROID + "name") in {activity_name, ANDROID_APP_ID + activity_name}
    ]
    require(len(callbacks) == 1, "expected one Android sign-in callback activity")
    callback = callbacks[0]
    for component in app:
        if component is callback or component.tag not in ("activity", "activity-alias"):
            continue
        require(
            not component.get(ANDROID + "name", "").endswith("CallbackActivity")
            and not component.findall(
                f"intent-filter/category[@{ANDROID}name='android.intent.category.BROWSABLE']"
            )
            and not component.findall(f"intent-filter/data[@{ANDROID}scheme]"),
            "unexpected secondary Android callback",
        )
    filters = callback.findall("intent-filter")
    message = "unexpected Android sign-in callback registration (VIEW, DEFAULT, BROWSABLE)"
    require(
        callback.get(ANDROID + "exported") == "true"
        and callback.get(ANDROID + "enabled", "true") == "true"
        and len(filters) == 1,
        message,
    )
    intent = filters[0]
    require(
        [action.get(ANDROID + "name") for action in intent.findall("action")]
        == ["android.intent.action.VIEW"]
        and {category.get(ANDROID + "name") for category in intent.findall("category")}
        == {"android.intent.category.DEFAULT", "android.intent.category.BROWSABLE"}
        and [entry.attrib for entry in intent.findall("data")]
        == [{ANDROID + "scheme": scheme, ANDROID + "sspPrefix": "/oauth/callback"}],
        message,
    )


def check_manifest(data: bytes, expected_build: str = DEFAULT_BUILD) -> str:
    manifest = ElementTree.fromstring(data)
    require(manifest.tag == "manifest", "invalid Android manifest")
    require(manifest.get("package") == ANDROID_APP_ID, "unexpected Android package")
    require(manifest.get(ANDROID + "versionName") == VERSION, "unexpected Android version")
    require(manifest.get(ANDROID + "versionCode") == expected_build, "unexpected Android build")
    apps = manifest.findall("application")
    require(len(apps) == 1, "expected one Android application")
    app = apps[0]
    for key in ("debuggable", "testOnly", "usesCleartextTraffic"):
        require(app.get(ANDROID + key, "false") == "false", f"unexpected Android {key}")
    check_android_callback(app)
    reference = app.get(ANDROID + "networkSecurityConfig", "")
    require(
        reference == "@" + POLICY or re.fullmatch(r"@?0x[0-9a-fA-F]{8}", reference),
        "unexpected Android networkSecurityConfig",
    )
    return reference


def check_aab(archive: zipfile.ZipFile, args: argparse.Namespace) -> bool:
    for name in ("BundleConfig.pb", "base/manifest/AndroidManifest.xml"):
        metadata(archive, name)
    require(archive.getinfo("base/resources.pb").file_size > 0, "missing Android resource table")
    with archive.open("base/dex/classes.dex") as dex:
        require(dex.read(4) == b"dex\n", "missing Android DEX header")
    check_legal(archive, "base/assets/legal/")
    check_site(archive, "base/assets/")
    expected_build = args.android_build or DEFAULT_BUILD
    if args.bundletool:
        manifest = dump(args.bundletool, args.aab, "manifest", "--module=base")
        reference = check_manifest(manifest, expected_build)
        resources = dump(
            args.bundletool, args.aab, "resources", f"--resource={POLICY}", "--values"
        )
        links = re.findall(rb"(?m)^(0x[0-9a-f]{8}) - xml/network_security_config\r?$", resources)
        require(
            len(links) == 1
            and (reference == "@" + POLICY or reference.lstrip("@").lower().encode() == links[0])
            and [line.strip() for line in resources.splitlines() if line.startswith(b"\t")]
            == [b"(default) - [FILE] res/xml/network_security_config.xml"],
            "cannot link Android network policy to the manifest",
        )
        print("AAB manifest and resource reference decoded by bundletool")
    else:
        require(
            args.android_manifest,
            "AAB identity unchecked: pass --bundletool or --android-manifest",
        )
        require(
            args.android_manifest.is_file()
            and 0 < args.android_manifest.stat().st_size <= MAX_METADATA,
            "empty, missing or oversized manifest",
        )
        check_manifest(args.android_manifest.read_bytes(), expected_build)
        print("Android identity from supplied XML only. AAB manifest and linkage unverified.")
    check_policy(metadata(archive, "base/res/xml/network_security_config.xml"))
    members = {item.filename for item in archive.infolist() if item.file_size}
    return "META-INF/MANIFEST.MF" in members and any(
        re.fullmatch(r"META-INF/[^/]+\.SF", name)
        and any(name[:-3] + suffix in members for suffix in (".RSA", ".DSA", ".EC"))
        for name in members
    )


# https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/
IPHONE = {(1179, 2556), (1206, 2622)}
LARGE = {(1260, 2736), (1290, 2796), (1320, 2868)}
FACE_ID = {(1284, 2778), (1242, 2688)}
IPAD = {(2064, 2752), (2048, 2732)}


def png_size(data: bytes, *, play: bool) -> tuple[int, int]:
    message = "invalid or truncated PNG"
    require(data.startswith(b"\x89PNG\r\n\x1a\n"), message)
    offset = 8
    has_pixels = False
    while offset < len(data):
        size, kind = struct.unpack_from(">I4s", data, offset)
        end = offset + 8 + size
        crc = struct.unpack_from(">I", data, end)[0]
        require(crc == zlib.crc32(data[offset + 4 : end]), message)
        if offset == 8:
            require(kind == b"IHDR" and size == 13, message)
            width, height, depth, color, compression, filtering, interlace = struct.unpack_from(
                ">IIBBBBB", data, offset + 8
            )
            require(not compression and not filtering and interlace <= 1, message)
            depths = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8)}
            require(depth in depths.get(color, ()), "expected opaque PNG without alpha")
            require(not play or (depth, color) == (8, 2), "Play requires 24-bit RGB PNG")
        elif kind == b"IDAT" and size:
            has_pixels = True
        elif kind == b"IEND":
            require(has_pixels and not size and end + 4 == len(data), message)
            return width, height
        elif kind in (b"tRNS", b"acTL", b"IHDR"):
            raise Invalid("transparent, animated or malformed PNG")
        offset = end + 4
    raise Invalid(message)


def jpeg_size(data: bytes) -> tuple[int, int]:
    """Read the actual frame header, skipping variable-length EXIF and other segments."""
    message = "invalid or truncated JPEG"
    require(data.startswith(b"\xff\xd8") and data.endswith(b"\xff\xd9"), message)
    offset = 2
    frame = None
    while offset < len(data) - 2:
        marker, size = struct.unpack_from(">HH", data, offset)
        offset += 2
        require(marker >= 0xFF00 and size >= 2 and offset + size < len(data), message)
        if marker in (0xFFC0, 0xFFC1, 0xFFC2):
            depth, height, width, channels = struct.unpack_from(">BHHB", data, offset + 2)
            require(depth == 8 and channels in (1, 3) and size == 8 + 3 * channels, message)
            frame = width, height
        if marker == 0xFFDA and frame:
            require(size >= 8 and offset + size < len(data) - 2, message)
            return frame
        offset += size
    raise Invalid(message)


def screenshots(platform: str, paths: list[Path]) -> None:
    """Check a single locale using dedicated directories or explicit files from a shared folder."""
    files = []
    for path in paths:
        entries = list(path.iterdir()) if path.is_dir() else [path]
        require(entries, f"{platform} screenshot directory is empty")
        files.extend(entries)
    play = platform == "phone"
    require(len(set(files)) == len(files), "duplicate screenshot path")
    if play:
        require(2 <= len(files) <= 8, "expected 2–8 Play phone screenshots")
    sizes = []
    for path in files:
        require(path.is_file() and not path.is_symlink(), "expected regular screenshot files")
        suffix = path.suffix.lower()
        require(suffix in {".png", ".jpg", ".jpeg"}, "expected PNG or JPEG")
        if play:
            require(path.stat().st_size <= 8 * 1024 * 1024, "Play screenshot exceeds 8 MB")
        require(path.stat().st_size <= 64 * 1024 * 1024, "local 64 MiB image limit exceeded")
        data = path.read_bytes()
        dimensions = png_size(data, play=play) if suffix == ".png" else jpeg_size(data)
        short, long = sorted(dimensions)
        sizes.append((short, long))
        if play:
            # https://support.google.com/googleplay/android-developer/answer/9866151
            require(
                320 <= short <= long <= 3840 and 10 * long <= 23 * short, "bad Play dimensions"
            )
    if play:
        print("For Play recommendations aim for four 1080x1920 or 1920x1080 captures.")
    else:
        for group in (IPHONE, LARGE, FACE_ID, IPAD):
            require(sum(size in group for size in sizes) <= 10, "Apple limit is 10 per display")
    unique = set(sizes)
    if platform == "iphone":
        require(unique <= IPHONE | LARGE | FACE_ID, "unexpected iPhone size")
        require(unique & IPHONE, "include a medium Dynamic Island iPhone (1179x2556 or 1206x2622)")
        if not unique & (LARGE | FACE_ID):
            print("Check the large iPhone slot in App Store Connect as well.")
    if platform == "ipad":
        require(unique <= IPAD, "expected 13-inch iPad (2064x2752 or 2048x2732)")
    print(f"{platform}: {len(files)} screenshot headers and dimensions checked")


def existing_path(value: str) -> Path:
    if not value.strip() or not Path(value).exists():
        raise argparse.ArgumentTypeError("supply a nonempty existing path")
    return Path(value)


def build_number(value: str, *, maximum: int) -> str:
    if (
        len(value) > len(str(maximum))
        or not re.fullmatch(r"[1-9][0-9]*", value)
        or int(value) > maximum
    ):
        raise argparse.ArgumentTypeError(
            f"expected a whole decimal build number from 1 to {maximum}"
        )
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--ipa", type=existing_path, help="exported iOS archive")
    parser.add_argument(
        "--aab",
        type=existing_path,
        help="Android App Bundle with --bundletool or --android-manifest",
    )
    parser.add_argument(
        "--ios-build",
        type=partial(build_number, maximum=IOS_BUILD_MAX),
        metavar="NUMBER",
        help=f"expected CFBundleVersion for --ipa (1–{IOS_BUILD_MAX}, default {DEFAULT_BUILD})",
    )
    parser.add_argument(
        "--android-build",
        type=partial(build_number, maximum=ANDROID_BUILD_MAX),
        metavar="NUMBER",
        help=f"expected versionCode for --aab (1–{ANDROID_BUILD_MAX}, default {DEFAULT_BUILD})",
    )
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--bundletool", type=existing_path, help="trusted local bundletool JAR")
    source.add_argument(
        "--android-manifest", type=existing_path, help="decoded base manifest XML (unlinked)"
    )
    parser.add_argument(
        "--require-signature-markers", action="store_true", help="reject missing signing metadata"
    )
    platforms = ("iphone", "ipad", "phone")
    for platform, label in zip(platforms, ("iPhone", "iPad", "Play phone"), strict=True):
        parser.add_argument(
            f"--{platform}-screenshots",
            type=existing_path,
            nargs="+",
            metavar="PATH",
            help=f"{label} files or dedicated folder for one locale",
        )
    args = parser.parse_args(argv)
    if args.ios_build is not None and not args.ipa:
        parser.error("--ios-build requires --ipa")
    if args.android_build is not None and not args.aab:
        parser.error("--android-build requires --aab")
    if not args.aab and (args.bundletool or args.android_manifest):
        parser.error("Android manifest inputs require --aab")
    if not args.ipa and not args.aab and args.require_signature_markers:
        parser.error("signature markers require an archive")
    if not any(vars(args).values()):
        parser.error("specify an archive or screenshot set")
    try:
        for label, path in (("IPA", args.ipa), ("AAB", args.aab)):
            if not path:
                continue
            require(path.is_file(), f"expected a regular {label} file")
            with zipfile.ZipFile(path) as archive:
                check_entries(archive)
                markers = (
                    check_ipa(archive, args.ios_build or DEFAULT_BUILD)
                    if label == "IPA"
                    else check_aab(archive, args)
                )
            status = "signature markers present" if markers else "unsigned or incomplete metadata"
            print(f"{label}: legal files and policy checked. {status}. Signing unverified.")
            require(markers or not args.require_signature_markers, "signature markers required")
        for platform in platforms:
            if paths := getattr(args, platform + "_screenshots"):
                screenshots(platform, paths)
    except Invalid as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1
    except (
        OSError,
        ValueError,
        RuntimeError,
        ExpatError,
        ElementTree.ParseError,
        zipfile.BadZipFile,
        struct.error,
        zlib.error,
        LookupError,
        EOFError,
        TypeError,
        OverflowError,
        subprocess.SubprocessError,
    ) as error:
        print(
            f"FAIL: unreadable input or bundletool failure ({type(error).__name__})",
            file=sys.stderr,
        )
        return 1
    print("Requested local checks only. No signing verification, store check or upload.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
