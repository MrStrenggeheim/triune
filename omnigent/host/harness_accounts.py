# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Host-owned native login profiles. Only nicknames and opaque IDs leave this module."""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
import tomllib
import uuid
from collections.abc import Iterator, Mapping
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path

from omnigent.process_logging import data_dir

ACCOUNT_ENV = "TRIUNE_HARNESS_ACCOUNT_ID"
PROFILE_ENV = {"codex-native": "CODEX_HOME", "claude-native": "CLAUDE_CONFIG_DIR"}
_CREDENTIAL_FILE = {"codex-native": "auth.json", "claude-native": ".credentials.json"}
_ID = re.compile(r"[0-9a-f]{32}")
_CODEX_CONFIG = 'cli_auth_credentials_store = "file"\n'


class HarnessAccountInUse(ValueError):
    """The account has an active login or runner."""


class HarnessAccountLoginRequired(ValueError):
    """The local CLI could not confirm a managed login."""


def account_error_response(error: Exception) -> tuple[int, str]:
    """Do not serialize local filesystem or CLI exception text over the tunnel."""
    if isinstance(error, HarnessAccountInUse):
        return 409, "Harness account is in use"
    if isinstance(error, HarnessAccountLoginRequired):
        return 409, "Sign in to the selected harness account first"
    if isinstance(error, FileNotFoundError):
        return 404, "Managed harness account or sign-in CLI unavailable"
    if isinstance(error, ValueError):
        return 400, "Invalid or unavailable managed harness account"
    return 502, "Host could not complete the harness account operation"


def supports_harness_accounts() -> bool:
    """The preview uses Claude's local Linux credential file."""
    from omnigent.host.identity import HOST_TOKEN_ENV_VAR

    return sys.platform == "linux" and not os.environ.get(HOST_TOKEN_ENV_VAR)


def _validate_private(entry: os.stat_result, kind: int) -> None:
    if stat.S_IFMT(entry.st_mode) != kind or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
        raise ValueError("Invalid managed harness account storage")
    if kind == stat.S_IFREG and entry.st_nlink != 1:
        raise ValueError("Invalid managed harness account storage")


def _private_entry(path: str | Path, kind: int, *, dir_fd: int | None = None) -> None:
    _validate_private(os.stat(path, dir_fd=dir_fd, follow_symlinks=False), kind)


def _open_directory(
    stack: ExitStack, path: str | Path, *, parent: int | None = None, private: bool = True
) -> int:
    access = os.O_RDONLY if private else os.O_PATH
    try:
        descriptor = os.open(path, access | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    except NotADirectoryError:
        raise ValueError("Invalid managed harness account storage") from None
    stack.callback(os.close, descriptor)
    if private:
        _validate_private(os.fstat(descriptor), stat.S_IFDIR)
    return descriptor


@contextmanager
def _harness_dir(harness: str, *, create: bool = False) -> Iterator[tuple[Path, int]]:
    if harness not in PROFILE_ENV:
        raise ValueError("Unsupported harness account type")
    if not supports_harness_accounts():
        raise ValueError("Managed harness accounts are unavailable on this host")
    base = data_dir().absolute()
    if ".." in base.parts:
        raise ValueError("Invalid managed harness account storage")
    with ExitStack() as stack:
        parent = _open_directory(stack, base.anchor, private=False)
        for part in base.parts[1:]:
            if create:
                with suppress(FileExistsError):
                    os.mkdir(part, dir_fd=parent)
            parent = _open_directory(stack, part, parent=parent, private=False)
        for part in ("harness-accounts", harness):
            if create:
                with suppress(FileExistsError):
                    os.mkdir(part, mode=0o700, dir_fd=parent)
            parent = _open_directory(stack, part, parent=parent)
        yield base / "harness-accounts" / harness, parent


def _name(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("Enter a harness account name")
    cleaned = value.strip()
    if not 1 <= len(cleaned) <= 64 or re.search(r"[\x00-\x1f\x7f]", cleaned):
        raise ValueError("Enter a harness account name of 1 to 64 characters")
    return cleaned


def _open_private_file(path: str | Path, dir_fd: int | None) -> int:
    _private_entry(path, stat.S_IFREG, dir_fd=dir_fd)
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    try:
        _validate_private(os.fstat(descriptor), stat.S_IFREG)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _read_private(path: str | Path, limit: int = 1024, *, dir_fd: int | None = None) -> str:
    with os.fdopen(_open_private_file(path, dir_fd), encoding="utf-8") as source:
        text = source.read(limit + 1)
    if len(text) > limit:
        raise ValueError("Invalid managed harness account storage")
    return text


@contextmanager
def _account_dir(harness: str, account_id: str) -> Iterator[tuple[Path, int]]:
    if not isinstance(account_id, str) or not _ID.fullmatch(account_id):
        raise ValueError("Invalid harness account ID")
    with _harness_dir(harness) as (path, harness_dir), ExitStack() as stack:
        yield path / account_id, _open_directory(stack, account_id, parent=harness_dir)


def _account_name(directory: int, filename: str = "account.json") -> str:
    raw = json.loads(_read_private(filename, dir_fd=directory))
    if not isinstance(raw, dict):
        raise ValueError("Invalid managed harness account storage")
    return _name(raw.get("name"))


def profile_home(harness: str, account_id: str) -> Path:
    with _account_dir(harness, account_id) as (path, directory), ExitStack() as stack:
        _account_name(directory)
        _open_directory(stack, "home", parent=directory)
        return path / "home"


def list_harness_accounts(harness: str) -> list[dict[str, str]]:
    accounts = []
    try:
        with _harness_dir(harness) as (_, directory):
            for account_id in os.listdir(directory):
                if not _ID.fullmatch(account_id):
                    continue
                try:
                    with ExitStack() as stack:
                        account = _open_directory(stack, account_id, parent=directory)
                        name = _account_name(account)
                        _open_directory(stack, "home", parent=account)
                except (FileNotFoundError, ValueError):
                    # Incomplete, retired and corrupt accounts cannot be selected.
                    continue
                accounts.append({"id": account_id, "name": name})
    except FileNotFoundError:
        return []
    return sorted(accounts, key=lambda account: (account["name"].casefold(), account["id"]))


def _write_private(name: str, text: str, *, dir_fd: int) -> None:
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=dir_fd)
    with os.fdopen(descriptor, "w", encoding="utf-8") as target:
        target.write(text)


def create_harness_account(harness: str, name: str) -> dict[str, str]:
    name = _name(name)
    account_id = uuid.uuid4().hex
    with _harness_dir(harness, create=True) as (_, harness_dir), ExitStack() as stack:
        os.mkdir(account_id, mode=0o700, dir_fd=harness_dir)
        directory = _open_directory(stack, account_id, parent=harness_dir)
        os.mkdir("home", mode=0o700, dir_fd=directory)
        home = _open_directory(stack, "home", parent=directory)
        if harness == "codex-native":
            _write_private("config.toml", _CODEX_CONFIG, dir_fd=home)
        _write_private("lease", "", dir_fd=directory)
        _write_private(
            "account.json", json.dumps({"name": name}, ensure_ascii=False), dir_fd=directory
        )
    return {"id": account_id, "name": name}


@contextmanager
def _account_lease(directory: int, *, exclusive: bool) -> Iterator[None]:
    import fcntl

    with os.fdopen(_open_private_file("lease", directory), "rb") as descriptor:
        try:
            fcntl.flock(
                descriptor, fcntl.LOCK_NB | (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
            )
        except BlockingIOError:
            raise HarnessAccountInUse("Harness account is in use") from None
        yield


@contextmanager
def use_harness_account(
    harness: str, account_id: str, *, exclusive: bool = False
) -> Iterator[Path]:
    with ExitStack() as lease:
        with _account_dir(harness, account_id) as (path, directory), ExitStack() as stack:
            lease.enter_context(_account_lease(directory, exclusive=exclusive))
            _account_name(directory)
            _open_directory(stack, "home", parent=directory)
        yield path / "home"


def remove_harness_account(harness: str, account_id: str) -> None:
    with (
        _account_dir(harness, account_id) as (_, directory),
        _account_lease(directory, exclusive=True),
        ExitStack() as stack,
    ):
        try:
            _account_name(directory)
        except FileNotFoundError:
            # A previous removal may have retired the profile before cleaning up.
            _account_name(directory, "retired.json")
            active = False
        else:
            active = True
            with suppress(FileNotFoundError):
                os.stat("retired.json", dir_fd=directory, follow_symlinks=False)
                raise ValueError("Invalid managed harness account storage")
        home = _open_directory(stack, "home", parent=directory)
        credential = _CREDENTIAL_FILE[harness]
        with suppress(FileNotFoundError):
            _private_entry(credential, stat.S_IFREG, dir_fd=home)
        if active:
            os.rename("account.json", "retired.json", src_dir_fd=directory, dst_dir_fd=directory)
        try:
            with suppress(FileNotFoundError):
                os.unlink(credential, dir_fd=home)
        except OSError:
            if active:
                os.rename(
                    "retired.json", "account.json", src_dir_fd=directory, dst_dir_fd=directory
                )
            raise


def isolated_account_env(inherited: Mapping[str, str]) -> dict[str, str]:
    prefixes = (
        "OPENAI_",
        "ANTHROPIC_",
        "CODEX_",
        "CLAUDE_",
        "HARNESS_CLAUDE_SDK_",
        "HARNESS_CODEX_",
    )
    blocked = {
        ACCOUNT_ENV,
        "CLAUDECODE",
        "AWS_BEARER_TOKEN_BEDROCK",
        "INFERENCE_CONFIG",
    }
    return {
        key: value
        for key, value in inherited.items()
        if key.removeprefix("OMNIGENT_") not in blocked
        and not key.removeprefix("OMNIGENT_").startswith(prefixes)
    }


def account_login_env(harness: str, home: Path) -> dict[str, str]:
    # The login command has no need for the daemon's provider or server environment.
    names = {"HOME", "PATH", "LANG", "TERM", "SHELL", "USER", "LOGNAME"}
    return {
        **{
            key: value
            for key, value in os.environ.items()
            if key in names or key.startswith("LC_")
        },
        PROFILE_ENV[harness]: str(home),
    }


def validate_account_settings(harness: str, home: Path) -> bool:
    """Validate managed settings and report whether the local login file exists."""
    has_credential = True
    try:
        _private_entry(home / _CREDENTIAL_FILE[harness], stat.S_IFREG)
    except FileNotFoundError:
        has_credential = False
    if harness == "codex-native":
        try:
            config = tomllib.loads(_read_private(home / "config.toml", limit=65536))
        except (FileNotFoundError, ValueError):
            raise ValueError("Invalid managed Codex authentication settings") from None
        if config.get("cli_auth_credentials_store") != "file":
            raise ValueError("Managed Codex accounts require file-backed sign-in")
    return has_credential


def require_account_login(harness: str, home: Path) -> None:
    from omnigent.onboarding.harness_install import ui_login_binary

    if not validate_account_settings(harness, home):
        raise HarnessAccountLoginRequired("Sign in to the selected harness account first")
    slug = harness.removesuffix("-native")
    binary = ui_login_binary(slug)
    if not binary:
        raise ValueError("The sign-in CLI is not available on this host")
    args = ["login", "status"] if slug == "codex" else ["auth", "status"]
    try:
        result = subprocess.run(
            [binary, *args],
            env=account_login_env(harness, home),
            cwd=home,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=10,
            check=False,
        )
        logged_in = result.returncode == 0
        if slug == "claude":
            status = json.loads(result.stdout)
            logged_in = logged_in and isinstance(status, dict) and status.get("loggedIn") is True
    except (OSError, ValueError, subprocess.TimeoutExpired):
        raise HarnessAccountLoginRequired("Could not verify the account sign-in") from None
    if not logged_in:
        raise HarnessAccountLoginRequired("Sign in to the selected harness account first")
