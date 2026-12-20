"""Install reviewed CLI releases privately and publish only their named launchers."""

from __future__ import annotations

import hashlib
import io
import json
import os
import platform
import re
import secrets
import stat
import subprocess
import tarfile
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

import httpx
from packaging.version import Version

from omnigent._platform import resolve_cli_binary

_KEYS = {
    "cursor-agent": "cursor",
    "kiro-cli": "kiro",
    "agy": "gemini",
    "grok": "grok",
    "jcode": "jcode",
    "goose": "goose",
}
_ARCHES = {"amd64": "x86_64", "x86_64": "x86_64", "arm64": "aarch64", "aarch64": "aarch64"}
_MAX_DOWNLOAD = 512 * 1024 * 1024
_MAX_UNPACKED = 1536 * 1024 * 1024
_KIRO = "https://prod.download.cli.kiro.dev/stable"
_AGY = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
_GROK = "https://x.ai/cli/unified"


class ManagedCliError(RuntimeError):
    """The host cannot safely finish this installation."""


def supports_managed_cli(binary: str) -> bool:
    """Whether a reviewed distribution exists for this host and binary."""
    return (
        binary in _KEYS
        and platform.system() in {"Linux", "Darwin"}
        and platform.machine().lower() in _ARCHES
        and os.geteuid() != 0
    )


@dataclass(frozen=True)
class _Release:
    url: str
    digest: str
    member: str | None  # None for a standalone executable.
    version: str

    def checksum(self, binary: str) -> str:
        expected = 128 if binary == "agy" else 64
        if len(self.digest) != expected or not re.fullmatch(r"[a-fA-F0-9]+", self.digest):
            raise ManagedCliError("Invalid release checksum.")
        return self.digest.lower()


def _check_time(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise ManagedCliError("The release download or extraction timed out.")


class _Registry:
    def __init__(self, client: httpx.Client, deadline: float) -> None:
        self.client = client
        self.deadline = deadline

    def fetch(self, url: str, dest: BinaryIO, limit: int) -> None:
        """Only GitHub assets may redirect, once, to GitHub's release CDN."""
        for attempt in range(2):
            _check_time(self.deadline)
            with self.client.stream("GET", url) as response:
                if (
                    attempt == 0
                    and url.startswith("https://github.com/")
                    and response.is_redirect
                    and response.headers.get("location", "").startswith(
                        "https://release-assets.githubusercontent.com/"
                    )
                ):
                    url = response.headers["location"]
                    continue
                if response.status_code != 200:
                    raise ManagedCliError(f"Release server returned HTTP {response.status_code}.")
                if response.headers.get("content-encoding", "identity") != "identity":
                    raise ManagedCliError("Unexpected release transfer encoding.")
                for chunk in response.iter_bytes():
                    _check_time(self.deadline)
                    limit -= len(chunk)
                    if limit < 0:
                        raise ManagedCliError("Release exceeds the download size limit.")
                    dest.write(chunk)
                return

    def text(self, url: str) -> str:
        buf = io.BytesIO()
        self.fetch(url, buf, 1024 * 1024)
        return buf.getvalue().decode().strip()

    def sidecar(self, url: str) -> str:
        fields = self.text(url + ".sha256").split()
        if len(fields) == 1 or (
            len(fields) == 2 and fields[1].removeprefix("*") == url.rsplit("/", 1)[1]
        ):
            return fields[0]
        raise ManagedCliError("Invalid checksum sidecar.")

    def release(self, binary: str) -> _Release:
        system = platform.system().lower()
        arch = _ARCHES[platform.machine().lower()]
        mac = system == "darwin"
        arm = arch == "aarch64"
        os_name = "macos" if mac else "linux"
        libc, libc_version = platform.libc_ver()
        musl = not mac and libc != "glibc"

        if binary == "cursor-agent":
            # Read the version from the vendor's installer as data. Never run the script.
            match = re.search(
                r"https://downloads\.cursor\.com/lab/([0-9]{4}\.\d\d\.\d\d-[a-zA-Z0-9-]+)/",
                self.text("https://cursor.com/install"),
            )
            if not match:
                raise ManagedCliError("Cursor did not publish a recognized release URL.")
            version = match[1]
            cpu = "arm64" if arm else "x64"
            url = f"https://downloads.cursor.com/lab/{version}/{system}/{cpu}/agent-cli-package.tar.gz"
            return _Release(url, self.sidecar(url), "dist-package/cursor-agent", version)

        if binary == "kiro-cli":
            manifest = json.loads(self.text(f"{_KIRO}/latest/manifest.json"))
            version = _version(manifest["version"])
            if mac:
                target = "universal-darwin"
            else:
                minimum = "2.39" if arm else "2.34"
                portable = musl or Version(libc_version) < Version(minimum)
                target = f"{arch}-linux" + ("-musl" if portable else "")
            path = f"{version}/kirocli-{target}.tar.gz"
            for package in manifest["packages"]:
                if package["download"] == path:
                    return _Release(
                        f"{_KIRO}/{path}", package["sha256"], "kirocli/bin/kiro-cli", version
                    )
            raise ManagedCliError("Kiro did not publish a package for this platform.")

        if binary == "agy":
            cpu = "arm64" if arm else "amd64"
            target = f"{system}_{cpu}" + ("_musl" if musl else "")
            manifest = json.loads(self.text(f"{_AGY}/{target}.json"))
            url = manifest["url"]
            if (
                not re.fullmatch(
                    r"https://storage\.googleapis\.com/antigravity-public/antigravity-cli/[\w./-]+",
                    url,
                )
                or ".." in url
            ):
                raise ManagedCliError("Unexpected Antigravity download URL.")
            member = "antigravity" if url.endswith(".tar.gz") else None
            return _Release(url, manifest["sha512"], member, _version(manifest["version"]))

        if binary == "grok":
            version = _version(self.text(f"{_GROK}/latest"))
            url = f"{_GROK}/agent-host-{version}-{os_name}-{arch}"
            return _Release(url, self.sidecar(url), None, version)

        if binary == "jcode":
            repo = "1jehuang/jcode"
            member = f"jcode-{os_name}-{arch}"
            filename = f"{member}.tar.gz"
        elif binary == "goose":
            repo = "aaif-goose/goose"
            member = "goose"
            target = "apple-darwin" if mac else "unknown-linux-" + ("musl" if musl else "gnu")
            filename = f"goose-{arch}-{target}.tar.bz2"
        else:
            raise ManagedCliError("Unsupported CLI.")
        release = json.loads(self.text(f"https://api.github.com/repos/{repo}/releases/latest"))
        tag = release["tag_name"]
        version = _version(tag.removeprefix("v"))
        url = f"https://github.com/{repo}/releases/download/{tag}/{filename}"
        for asset in release["assets"]:
            if asset["name"] == filename and asset["browser_download_url"] == url:
                digest = asset["digest"]
                if isinstance(digest, str) and digest.startswith("sha256:"):
                    return _Release(url, digest[7:], member, version)
        raise ManagedCliError(f"No verified release found for {filename}.")


def _version(value: str) -> str:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value):
        raise ManagedCliError("Invalid release version.")
    return value


def _unpack(archive: Path, dest: Path, deadline: float) -> None:
    """Keep bundled runtimes and executable bits, but never links or special files."""
    remaining = _MAX_UNPACKED
    with tarfile.open(archive, "r|*") as bundle:
        for index, member in enumerate(bundle):
            _check_time(deadline)
            remaining -= member.size
            if remaining < 0 or member.size < 0 or index >= 10000:
                raise ManagedCliError("Release exceeds the extraction limit.")
            path = Path(member.name)
            if path.is_absolute() or ".." in path.parts or not (member.isdir() or member.isfile()):
                raise ManagedCliError("Unsafe release archive entry.")
            member.mode = 0o700 if member.isdir() or member.mode & 0o111 else 0o600
            bundle.extract(member, dest, filter="data")


def _probe(binary: str, candidate: Path, home: Path, expected: str) -> None:
    from omnigent.onboarding.harness_install import (
        _builtin_spec,
        _parse_harness_cli_version,
    )

    # Exercise the final symlink layout before publishing. Some launchers
    # resolve bundled helpers relative to their own executable.
    launcher = home / ".local/bin" / binary
    launcher.parent.mkdir(parents=True, mode=0o700)
    launcher.symlink_to(candidate)
    with tempfile.TemporaryFile(dir=home) as output:
        subprocess.run(
            [str(launcher), "--version"],
            env={"HOME": str(home), "PATH": os.defpath, "TMPDIR": str(home)},
            cwd=home,
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=subprocess.STDOUT,
            timeout=15,
            check=True,
        )
        output.seek(0)
        version = _parse_harness_cli_version(output.read(4096).decode(errors="replace"))
    spec = _builtin_spec(_KEYS[binary])
    if not version or version != _parse_harness_cli_version(expected):
        raise ManagedCliError(f"{binary} did not report the expected release version.")
    if spec.min_version and Version(version) < Version(spec.min_version):
        raise ManagedCliError(f"{binary} requires version {spec.min_version} or newer.")
    if spec.max_version_exclusive and Version(version) >= Version(spec.max_version_exclusive):
        raise ManagedCliError(f"{binary} {version} is too new for this host.")


def _owned_directory(path: Path) -> bool:
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o002:
        return False
    if not info.st_mode & 0o020:
        return True
    # Distros with user-private primary groups commonly create ~/.local/bin as 0775.
    import grp
    import pwd

    user = pwd.getpwuid(info.st_uid)
    group = grp.getgrgid(info.st_gid)
    return (
        user.pw_gid == info.st_gid
        and user.pw_name == group.gr_name
        and not set(group.gr_mem) - {user.pw_name}
    )


def _directory(home: Path, relative: str) -> Path:
    path = home
    for part in Path(relative).parts:
        path /= part
        path.mkdir(mode=0o700, exist_ok=True)
        if not _owned_directory(path):
            raise ManagedCliError(f"Unsafe installation directory: {path}.")
    return path


def _current(launcher: Path, root: Path) -> Path | None:
    """Recognize only this user's launcher and private Triune release record."""
    if not launcher.is_symlink() and not launcher.exists():
        return None
    if launcher.is_symlink() and launcher.lstat().st_uid == os.geteuid():
        target = launcher.readlink()
        record = target.parent / ".triune-release"
        if (
            target.parent.parent == root
            and target.name == launcher.name
            and re.fullmatch(r"release-[0-9a-f]{24}", target.parent.name)
            and target.resolve() == target
            and target.is_file()
            and os.access(target, os.X_OK)
            and record.is_file()
            and not record.is_symlink()
            and record.stat().st_size <= 512
            and all(
                item.st_uid == os.geteuid() and not item.st_mode & 0o022
                for item in (target.parent.stat(), target.stat(), record.stat())
            )
        ):
            return target
    raise ManagedCliError(f"Use the original installer for {launcher}.")


def _prepare(binary: str, stage: Path, current: Path | None, update: bool) -> Path | None:
    """Verify in isolation. Keep the exact release tag, including Cursor's build suffix."""
    previous = checksum = ""
    if current:
        owner, previous, checksum = (current.parent / ".triune-release").read_text().split()
        if owner != binary or not re.fullmatch(r"[0-9a-f]{64}|[0-9a-f]{128}", checksum):
            raise ManagedCliError(f"Invalid managed release record for {binary}.")
        if not update:
            _probe(binary, current, stage / "home", previous)
            return None

    deadline = time.monotonic() + 300
    archive = stage / "download"
    with httpx.Client(
        timeout=20, trust_env=False, headers={"Accept-Encoding": "identity"}
    ) as client:
        registry = _Registry(client, deadline)
        release = registry.release(binary)
        digest = release.checksum(binary)
        if current:
            if previous == release.version and checksum == digest:
                _probe(binary, current, stage / "home", previous)
                return None
            if Version(release.version.split("-")[0]) < Version(previous.split("-")[0]):
                raise ManagedCliError(f"Refusing to downgrade {binary} from {previous}.")
        with archive.open("xb") as dest:
            registry.fetch(release.url, dest, _MAX_DOWNLOAD)
    with archive.open("rb") as source:
        algorithm = "sha512" if binary == "agy" else "sha256"
        if hashlib.file_digest(source, algorithm).hexdigest() != digest:
            raise ManagedCliError("Release checksum mismatch.")
    package = stage / "package"
    package.mkdir()
    if release.member:
        _unpack(archive, package, deadline)
        source_path = package / release.member
        package = source_path.parent
    else:
        source_path = archive
    if not source_path.is_file():
        raise ManagedCliError(f"The release did not contain the expected {binary} launcher.")
    package.chmod(0o700)
    candidate = source_path.rename(package / binary)
    candidate.chmod(0o700)
    _probe(binary, candidate, stage / "home", release.version)
    with (package / ".triune-release").open("x") as record:
        os.fchmod(record.fileno(), 0o600)
        record.write(f"{binary} {release.version} {digest}\n")
    return package


def install_managed_cli(binary: str, *, update: bool) -> Path:
    """Publish a verified user-local CLI or leave the active launcher untouched."""
    if not supports_managed_cli(binary):
        raise ManagedCliError("Managed installation requires a supported non-root user host.")
    try:
        home = Path.home()
        if home.resolve(strict=True) != home or not _owned_directory(home):
            raise ManagedCliError("Use a private, user-owned home directory.")
        launcher = _directory(home, ".local/bin") / binary
        root = _directory(home, f".local/share/triune/managed-cli/{binary}")
        current = _current(launcher, root)
        resolved = resolve_cli_binary(binary)
        if resolved and Path(resolved) != launcher:
            raise ManagedCliError(f"Use the original installer for {resolved}.")
        if update and not current:
            raise ManagedCliError(f"No Triune-managed {binary} installation to update.")
        with tempfile.TemporaryDirectory(dir=root) as work:
            stage = Path(work)
            package = _prepare(binary, stage, current, update)
            if _current(launcher, root) != current:
                raise ManagedCliError(f"{launcher} changed during installation.")
            if package:
                # Active sessions may still load companions from the previous release.
                release_dir = package.rename(root / f"release-{secrets.token_hex(12)}")
                if current:
                    link = stage / "launcher"
                    link.symlink_to(release_dir / binary)
                    link.replace(launcher)
                else:
                    launcher.symlink_to(release_dir / binary)
        return launcher
    except subprocess.SubprocessError as exc:
        raise ManagedCliError(
            f"{binary} --version failed ({type(exc).__name__}). Use manual setup."
        ) from exc
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        EOFError,
        tarfile.TarError,
        httpx.HTTPError,
    ) as exc:
        raise ManagedCliError(
            f"Could not install {binary} ({type(exc).__name__}). Use manual setup."
        ) from exc
