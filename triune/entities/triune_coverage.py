# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bind snapshot coverage to deliveries in one conversation."""

from __future__ import annotations

import re
import uuid
from collections.abc import Mapping
from typing import Any

COVERAGE = "triune_item_coverage"


def sources(row: dict[str, Any]) -> list[str]:
    values = row.get("forwarded_source_ids", [])
    if not isinstance(values, list) or any(
        not isinstance(value, str)
        or not 1 <= len(value) <= 256
        or value.strip() != value
        or "\0" in value
        for value in values
    ):
        raise ValueError("Invalid snapshot provenance")
    return values


def bind_snapshot(session_id: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Bind new deliveries on append. Never trust item IDs supplied by an event."""
    output = []
    for row in rows:
        if COVERAGE in row:
            raise ValueError("Reserved snapshot coverage")
        if "forwarded_source_ids" in row:
            ids = [
                uuid.uuid5(uuid.NAMESPACE_URL, f"triune-external-item:{session_id}:{source}").hex
                for source in sources(row)
            ]
            row = {**row, COVERAGE: {"session": session_id, "ids": ids}}
        output.append(row)
    covered_ids(session_id, output)
    return output


def covered_ids(session_id: str, rows: list[dict[str, Any]]) -> set[str]:
    """Only committed coverage can exclude a delivery from the replay tail."""
    covered: set[str] = set()
    seen_sources: set[str] = set()
    for row in rows:
        if "forwarded_source_ids" not in row and COVERAGE not in row:
            continue
        evidence = row.get(COVERAGE)
        if not isinstance(evidence, dict) or evidence.get("session") != session_id:
            raise ValueError("Unbound or foreign snapshot coverage")
        ids = evidence.get("ids")
        if "forwarded_source_ids" not in row or not isinstance(ids, list):
            raise ValueError("Incomplete snapshot coverage")
        provenance = sources(row)
        if len(ids) != len(provenance):
            raise ValueError("Incomplete snapshot coverage")
        for source, item in zip(provenance, ids, strict=True):
            if (
                not isinstance(item, str)
                or not re.fullmatch("[0-9a-f]{32}", item)
                or item in covered
                or source in seen_sources
            ):
                raise ValueError("Ambiguous snapshot coverage")
            covered.add(item)
            seen_sources.add(source)
    return covered


def fork_snapshot(
    parent_id: str,
    child_id: str,
    rows: list[dict[str, Any]],
    copied_item_ids: Mapping[str, str],
) -> list[dict[str, Any]]:
    """Keep the saved context, but cover only deliveries in the copied transcript."""
    covered_ids(parent_id, rows)
    output = []
    for row in rows:
        if COVERAGE not in row:
            output.append(row)
            continue
        # A delivery can arrive after the marker, even after the fork cutoff.
        copied_sources = []
        copied_ids = []
        for source, item_id in zip(row["forwarded_source_ids"], row[COVERAGE]["ids"], strict=True):
            if item_id in copied_item_ids:
                copied_sources.append(source)
                copied_ids.append(copied_item_ids[item_id])
        output.append(
            {
                **row,
                "forwarded_source_ids": copied_sources,
                COVERAGE: {"session": child_id, "ids": copied_ids},
            }
        )
    covered_ids(child_id, output)
    return output


def project_snapshot(
    session_id: str, rows: list[dict[str, Any]]
) -> tuple[set[str], list[dict[str, Any]]]:
    """Keep provenance in the store and out of the model projection."""
    covered = covered_ids(session_id, rows)
    projected = [
        {key: value for key, value in row.items() if key not in (COVERAGE, "forwarded_source_ids")}
        for row in rows
    ]
    return covered, projected
