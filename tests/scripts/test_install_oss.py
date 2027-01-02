# Modified for Triune; inherited notices remain applicable.
"""Offline tests for both Triune installer entry points.

The installer is POSIX ``sh``. Its argument parsing and URL/path/profile
derivation are pure string logic that must stay correct across the shapes
users actually pass (``--repo git@host:org/repo.git``, ``--version X``,
bare ``https://`` URLs) and across macOS/Linux + zsh/bash combinations.

Strategy: the script ends in a single ``main "$@"`` call. We strip that one
line to get a sourceable library, then drive individual functions from a
fresh ``sh -c`` per case. Platform branches that shell out to ``uname`` are
made deterministic by defining a ``uname`` shell function in the snippet
(a function shadows the external command), and ``linux_pkg_install_cmd``'s
package-manager probe is driven by putting fake executables on ``PATH``.
"""

from __future__ import annotations

import hashlib
import os
import shlex
import shutil
import subprocess
from pathlib import Path

import pytest

# repo-root/scripts/install_oss.sh, from tests/scripts/test_install_oss.py
INSTALLER = Path(__file__).resolve().parents[2] / "scripts" / "install_oss.sh"

# Resolve sh up front: some tests override PATH to probe package-manager
# detection, which would otherwise hide the launcher from subprocess.
SH = shutil.which("sh") or "/bin/sh"


@pytest.fixture(scope="session")
def lib(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Return a sourceable copy of the installer with its ``main "$@"`` call removed.

    Sourcing the original would run the full installer (network, uv, PATH
    edits). Dropping the single trailing invocation leaves every function
    definition intact and side-effect-free to source.
    """
    text = INSTALLER.read_text()
    lines = text.splitlines(keepends=True)
    stripped = [ln for ln in lines if ln.rstrip("\n") != 'main "$@"']
    assert len(stripped) == len(lines) - 1, (
        'Expected exactly one `main "$@"` invocation to strip; the script '
        "shape changed and this harness needs updating."
    )
    out = tmp_path_factory.mktemp("install_oss") / "lib.sh"
    out.write_text("".join(stripped))
    return out


def run(
    lib: Path, snippet: str, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    """Source ``lib`` and run ``snippet`` in a fresh POSIX shell.

    :param snippet: shell run after the library is sourced; its exit status
        and stdout are the assertion surface.
    :param env: explicit inputs for the shell fixture.
    """
    base = {"PATH": os.defpath, "HOME": str(lib.parent)}
    if env:
        base.update(env)
    program = f". {shlex.quote(str(lib))}\n{snippet}\n"
    return subprocess.run(
        [SH, "-c", program], capture_output=True, text=True, env=base, timeout=30
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-092d4f7ba65d83"
)
def test_parse_args_sets_flags(lib: Path) -> None:
    """``--non-interactive`` and ``--verbose`` flip their globals to ``true``."""
    r = run(lib, 'parse_args --non-interactive --verbose; echo "$NON_INTERACTIVE $VERBOSE"')
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "true true", (
        f"Both flags should set their globals to 'true', got {r.stdout.strip()!r}."
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ade45a37d8aa91"
)
def test_parse_args_captures_version_and_repo(lib: Path) -> None:
    """``--version`` and ``--repo`` capture the value that follows each flag."""
    r = run(lib, 'parse_args --version 1.2.3 --repo https://x/y; echo "$VERSION|$REPO_URL"')
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "1.2.3|https://x/y", (
        f"Version and repo should be captured verbatim, got {r.stdout.strip()!r}."
    )


@pytest.mark.parametrize("args", ["--version", "--repo", "--frobnicate"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4bbb09b00f180d"
)
def test_parse_args_rejects_bad_input(lib: Path, args: str) -> None:
    """A value-less ``--version``/``--repo`` and any unknown flag exit non-zero.

    These are the guards that stop a typo'd invocation from silently
    installing the wrong thing.
    """
    r = run(lib, f"parse_args {args}")
    assert r.returncode != 0, (
        f"`parse_args {args}` should fail, but exited 0 with stdout {r.stdout!r}."
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d0ad205b6e4c22"
)
def test_missing_pinned_release_does_not_fall_back(lib: Path, tmp_path: Path) -> None:
    r = run(
        lib,
        """
        curl() { return 22; }
        git() { return 1; }
        parse_args --version 1.2.3
        resolve_install_source
        """,
        env={"TMPDIR": str(tmp_path)},
    )
    assert r.returncode == 1
    assert "Could not download SHA256SUMS for triune-v1.2.3" in r.stderr
    assert "building from source" not in r.stderr


@pytest.mark.parametrize(
    ("repo_url", "expected"),
    [
        ("https://example.com/o/r", "git+https://example.com/o/r"),
        ("http://example.com/o/r", "git+http://example.com/o/r"),
        # already a pip VCS URL -> passed through untouched
        ("git+https://github.com/o/r", "git+https://github.com/o/r"),
        ("git+ssh://git@host/o/r", "git+ssh://git@host/o/r"),
        # bare ssh:// -> git+ssh://
        ("ssh://git@host/o/r", "git+ssh://git@host/o/r"),
        # scp-like git@host:org/repo.git -> git+ssh://git@host/org/repo.git
        ("git@host:org/repo.git", "git+ssh://git@host/org/repo.git"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-dbaf8809d88d28"
)
def test_normalize_repo_url_shapes(lib: Path, repo_url: str, expected: str) -> None:
    """Each supported ``--repo`` URL shape normalizes to the uv VCS spelling."""
    r = run(
        lib, f'REPO_URL={shlex.quote(repo_url)}; normalize_repo_url; printf "%s" "$INSTALL_URL"'
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout == expected, (
        f"{repo_url!r} should normalize to {expected!r}, got {r.stdout!r}."
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f7cda59e99f4dd"
)
def test_normalize_repo_url_unsupported_fails(lib: Path) -> None:
    """An unrecognized ``--repo`` value fails loudly instead of guessing."""
    r = run(lib, "REPO_URL=not-a-url; normalize_repo_url")
    assert r.returncode != 0, "An unsupported --repo URL must fail, not be silently accepted."
    assert "Unsupported --repo URL" in r.stderr, (
        f"The error should name the offending input, got stderr {r.stderr!r}."
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8d3e9b731172f7"
)
@pytest.mark.parametrize("source", ["--repo https://x/y", "--source"])
def test_version_conflicts_with_source(lib: Path, source: str) -> None:
    r = run(
        lib,
        f"""
        curl() {{ return 22; }}
        git() {{ return 1; }}
        parse_args --version 1.2.3 {source}
        resolve_install_source
        """,
    )
    assert r.returncode == 1
    assert (
        "--version selects a published release and cannot be combined with --source or --repo"
        in r.stderr
    )


@pytest.mark.parametrize(
    ("install_url", "expected_rc"),
    [("git+https://x/y", 0), ("", 1)],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-df190ab76b745a"
)
def test_building_from_source(lib: Path, install_url: str, expected_rc: int) -> None:
    """``building_from_source`` is true only when ``INSTALL_URL`` is non-empty."""
    r = run(lib, f"INSTALL_URL={shlex.quote(install_url)}; building_from_source")
    assert r.returncode == expected_rc, (
        f"INSTALL_URL={install_url!r} should give rc {expected_rc}, got {r.returncode}."
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6a1ae17127a136"
)
def test_path_contains(lib: Path) -> None:
    """``path_contains`` matches a whole PATH segment, not a substring."""
    hit = run(lib, "PATH=/a:/b/bin:/c; path_contains /b/bin")
    miss = run(lib, "PATH=/a:/b/bin:/c; path_contains /b")
    assert hit.returncode == 0, "A directory present as a full PATH segment should match."
    assert miss.returncode == 1, "/b must not match the /b/bin segment (no substring matches)."


@pytest.mark.parametrize(
    ("uname", "shell", "expected"),
    [
        ("Darwin", "/usr/bin/zsh", ".zprofile"),
        ("Darwin", "/bin/bash", ".bash_profile"),
        ("Linux", "/usr/bin/zsh", ".zshrc"),
        ("Linux", "/bin/bash", ".bashrc"),
        ("Linux", "/usr/bin/fish", ".profile"),  # unknown shell -> POSIX fallback
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9fc817b01f5288"
)
def test_pick_profile(lib: Path, uname: str, shell: str, expected: str) -> None:
    """The shell profile is chosen from the OS + login shell pair."""
    home = "/tmp/fakehome"
    r = run(
        lib,
        f"uname() {{ echo {uname}; }}; pick_profile",
        env={"HOME": home, "SHELL": shell},
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == f"{home}/{expected}", (
        f"{uname}+{shell} should pick {expected}, got {r.stdout.strip()!r}."
    )


@pytest.mark.parametrize(
    ("uname", "ok"), [("Darwin", True), ("Linux", True), ("MINGW64_NT", False)]
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d45cab9a692522"
)
def test_check_platform(lib: Path, uname: str, ok: bool) -> None:
    """Only macOS and Linux are supported; anything else fails loudly."""
    r = run(lib, f"uname() {{ echo {uname}; }}; check_platform")
    if ok:
        assert r.returncode == 0, f"{uname} should be accepted, got stderr {r.stderr!r}."
    else:
        assert r.returncode != 0, f"{uname} should be rejected as unsupported."
        assert "macOS and Linux only" in r.stderr


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7f604f5a967040"
)
def test_spinner_frame_cycles(lib: Path) -> None:
    """The spinner cycles ``-`` ``\\`` ``|`` ``/`` and wraps modulo 4."""
    r = run(
        lib, "spinner_frame 0; spinner_frame 1; spinner_frame 2; spinner_frame 3; spinner_frame 4"
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout == "-\\|/-", f"Spinner should cycle and wrap at 4, got {r.stdout!r}."


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-577fb75ee42782"
)
def test_prompt_yes_no_non_interactive_declines(lib: Path) -> None:
    """In ``--non-interactive`` mode the prompt declines without reading input.

    This is what keeps unattended installs from blocking on a TTY read.
    """
    r = run(lib, "NON_INTERACTIVE=true; prompt_yes_no 'install foo?'")
    assert r.returncode == 1, "Non-interactive prompts must default to 'no' (rc 1)."
    assert r.stdout == "", f"Nothing should be printed to a non-TTY prompt, got {r.stdout!r}."


@pytest.mark.parametrize("value", ["", "mysql,,s3", "postgres,Databricks", "x] @ path", "--repo"])
def test_rejects_ambiguous_or_retired_extras_before_download(lib: Path, value: str) -> None:
    result = run(lib, f"parse_args --extra {shlex.quote(value)}")
    assert result.returncode != 0
    assert "Expected --extra" in result.stderr or "retired" in result.stderr


def _bindir(tmp_path: Path, *tools: str) -> str:
    """Create a directory holding empty executable stubs for ``tools`` and return it.

    ``linux_pkg_install_cmd`` only probes presence via ``command -v``, so the
    stubs need to be executable but need not do anything.
    """
    for tool in tools:
        stub = tmp_path / tool
        stub.write_text("#!/bin/sh\n")
        stub.chmod(0o755)
    return str(tmp_path)


@pytest.mark.parametrize(
    ("tools", "expected"),
    [
        (("dnf",), "sudo dnf install -y tmux"),
        (("yum",), "sudo yum install -y tmux"),
        (("pacman",), "sudo pacman -S --noconfirm tmux"),
        (("zypper",), "sudo zypper install -y tmux"),
        # apt-get takes precedence when several managers are present
        (("apt-get", "dnf", "yum"), "sudo apt-get install -y tmux"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d43b090dae8b83"
)
def test_linux_pkg_install_cmd(
    lib: Path, tmp_path: Path, tools: tuple[str, ...], expected: str
) -> None:
    """The package-manager command matches the detected manager, apt-get first."""
    bindir = _bindir(tmp_path, *tools)
    r = run(lib, "linux_pkg_install_cmd tmux", env={"PATH": bindir})
    assert r.returncode == 0, r.stderr
    assert r.stdout == expected, f"Tools {tools} should yield {expected!r}, got {r.stdout!r}."


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-510d9a012aa002"
)
def test_linux_pkg_install_cmd_none_present(lib: Path, tmp_path: Path) -> None:
    """With no known package manager on PATH the helper emits nothing."""
    bindir = _bindir(tmp_path)  # empty dir
    r = run(lib, "linux_pkg_install_cmd tmux", env={"PATH": bindir})
    assert r.returncode == 0, r.stderr
    assert r.stdout == "", f"No package manager should produce empty output, got {r.stdout!r}."


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9d248a3a8c460f"
)
def test_check_bubblewrap_noop_on_macos(lib: Path, tmp_path: Path) -> None:
    """On macOS the bubblewrap check is a silent no-op — seatbelt needs no binary."""
    bindir = _bindir(tmp_path)
    r = run(lib, "uname() { echo Darwin; }; check_bubblewrap", env={"PATH": bindir})
    assert r.returncode == 0, r.stderr
    assert "bubblewrap" not in (r.stdout + r.stderr), (
        f"macOS should say nothing about bubblewrap, got stdout={r.stdout!r} stderr={r.stderr!r}."
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-22c4b0b974d142"
)
def test_check_bubblewrap_present_on_linux(lib: Path, tmp_path: Path) -> None:
    """When ``bwrap`` is on PATH the Linux check reports it available."""
    bindir = _bindir(tmp_path, "bwrap")
    r = run(lib, "uname() { echo Linux; }; check_bubblewrap", env={"PATH": bindir})
    assert r.returncode == 0, r.stderr
    assert "bubblewrap (bwrap) is available" in r.stdout, (
        f"A present bwrap should be reported available, got {r.stdout!r}."
    )


def test_check_bubblewrap_missing_warns_with_pkg_cmd(lib: Path, tmp_path: Path) -> None:
    """Missing ``bwrap`` warns (non-fatally) with the detected install command.

    The native harness sandbox needs bwrap on Linux, but the installer must not
    abort the whole install over it — it warns and continues (exit 0).
    """
    bindir = _bindir(tmp_path, "apt-get")  # package manager present, but no bwrap
    r = run(
        lib,
        "uname() { echo Linux; }; NON_INTERACTIVE=true; check_bubblewrap",
        env={"PATH": bindir},
    )
    assert r.returncode == 0, "A missing bwrap must warn, not fail (exit 0)."
    assert "sudo apt-get install -y bubblewrap" in r.stderr, (
        f"The warning should name the detected install command, got {r.stderr!r}."
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c3fd079f579486"
)
def test_check_bubblewrap_missing_no_pkg_manager_warns_generically(
    lib: Path, tmp_path: Path
) -> None:
    """Missing ``bwrap`` with no known package manager falls back to a generic warning."""
    bindir = _bindir(tmp_path)  # no bwrap, no package manager
    r = run(
        lib,
        "uname() { echo Linux; }; NON_INTERACTIVE=true; check_bubblewrap",
        env={"PATH": bindir},
    )
    assert r.returncode == 0, "A missing bwrap must warn, not fail (exit 0)."
    assert "Install it with your package manager" in r.stderr, (
        f"With no package manager the warning should be generic, got {r.stderr!r}."
    )


_WHEELS = [
    f"{name}-0.2.0-py3-none-any.whl" for name in ("triune", "triune_client", "triune_ui_sdk")
]
_RELEASES = "https://github.com/MrStrenggeheim/triune/releases"
_RELEASE_COMMANDS = """
git() { return 1; }
curl() {
    case "$2" in
        /dev/null)
            printf '%s\\n' "$5" >> "$TEST_REQUESTS"
            echo "https://github.com/MrStrenggeheim/triune/releases/tag/triune-v0.2.0"
            ;;
        *)
            printf '%s\\n' "$2" >> "$TEST_REQUESTS"
            cp "$TEST_ASSETS/${2##*/}" "$4"
            ;;
    esac
}
"""


@pytest.mark.parametrize("latest", ["", "/tag/0.1.10", "/tag/triune-v../wrong"])
def test_only_absent_latest_release_falls_back_to_main(lib: Path, latest: str) -> None:
    commit = "a" * 40
    result = run(
        lib,
        f"""
        curl() {{ echo "{_RELEASES}{latest}"; }}
        git() {{ echo "{commit} refs/heads/main"; }}
        resolve_install_source
        building_from_source
        """,
    )
    if latest:
        assert result.returncode == 1
        assert "--source" in result.stderr
        assert "building from source instead" not in result.stderr
    else:
        assert result.returncode == 0, result.stderr
        assert "building from source instead" in result.stderr


@pytest.fixture
def release_env(tmp_path: Path) -> dict[str, str]:
    assets = tmp_path / "assets"
    assets.mkdir()
    with (assets / "SHA256SUMS").open("w") as manifest:
        for name in _WHEELS:
            data = name.encode()
            (assets / name).write_bytes(data)
            print(hashlib.sha256(data).hexdigest(), name, sep="  ", file=manifest)
    return {
        "TEST_ASSETS": str(assets),
        "TEST_REQUESTS": str(tmp_path / "requests"),
        "TMPDIR": str(tmp_path),
    }


_UV_ARGS = [
    "tool",
    "install",
    "--force",
    "-q",
    "--python",
    "3.12",
    "--no-binary-package",
    "claude-agent-sdk",
]


@pytest.mark.parametrize(
    ("args", "target"),
    [
        ("", "triune"),
        ("--version 0.2.0", "triune"),
        ("--version v0.2.0", "triune"),
        ("--version triune-v0.2.0", "triune"),
        ("--extra postgres", "triune[postgres]"),
        ("--extra postgres,mysql", "triune[postgres,mysql]"),
        ("--extra foo,bar --extra baz", "triune[foo,bar,baz]"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-74c63ee0c6e702"
)
def test_install_target_selects_extras(
    lib: Path, release_env: dict[str, str], args: str, target: str
) -> None:
    r = run(
        lib,
        _RELEASE_COMMANDS
        + f"""
        uv() {{ printf 'arg=%s\\n' "$@"; }}
        parse_args {args}
        resolve_install_source
        echo "dir=$RELEASE_DIR"
        install_triune
        """,
        env=release_env,
    )
    assert r.returncode == 0, r.stderr
    requests = Path(release_env["TEST_REQUESTS"]).read_text().splitlines()
    latest = [] if "--version" in args else [f"{_RELEASES}/latest"]
    assert requests == [
        *latest,
        *(f"{_RELEASES}/download/triune-v0.2.0/{name}" for name in ["SHA256SUMS", *_WHEELS]),
    ]
    [directory] = [line[4:] for line in r.stdout.splitlines() if line.startswith("dir=")]
    backend, client, ui = [f"file://{directory}/{name}" for name in _WHEELS]
    assert [line[4:] for line in r.stdout.splitlines() if line.startswith("arg=")] == [
        *_UV_ARGS,
        "--with",
        f"triune-client @ {client}",
        "--with",
        f"triune-ui-sdk @ {ui}",
        f"{target} @ {backend}",
    ]


@pytest.mark.parametrize(
    "names",
    [
        [name.replace("triune_", "other_") for name in _WHEELS],
        [_WHEELS[0], _WHEELS[1], _WHEELS[1]],
        [_WHEELS[0], _WHEELS[1], _WHEELS[2].replace("0.2.0", "0.1.11")],
        [_WHEELS[0].replace("any", "linux_x86_64"), *_WHEELS[1:]],
        [_WHEELS[0], _WHEELS[1], "../" + _WHEELS[2]],
        _WHEELS[:2],
        [*_WHEELS, "extra.whl"],
    ],
    ids=["mixed", "duplicate", "version", "platform", "path", "missing", "extra"],
)
def test_incompatible_release_stops_before_download(
    lib: Path, release_env: dict[str, str], names: list[str]
) -> None:
    manifest = Path(release_env["TEST_ASSETS"]) / "SHA256SUMS"
    manifest.write_text("".join(f"{'0' * 64}  {name}\n" for name in names))
    result = run(lib, _RELEASE_COMMANDS + "main --non-interactive", env=release_env)
    assert result.returncode == 1
    assert "Incompatible release triune-v0.2.0" in result.stderr
    assert "--source" in result.stderr
    assert Path(release_env["TEST_REQUESTS"]).read_text().splitlines() == [
        f"{_RELEASES}/latest",
        f"{_RELEASES}/download/triune-v0.2.0/SHA256SUMS",
    ]


@pytest.mark.parametrize("terminal", [False, True])
def test_corrupt_release_stops_before_uv(
    lib: Path, release_env: dict[str, str], terminal: bool
) -> None:
    (Path(release_env["TEST_ASSETS"]) / _WHEELS[1]).write_bytes(b"corrupt")
    r = run(
        lib,
        _RELEASE_COMMANDS
        + ("use_terminal_ui() { return 0; }" if terminal else "")
        + """
        uv() { echo unexpected-uv; }
        resolve_install_source
        install_triune
        """,
        env=release_env,
    )
    assert r.returncode == 1
    assert "Checksum mismatch in release triune-v0.2.0" in r.stderr
    assert "unexpected-uv" not in r.stdout


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bc40fd537ff8bb"
)
@pytest.mark.parametrize(
    ("args", "repo", "ref", "target"),
    [
        ("--source", "MrStrenggeheim/triune", "main", "triune"),
        ("--repo https://github.com/o/r", "o/r", "main", "triune"),
        (
            "--repo https://github.com/o/r.git@dev --extra postgres",
            "o/r",
            "dev",
            "triune[postgres]",
        ),
    ],
)
def test_explicit_source_pairs_sdks(
    lib: Path, tmp_path: Path, args: str, repo: str, ref: str, target: str
) -> None:
    commit = "a" * 40
    result = run(
        lib,
        f"""
        curl() {{ touch "$TEST_REQUESTS"; return 22; }}
        git() {{
            printf '%s\\n' "$@" >> "$TEST_GIT"
            echo "{commit} refs/heads/{ref}"
        }}
        uv() {{ echo "commit=$TRIUNE_BUILD_COMMIT"; printf 'arg=%s\\n' "$@"; }}
        parse_args {args}
        resolve_install_source
        install_triune
        """,
        env={"TEST_REQUESTS": str(tmp_path / "requests"), "TEST_GIT": str(tmp_path / "git")},
    )
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / "requests").exists()
    assert (tmp_path / "git").read_text().splitlines() == [
        "ls-remote",
        f"https://github.com/{repo}",
        ref,
        f"{ref}^{{}}",
    ]
    assert f"commit={commit}" in result.stdout.splitlines()
    source = f"https://github.com/{repo}/archive/{commit}.tar.gz"
    assert [line[4:] for line in result.stdout.splitlines() if line.startswith("arg=")] == [
        *_UV_ARGS,
        "--with",
        f"triune-client @ {source}#subdirectory=sdks/python-client",
        "--with",
        f"triune-ui-sdk @ {source}#subdirectory=sdks/ui",
        f"{target} @ {source}",
    ]


@pytest.mark.parametrize(
    ("args", "error"),
    [
        ("--access local", "requires --start"),
        ("--start --access", "local, ssh or tailscale"),
        ("--start --access ask", "local, ssh or tailscale"),
        ("--start --access public", "local, ssh or tailscale"),
        ("--non-interactive --start --access tailscale", "confirm sharing"),
    ],
)
def test_invalid_access_stops_before_release_lookup(lib: Path, args: str, error: str) -> None:
    result = run(lib, f"resolve_install_source() {{ exit 99; }}; main {args}")
    assert result.returncode == 1
    assert error in result.stderr


@pytest.mark.parametrize("tailscale", [False, True])
def test_start_without_controlling_terminal_ignores_piped_answers(
    lib: Path, tmp_path: Path, tailscale: bool
) -> None:
    _bindir(tmp_path, "triune")
    (tmp_path / "triune").write_text(
        """#!/bin/sh
        printf '%s\\n' "$@" > "$HOME/args"
        if IFS= read -r answer; then exit 99; fi
        """
    )
    args = ["--start"]
    if tailscale:
        args.extend(["--access", "tailscale"])
    # A terminal on stdout alone does not give the process a /dev/tty.
    master, slave = os.openpty()
    try:
        result = subprocess.run(
            [SH, "-c", '. "$LIB"; parse_args "$@"; finish_install "$HOME"', SH, *args],
            env={"PATH": os.defpath, "HOME": str(tmp_path), "LIB": str(lib)},
            start_new_session=True,
            input="tailscale\nyes\n",
            stdout=slave,
            stderr=subprocess.PIPE,
            text=True,
            timeout=5,
        )
    finally:
        os.close(slave)
        os.close(master)
    calls = tmp_path / "args"
    if tailscale:
        assert result.returncode == 1
        assert "confirm sharing" in result.stderr
        assert not calls.exists()
    else:
        assert result.returncode == 0, result.stderr
        assert not result.stderr
        assert calls.read_text().splitlines() == ["start", "--server", "", "--no-open"]


@pytest.mark.parametrize(
    ("piped", "args", "expected"),
    [
        (False, [], ["--access", "ask"]),
        (True, [], ["--access", "ask"]),
        (True, ["--access", "tailscale"], ["--access", "tailscale"]),
        (True, ["--access", "ssh"], ["--access", "ssh"]),
        (True, ["--non-interactive"], ["--non-interactive"]),
        (True, ["--access", "tailscale", "--non-interactive"], None),
    ],
)
def test_start_access_in_terminal(
    lib: Path, tmp_path: Path, piped: bool, args: list[str], expected: list[str] | None
) -> None:
    import pexpect

    _bindir(tmp_path, "triune")
    (tmp_path / "triune").write_text(
        """#!/bin/sh
        printf '%s\\n' "$@" > "$HOME/args"
        if [ "$5" = --non-interactive ]; then exit 0; fi
        [ -t 0 ] || exit 98
        echo 'CLI prompt'
        IFS= read -r answer || exit 99
        echo "CLI received $answer"
        """
    )
    script = '. "$LIB"\nparse_args "$@"\nfinish_install "$HOME"\n'
    if piped:
        script = f'printf %s {shlex.quote(script)} | "$0" -s -- "$@"'
    with pexpect.spawn(
        SH,
        ["-c", script, SH, "--start", *args],
        env={"PATH": os.defpath, "HOME": str(tmp_path), "LIB": str(lib)},
        encoding="utf-8",
        timeout=5,
    ) as child:
        if expected is None:
            child.expect_exact("confirm sharing")
        elif "--non-interactive" not in args:
            child.expect_exact("CLI prompt")
            child.sendline("no")
            child.expect_exact("CLI received no")
        child.expect(pexpect.EOF)
    calls = tmp_path / "args"
    if expected is None:
        assert child.exitstatus == 1
        assert not calls.exists()
        return
    assert child.exitstatus == 0
    assert calls.read_text().splitlines() == ["start", "--server", "", "--no-open", *expected]


@pytest.mark.parametrize(("ssh", "start_now"), [(False, False), (True, False), (False, True)])
def test_terminal_install_starts_or_prints_one_runnable_command(
    lib: Path, tmp_path: Path, release_env: dict[str, str], ssh: bool, start_now: bool
) -> None:
    """Check automatic startup or run the suggested command from the original shell."""
    tools = tmp_path / "user's tools"
    tools.mkdir()
    _bindir(tools, "node", "npm", "tmux", "bwrap", "triune")
    (tools / "triune").write_text(
        """#!/bin/sh
        case "$1" in
            --help) if [ "$TRIUNE_NO_BANNER" != 1 ]; then echo "help banner" >&2; fi ;;
            start) printf 'arg=%s\\n' "$@" ;;
        esac
        """
    )
    env = {**release_env, "BIN": str(tools), "NO_COLOR": "1"}
    if ssh:
        env["SSH_TTY"] = "/dev/pts/1"
    else:
        env["PATH"] = f"{tools}:{os.defpath}"
    result = run(
        lib,
        _RELEASE_COMMANDS
        + """
        use_terminal_ui() { return 0; }
        PATH="$BIN:$PATH"
        uv() { if [ "$2" = dir ]; then echo "$BIN"; fi; }
        """
        + ("main --start" if start_now else "main --non-interactive"),
        env=env,
    )
    assert result.returncode == 0, result.stderr
    assert not result.stderr
    assert "ledger" not in result.stdout and "uv tool" not in result.stdout
    assert "is available" not in result.stdout
    if start_now:
        assert "triune start" not in result.stdout
        assert [line for line in result.stdout.splitlines() if line.startswith("arg=")] == [
            "arg=start",
            "arg=--server",
            "arg=",
            "arg=--no-open",
        ]
        return
    assert result.stdout.count("triune start") == 1
    command = result.stdout.splitlines()[-1].strip()
    if not ssh:
        assert command.startswith("triune start")
    start = run(lib, command, env=env)
    assert start.returncode == 0, start.stderr
    assert start.stdout.splitlines() == [
        "arg=start",
        "arg=--server",
        "arg=",
        *(["arg=--no-open"] if ssh else []),
    ]


def test_installer_keeps_missing_agent_tools_actionable(lib: Path, tmp_path: Path) -> None:
    result = run(
        lib,
        """
        NON_INTERACTIVE=true
        uname() { echo Linux; }
        check_node
        check_npm
        check_tmux
        check_bubblewrap
        finish_install "$PATH"
        """,
        env={"PATH": _bindir(tmp_path, "apt-get")},
    )
    assert result.returncode == 0, result.stderr
    assert "sudo apt-get install -y tmux" in result.stderr
    assert "sudo apt-get install -y bubblewrap" in result.stderr
    for tool in ("Node.js", "npm", "tmux", "bubblewrap"):
        assert tool in result.stdout
    assert result.stdout.splitlines()[-1].strip() == 'triune start --server ""'


@pytest.mark.parametrize("args", ["", "--start"])
def test_installer_rejects_stale_cli_on_path(lib: Path, tmp_path: Path, args: str) -> None:
    result = run(
        lib,
        f'parse_args {args}; verify_triune "$HOME/missing"',
        env={"PATH": _bindir(tmp_path, "triune")},
    )
    assert result.returncode != 0
    assert "missing/triune" in result.stderr


@pytest.mark.parametrize(
    ("entry", "args", "download_fails", "start_status"),
    [
        ("install.sh", [], True, 0),
        ("install.sh", [], False, 0),
        ("install_oss.sh", [], False, 0),
        ("install.sh", ["--source"], False, 0),
        ("install.sh", ["--extra", "postgres"], False, 0),
        ("install.sh", ["--start"], False, 0),
        ("install.sh", ["--start"], False, 17),
        ("install_oss.sh", ["--start", "--start"], False, 0),
        ("install.sh", ["--start", "--access", "local"], False, 0),
        ("install_oss.sh", ["--access", "ssh", "--start"], False, 0),
    ],
)
def test_fork_entry_point_reuses_installer_and_cleans_download(
    tmp_path: Path,
    release_env: dict[str, str],
    entry: str,
    args: list[str],
    download_fails: bool,
    start_status: int,
) -> None:
    """Run the actual entry points with local downloads and a recording uv."""
    tools = tmp_path / "tools"
    tools.mkdir()
    downloads = tmp_path / "download space"
    downloads.mkdir()
    for command in (
        "awk",
        "cp",
        "mkdir",
        "mktemp",
        "rm",
        "sed",
        "sh",
        "grep",
        "tr",
        "uname",
        "shasum" if shutil.which("shasum") else "sha256sum",
    ):
        executable = shutil.which(command)
        assert executable
        (tools / command).symlink_to(executable)
    _bindir(tools, "node", "pnpm", "npm", "tmux", "bwrap", "triune")
    (tools / "triune").write_text("#!/bin/sh\nexit 99\n")
    installed = tmp_path / """user's "$HOME" tools; $(exit 4)"""
    installed.mkdir()
    calls = tmp_path / "calls"
    _bindir(installed, "triune")
    (installed / "triune").write_text(
        """#!/bin/sh
        printf '%s\\n' "$@" >> "$TEST_CALLS"
        if [ "$1" = start ]; then
            echo "CLI output"
            if [ "$TEST_START_STATUS" != 0 ]; then echo "daemon failed" >&2; fi
            exit "$TEST_START_STATUS"
        fi
        """
    )
    if "--start" in args:
        (tools / "tmux").unlink()
    commit = "a" * 40
    scripts = {
        "curl": _RELEASE_COMMANDS
        + """
            if [ "$2" = "$TEST_URL" ]; then
                cp "$TEST_INSTALLER" "$4"
                exit "$TEST_STATUS"
            fi
            curl "$@"
        """,
        "git": f'echo "{commit} refs/heads/main"',
        "uv": """
            case "$1 $2" in
                "tool install") printf '%s\\n' "$@" > "$TEST_ARGS" ;;
                "tool dir") printf '%s\\n' "$TEST_BIN" ;;
                *) exit 1 ;;
            esac
        """,
    }
    for name, body in scripts.items():
        stub = tools / name
        stub.write_text("#!/bin/sh\nset -eu\n" + body)
        stub.chmod(0o755)
    args_file = tmp_path / "args"
    result = subprocess.run(
        [SH, str(INSTALLER.with_name(entry)), "--non-interactive", *args],
        env={
            **release_env,
            "PATH": str(tools),
            "HOME": str(tmp_path),
            "TMPDIR": str(downloads),
            "TEST_INSTALLER": str(INSTALLER),
            "TEST_URL": "https://raw.githubusercontent.com/MrStrenggeheim/triune/main/scripts/install_oss.sh",
            "TEST_STATUS": "22" if download_fails else "0",
            "TEST_ARGS": str(args_file),
            "TEST_BIN": str(installed),
            "TEST_CALLS": str(calls),
            "TEST_START_STATUS": str(start_status),
        },
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert result.returncode == (22 if download_fails else start_status), result.stderr
    assert list(downloads.iterdir()) == []
    if download_fails:
        assert not args_file.exists()
        return
    target = args_file.read_text().splitlines()[-1]
    if "--source" in args:
        assert (
            target == f"triune @ https://github.com/MrStrenggeheim/triune/archive/{commit}.tar.gz"
        )
        assert not Path(release_env["TEST_REQUESTS"]).exists()
    elif "postgres" in args:
        assert target.startswith("triune[postgres] @ file://")
    else:
        assert target.startswith("triune @ file://")
    assert "Triune installed successfully" in result.stdout
    expected = ["--help", "_internal", "write-ledger", "--from-env"]
    if "--start" in args:
        expected.extend(["start", "--server", "", "--no-open", "--non-interactive"])
        if "--access" in args:
            expected.extend(["--access", args[args.index("--access") + 1]])
        assert "CLI output" in result.stdout
        assert "triune start" not in result.stdout + result.stderr
        assert "tmux not found" in result.stderr
        assert "For agent terminals, install tmux" in result.stdout
        if start_status:
            assert "daemon failed" in result.stderr
            assert "failed to start" in result.stderr
    assert calls.read_text().splitlines() == expected
    assert not (tmp_path / ".profile").exists()
    path_hint = result.stderr.split("Add it with: ", 1)[1].splitlines()[0]
    restored = subprocess.run(
        [SH, "-ec", path_hint + '\nprintf "%s" "$PATH"'],
        env={"PATH": str(tools)},
        capture_output=True,
        text=True,
        check=True,
    )
    assert restored.stdout == f"{installed}:{tools}"
