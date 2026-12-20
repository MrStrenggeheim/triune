"""Fixture releases and synthetic launchers. Never fetch or run vendor code."""

import hashlib
import io
import os
import subprocess
import tarfile
from types import SimpleNamespace

import httpx
import pytest

import omnigent._platform as platform_paths
from omnigent.onboarding import harness_install
from omnigent.onboarding import managed_cli as cli


@pytest.fixture(autouse=True)
def host(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("OMNIGENT_CONFIG_HOME", str(tmp_path / "config"))
    monkeypatch.setenv("PATH", str(tmp_path / ".local/bin"))
    monkeypatch.setenv("TEST_PRIVATE_KEY", "never-forward")
    monkeypatch.setattr(platform_paths, "_cli_fallback_dirs", lambda: ())
    monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
    monkeypatch.setattr(cli.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(cli.platform, "libc_ver", lambda: ("glibc", "2.39"))
    routes = {}

    def respond(_transport, request):
        assert request.method == "GET"
        return routes[str(request.url)]

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    return routes


def launcher(version):
    return (
        '#!/bin/sh\n[ "$1" = --version ] || exit 1\n'
        '[ -z "$TEST_PRIVATE_KEY" ] || exit 2\n'
        'echo probe > "$HOME/probe-marker"\n'
        f"echo 'release {version}'\n"
    ).encode()


def wrapper(helper):
    return (
        "#!/bin/sh\nset -eu\nPATH=/usr/bin:/bin\n"
        'target=$(readlink "$0")\n'
        f'exec "$(dirname "$target")/{helper}" "$@"\n'
    ).encode()


def archive(files, *, mode="w:gz", link=False):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode=mode) as bundle:
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = 0o755
            bundle.addfile(member, io.BytesIO(data))
        if link:
            member = tarfile.TarInfo("link")
            member.type = tarfile.SYMTYPE
            member.linkname = "../outside"
            bundle.addfile(member)
    return buf.getvalue()


def sidecar(routes, url, data):
    checksum = hashlib.sha256(data).hexdigest()
    routes[url + ".sha256"] = httpx.Response(200, text=f"{checksum}  {url.split('/')[-1]}\n")
    routes[url] = httpx.Response(200, content=data)


def cursor(routes, tag, data=None):
    base = f"https://downloads.cursor.com/lab/{tag}"
    routes["https://cursor.com/install"] = httpx.Response(
        200, text=f'DOWNLOAD_URL="{base}/${{OS}}/${{ARCH}}/agent-cli-package.tar.gz"'
    )
    if data is None:
        data = archive(
            {
                "dist-package/cursor-agent": wrapper("node"),
                "dist-package/node": launcher(tag),
                "dist-package/index.js": b"fixture",
            }
        )
    url = f"{base}/linux/x64/agent-cli-package.tar.gz"
    sidecar(routes, url, data)
    return url


def test_cursor_keeps_runtime_and_updates_only_a_new_build(host, tmp_path):
    tag = "2026.12.15-99da7c2"
    url = cursor(host, tag)
    path = cli.install_managed_cli("cursor-agent", update=False)
    assert path == tmp_path / ".local/bin/cursor-agent"
    first = path.resolve()
    assert (first.parent / "index.js").read_bytes() == b"fixture"
    assert list(path.parent.iterdir()) == [path]
    assert not (tmp_path / "probe-marker").exists()

    del host[url]
    assert cli.install_managed_cli("cursor-agent", update=True).resolve() == first
    assert list(first.parent.parent.iterdir()) == [first.parent]
    cursor(host, "2026.12.15-abcdef1")
    assert cli.install_managed_cli("cursor-agent", update=True) == path
    assert path.resolve() != first
    assert first.is_file()
    assert (first.parent / "node").is_file()


def test_host_verifies_published_cursor_symlink(host, monkeypatch):
    monkeypatch.delenv("TEST_PRIVATE_KEY")
    monkeypatch.delenv("OMNIGENT_CURSOR_PATH", raising=False)
    monkeypatch.delenv("HARNESS_CURSOR_PATH", raising=False)
    cursor(host, "2026.12.15-99da7c2")
    assert harness_install.install_managed_harness("cursor-native", update=False) == "2026.12.15"
    cursor(host, "2026.12.16-6543210")
    assert harness_install.install_managed_harness("cursor-native", update=True) == "2026.12.16"


def test_launcher_requiring_companions_beside_symlink_fails_before_publication(host, tmp_path):
    data = archive(
        {
            "dist-package/cursor-agent": b'#!/bin/sh\nexec "$(dirname "$0")/node" "$@"\n',
            "dist-package/node": launcher("2026.12.16-123"),
        }
    )
    cursor(host, "2026.12.16-123", data)
    with pytest.raises(cli.ManagedCliError, match="--version failed"):
        cli.install_managed_cli("cursor-agent", update=False)
    assert not os.path.lexists(tmp_path / ".local/bin/cursor-agent")


@pytest.mark.parametrize(
    ("machine", "libc", "target"),
    [
        ("x86_64", "2.34", "x86_64-linux"),
        ("x86_64", "2.33", "x86_64-linux-musl"),
        ("arm64", "2.38", "aarch64-linux-musl"),
        ("aarch64", "2.39", "aarch64-linux"),
    ],
)
def test_kiro_only_publishes_launcher(host, monkeypatch, machine, libc, target):
    monkeypatch.setattr(cli.platform, "machine", lambda: machine)
    monkeypatch.setattr(cli.platform, "libc_ver", lambda: ("glibc", libc))
    path = f"3.13.0/kirocli-{target}.tar.gz"
    data = archive({"kirocli/bin/kiro-cli": launcher("3.13.0"), "kirocli/install.sh": b"exit 1"})
    host[f"{cli._KIRO}/latest/manifest.json"] = httpx.Response(
        200,
        json={
            "version": "3.13.0",
            "packages": [{"download": path, "sha256": hashlib.sha256(data).hexdigest()}],
        },
    )
    host[f"{cli._KIRO}/{path}"] = httpx.Response(200, content=data)
    result = cli.install_managed_cli("kiro-cli", update=False)
    assert result.read_bytes() == launcher("3.13.0")
    assert not (result.resolve().parent / "install.sh").exists()


@pytest.mark.parametrize("packed", [True, False])
def test_antigravity_checks_sha512_for_tar_and_standalone(host, packed):
    url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1/cli"
    data = launcher("1.6.1")
    if packed:
        url += ".tar.gz"
        data = archive({"antigravity": data})
    host[f"{cli._AGY}/linux_amd64.json"] = httpx.Response(
        200, json={"version": "1.6.1", "url": url, "sha512": hashlib.sha512(data).hexdigest()}
    )
    host[url] = httpx.Response(200, content=data)
    assert cli.install_managed_cli("agy", update=False).read_bytes() == launcher("1.6.1")


def test_grok_uses_verified_unified_binary_without_aliases(host, tmp_path):
    host[f"{cli._GROK}/latest"] = httpx.Response(200, text="2.0.25\n")
    sidecar(host, f"{cli._GROK}/agent-host-2.0.25-linux-x86_64", launcher("2.0.25"))
    path = cli.install_managed_cli("grok", update=False)
    assert list((tmp_path / ".local/bin").iterdir()) == [path]
    assert not (tmp_path / ".grok").exists()


@pytest.mark.parametrize("binary", ["jcode", "goose"])
def test_github_releases_require_digest_before_extracting(host, binary, monkeypatch):
    if binary == "jcode":
        repo = "1jehuang/jcode"
        name = "jcode-linux-x86_64.tar.gz"
        data = archive(
            {
                "jcode-linux-x86_64": wrapper("jcode-linux-x86_64.bin"),
                "jcode-linux-x86_64.bin": launcher("1.64.0"),
                "libssl.so.3": b"fixture",
            }
        )
    else:
        repo = "aaif-goose/goose"
        name = "goose-x86_64-unknown-linux-gnu.tar.bz2"
        data = archive({"goose": launcher("1.64.0")}, mode="w:bz2")
    url = f"https://github.com/{repo}/releases/download/v1.64.0/{name}"
    host[f"https://api.github.com/repos/{repo}/releases/latest"] = httpx.Response(
        200,
        json={
            "tag_name": "v1.64.0",
            "assets": [
                {
                    "name": name,
                    "browser_download_url": url,
                    "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
                }
            ],
        },
    )
    cdn = "https://release-assets.githubusercontent.com/asset?temporary=1"
    host[url] = httpx.Response(302, headers={"Location": cdn})
    host[cdn] = httpx.Response(200, content=b"corruption")
    with pytest.raises(cli.ManagedCliError, match="checksum mismatch"):
        cli.install_managed_cli(binary, update=False)
    host[cdn] = httpx.Response(200, content=data)
    path = cli.install_managed_cli(binary, update=False)
    assert path.name == binary
    if binary == "jcode":
        assert (path.resolve().parent / "libssl.so.3").read_bytes() == b"fixture"
        monkeypatch.delenv("TEST_PRIVATE_KEY")
        monkeypatch.delenv("OMNIGENT_JCODE_PATH", raising=False)
        monkeypatch.delenv("HARNESS_JCODE_PATH", raising=False)
        assert harness_install.install_managed_harness("jcode", update=True) == "1.64.0"


@pytest.mark.parametrize("failure", ["link", "escape", "checksum", "probe", "downgrade", "size"])
def test_failed_update_preserves_release_and_removes_staging(host, monkeypatch, failure):
    cursor(host, "2026.12.14-aaa")
    launcher_path = cli.install_managed_cli("cursor-agent", update=False)
    first = launcher_path.resolve()
    tag = "2026.12.13-aaa" if failure == "downgrade" else "2026.12.15-bbb"
    files = {"dist-package/cursor-agent": launcher(tag)}
    if failure == "escape":
        files["../outside"] = b"escape"
    if failure == "probe":
        files["dist-package/cursor-agent"] = b"#!/bin/sh\nexit 0\n"
    url = cursor(host, tag, archive(files, link=failure == "link"))
    if failure == "checksum":
        host[url + ".sha256"] = httpx.Response(200, text="0" * 64)
    if failure == "size":
        monkeypatch.setattr(cli, "_MAX_UNPACKED", 8)
    with pytest.raises(cli.ManagedCliError):
        cli.install_managed_cli("cursor-agent", update=True)
    assert launcher_path.resolve() == first
    assert list(first.parent.parent.iterdir()) == [first.parent]


@pytest.mark.parametrize("kind", ["file", "symlink", "bin-link", "missing", "unknown"])
def test_unmanaged_destinations_are_never_replaced(tmp_path, kind):
    other = tmp_path / "existing"
    other.mkdir()
    installed = other / "grok"
    installed.write_text("unrelated")
    directory = tmp_path / ".local/bin"
    directory.parent.mkdir()
    if kind == "bin-link":
        directory.symlink_to(other)
    else:
        directory.mkdir()
    if kind == "symlink":
        (directory / "grok").symlink_to(installed)
    if kind == "file":
        (directory / "grok").write_text("unrelated")
    binary = "../unexpected" if kind == "unknown" else "grok"
    with pytest.raises(cli.ManagedCliError):
        cli.install_managed_cli(binary, update=True)
    assert installed.read_text() == "unrelated"
    assert not (directory / "grok").exists() or (directory / "grok").read_text() == "unrelated"


def test_disallowed_redirect_never_reaches_network(host):
    host[f"{cli._GROK}/latest"] = httpx.Response(
        302, headers={"Location": "https://other.invalid"}
    )
    with pytest.raises(cli.ManagedCliError, match="HTTP 302"):
        cli.install_managed_cli("grok", update=False)


def test_timed_out_probe_keeps_launcher_unpublished(host, monkeypatch, tmp_path):
    cursor(host, "2026.12.15-123")

    def timeout(argv, **kwargs):
        raise subprocess.TimeoutExpired(argv, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(cli.ManagedCliError, match="TimeoutExpired"):
        cli.install_managed_cli("cursor-agent", update=False)
    assert not os.path.lexists(tmp_path / ".local/bin/cursor-agent")


def test_group_writable_local_bin_only_allows_private_primary_group(host, monkeypatch, tmp_path):
    import grp
    import pwd

    directory = tmp_path / ".local/bin"
    directory.mkdir(parents=True)
    directory.chmod(0o775)
    group = SimpleNamespace(gr_name="owner", gr_mem=["someone-else"])
    owner = SimpleNamespace(pw_name="owner", pw_gid=directory.stat().st_gid)
    monkeypatch.setattr(pwd, "getpwuid", lambda _: owner)
    monkeypatch.setattr(grp, "getgrgid", lambda _: group)
    with pytest.raises(cli.ManagedCliError, match="Unsafe installation directory"):
        cli.install_managed_cli("cursor-agent", update=False)
    group.gr_mem.clear()
    cursor(host, "2026.12.15-123")
    assert cli.install_managed_cli("cursor-agent", update=False).parent == directory
    assert directory.stat().st_mode & 0o777 == 0o775


def test_untrusted_manifest_url_rejected_before_fetch(host):
    host[f"{cli._AGY}/linux_amd64.json"] = httpx.Response(
        200, json={"url": "https://storage.googleapis.com/other/cli", "sha512": "a" * 128}
    )
    with pytest.raises(cli.ManagedCliError, match="Unexpected Antigravity"):
        cli.install_managed_cli("agy", update=False)


def test_release_below_supported_version_does_not_publish(host, tmp_path):
    cursor(host, "2024.01.01-abcdef")
    with pytest.raises(cli.ManagedCliError, match="requires version"):
        cli.install_managed_cli("cursor-agent", update=False)
    assert not os.path.lexists(tmp_path / ".local/bin/cursor-agent")


def test_unsupported_host_does_not_download(monkeypatch):
    monkeypatch.setattr(cli.platform, "machine", lambda: "unsupported")
    assert not cli.supports_managed_cli("goose")
    with pytest.raises(cli.ManagedCliError):
        cli.install_managed_cli("goose", update=False)
