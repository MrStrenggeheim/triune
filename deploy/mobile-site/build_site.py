# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Build the static Triune companion pages into a new local directory."""

import argparse
import re
import shutil
from html import escape
from pathlib import Path
from string import Template

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PAGES = {"privacy": "Privacy", "support": "Support", "deletion": "Deletion"}
PREVIEW = {
    "publisher": "[publisher pending]",
    "support_email": "[support address pending]",
    "privacy_email": "[privacy address pending]",
    "report_retention": "Report retention is undecided.",
    "report_response": "Review and response targets are undecided.",
    "mail_retention": "Email retention is undecided.",
}


def public_text(value: str) -> str:
    value = value.strip()
    if (
        not value.isprintable()
        or len(value) < 2
        or re.search(
            r"\b(tbd|todo|pending|unknown|undecided|placeholder|preview|example|sample|test|unconfirmed)\b",
            value,
            re.I,
        )
    ):
        raise argparse.ArgumentTypeError("Supply approved public text without placeholders")
    return escape(value)


def mailbox(value: str) -> str:
    address = public_text(value)
    if not re.fullmatch(
        r"[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*@"
        r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}",
        address,
    ) or address.lower().endswith((".invalid", ".localhost", ".local")):
        raise argparse.ArgumentTypeError("Supply a public address for private correspondence")
    return f'<a href="mailto:{address}">{address}</a>'


def _build(output: Path, release: dict[str, str] | None) -> None:
    shell = Template((HERE / "page.html").read_text(encoding="utf-8"))
    fields = PREVIEW if release is None else release
    site = output / "triune"
    output.mkdir(parents=True, exist_ok=False)
    site.mkdir()
    for source in (
        HERE / "style.css",
        ROOT / "web/src/assets/triune-logo.svg",
        ROOT / "NOTICE",
        ROOT / "LICENSES/Apache-2.0.txt",
        ROOT / "LICENSES/PolyForm-Noncommercial-1.0.0.txt",
    ):
        shutil.copyfile(source, site / ("NOTICE.txt" if source.name == "NOTICE" else source.name))
    for slug, title in PAGES.items():
        links = []
        for path, label in PAGES.items():
            active = ' aria-current="page"' if path == slug else ""
            links.append(f'<a href="/triune/{path}/"{active}>{label}</a>')
        content = Template((HERE / f"{slug}.html").read_text(encoding="utf-8"))
        html = shell.substitute(
            title=title,
            navigation="\n".join(links),
            robots='<meta name="robots" content="noindex">' if release is None else "",
            banner=(
                '<p class="preview"><strong>Preview only</strong> · Unpublished draft</p>'
                if release is None
                else ""
            ),
            publisher=fields["publisher"],
            content=content.substitute(fields),
        )
        (site / slug).mkdir()
        (site / slug / "index.html").write_text(html, encoding="utf-8")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    preview = modes.add_parser("preview", help="Unpublished draft without contact links")
    release = modes.add_parser("release", help="Only approved, public information")
    for mode in (preview, release):
        mode.add_argument("output", type=Path, help="New directory for a local web root")
    for key in PREVIEW:
        release.add_argument(
            "--" + key.replace("_", "-"),
            required=True,
            type=mailbox if key.endswith("_email") else public_text,
        )
    args = parser.parse_args(argv)
    fields = {key: vars(args)[key] for key in PREVIEW} if args.mode == "release" else None
    if args.output.exists():
        parser.error("Choose a new output directory")
    _build(args.output, fields)


if __name__ == "__main__":
    main()
