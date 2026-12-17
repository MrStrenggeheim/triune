#!/usr/bin/env python3
"""Verify the MASTER.md migration and its compatibility index against the Git baseline."""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MASTER = "design-system/triune/MASTER.md"
MANIFEST = "design-system/triune/holz-migration.json"
BASELINE = "d4ab14b24172cce5236dc3e74bbc03efb5a80559"
SOURCE_URL = f"https://github.com/MrStrenggeheim/triune/blob/{BASELINE}/{MASTER}"
HEADING = re.compile(r"^#{1,6} .+$", re.MULTILINE)


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def verify_approval(record: dict, original: str) -> None:
    record_id = record["id"]
    hashes = re.findall(r"`([a-f0-9]{64})`", original)
    require(record.get("evidenceSha256", []) == hashes, f"{record_id}: evidence digests differ")
    if record.get("action") != "adopt":
        return
    require(record["type"] == "decision", f"{record_id}: approval must be a decision")
    dates = re.findall(r"\b\d{4}-\d{2}-\d{2}\b", original)
    require(dates == [record["createdAt"]], f"{record_id}: approval date differs")
    row = re.search(r"^\| (.+?, \d{4}-\d{2}-\d{2}) \| (.+?) \| (.+?) \|$", original, re.M)
    if row:
        _, scope, reference = row.groups()
        require(record["scope"] == scope, f"{record_id}: approved scope differs")
        require(record["reference"] == reference, f"{record_id}: approval reference differs")


def verify(read: Callable[[str], bytes], before_cutover: bool = False) -> str:
    manifest = json.loads(read(MANIFEST))
    require(manifest["format"] == 1, "Unsupported manifest format")
    baseline_object = f"{BASELINE}:{MASTER}"
    baseline = git("show", baseline_object)
    lines = baseline.splitlines(keepends=True)
    require(
        manifest["source"]
        == {
            "path": MASTER,
            "commit": BASELINE,
            "blob": git("rev-parse", baseline_object).decode().strip(),
            "sha256": sha256(baseline),
            "bytes": len(baseline),
            "lines": len(lines),
        },
        "Manifest source metadata differs from the Git baseline",
    )

    entries = manifest["records"]
    record_ids = {entry["id"] for entry in entries}
    require(len(record_ids) == len(entries), "Duplicate record IDs in manifest")
    next_line = 1
    recovered = bytearray()
    section = ""
    for entry in entries:
        record_id = entry["id"]
        require(re.fullmatch(r"triune-[a-z0-9-]+", record_id) is not None, f"Bad ID: {record_id}")
        path = f".holz/records/{record_id}.json"
        require(entry["path"] == path, f"{record_id}: record path differs")
        start, end = entry["lines"]
        require(
            start == next_line and start <= end <= len(lines), f"{record_id}: invalid coverage"
        )
        original = b"".join(lines[start - 1 : end])
        record = json.loads(read(path))
        for field in ("id", "status", "type"):
            require(record[field] == entry[field], f"{record_id}: {field} differs from manifest")

        anchors = f"L{start}" if start == end else f"L{start}-L{end}"
        require(record["source"] == f"{SOURCE_URL}#{anchors}", f"{record_id}: provenance differs")
        text_field = entry.get("textField", "body")
        require(text_field in {"body", "sourceText"}, f"{record_id}: invalid text field")
        if record["status"] == "historical":
            require(text_field == "sourceText", f"{record_id}: historical text must be archived")
        elif text_field == "sourceText":
            require(
                bool(record.get("body", "").strip()),
                f"{record_id}: archived source requires current guidance",
            )
        saved = record[text_field].encode("utf-8")
        require(saved == original, f"{record_id}: source bytes differ on lines {start}–{end}")
        require(sha256(saved) == entry["sha256"], f"{record_id}: range digest differs")
        text = original.decode("utf-8")
        verify_approval(record, text)
        headings = HEADING.findall(text)
        if headings:
            section = headings[-1].split(" ", 1)[1]
        require(entry["section"] == section, f"{record_id}: section label differs")
        recovered.extend(saved)
        next_line = end + 1

    require(
        next_line == len(lines) + 1 and recovered == baseline, "Incomplete byte reconstruction"
    )
    master = read(MASTER)
    if before_cutover:
        require(master == baseline, "Working MASTER.md changed after the migration baseline")
    else:
        pointer = master.decode("utf-8")
        headings = HEADING.findall(baseline.decode("utf-8"))
        require(HEADING.findall(pointer) == headings, "Compatibility heading or anchor changed")
        links = re.findall(r"\]\(\.\./\.\./(\.holz/records/triune-[a-z0-9-]+\.json)\)", pointer)
        require(links == [entry["path"] for entry in entries], "Compatibility record links differ")

    return (
        f"Verified {len(entries)} records, {len(lines)} lines and {len(baseline)} bytes "
        f"against {BASELINE[:9]}. SHA-256 {sha256(recovered)}."
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--records-ref", metavar="REV", help="Verify a committed snapshot")
    source.add_argument("--before-cutover", action="store_true", help="Verify before cutover")
    args = parser.parse_args()

    def read(path: str) -> bytes:
        if args.records_ref:
            return git("show", f"{args.records_ref}:{path}")
        return (ROOT / path).read_bytes()

    try:
        print(verify(read, args.before_cutover))
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        print(f"Migration verification failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
