"""Modified for Triune: preserve the SDKs' Apache license in built packages."""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
LEGAL_FILES = ("LICENSE", "NOTICE")
PACKAGE_DIRS = {
    "triune-client": Path("sdks/python-client"),
    "triune-ui-sdk": Path("sdks/ui"),
    "triune-slack": Path("integrations/slack"),
}


@contextmanager
def staged_package(package_dir: Path) -> Iterator[Path]:
    """Stage a package beside its source with its own license and notices."""
    source = (REPO_ROOT / package_dir).resolve()
    with tempfile.TemporaryDirectory(prefix=f".{source.name}-build-", dir=source.parent) as tmp:
        staged = Path(tmp)
        shutil.copytree(
            source,
            staged,
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(".venv", "__pycache__", ".pytest_cache", "dist"),
        )
        for filename in LEGAL_FILES:
            if not (staged / filename).is_file():
                raise FileNotFoundError(source / filename)
        yield staged


def build_packages(package_names: Sequence[str], out_dir: Path, *, wheel_only: bool) -> None:
    """Build selected packages from temporary, self-contained source trees."""
    output = out_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    for package_name in package_names:
        with staged_package(PACKAGE_DIRS[package_name]) as staged:
            command = [sys.executable, "-m", "build", "--outdir", str(output)]
            # Share uv's build dependency cache and respect UV_OFFLINE.
            if shutil.which("uv"):
                command.extend(["--installer", "uv"])
            if wheel_only:
                command.append("--wheel")
            command.append(str(staged))
            subprocess.run(command, cwd=REPO_ROOT, check=True)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse command-line arguments."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", nargs="+", choices=PACKAGE_DIRS)
    parser.add_argument("--out-dir", type=Path, default=Path("dist"))
    parser.add_argument("--wheel", action="store_true", help="Build wheels without sdists")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> None:
    """Build the requested standalone packages."""
    args = parse_args(argv)
    build_packages(args.package, args.out_dir, wheel_only=args.wheel)


if __name__ == "__main__":
    main()
