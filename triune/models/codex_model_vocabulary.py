# Modified for Triune.
"""Match Codex model IDs to the CLI's spawn syntax and live picker rows.

Keep this module stdlib-only for hook subprocesses.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from typing import Any

#: A bare gpt id, split into family, major, optional minor, and optional
#: tier — ``gpt-5-6-luna`` → ``("gpt", "5", "6", "luna")``. Codex dots the
#: version only when there is a minor, and keeps the tier hyphenated, so an
#: arm whose tier hangs off a major alone carries no dot at all.
_GPT_ID_RE = re.compile(r"^(gpt|codex)-(\d+)(?:-(\d+))?(?:-([a-z0-9]+))?$")


def bare_model_id(model: str) -> str:
    """Normalize case and the context suffix without discarding the provider namespace."""
    return model.strip().lower().removesuffix("[1m]")


def comparable_model_id(model: str) -> str:
    """Compare dotted and hyphenated versions without changing the model sent to the CLI."""
    provider, separator, name = bare_model_id(model).rpartition("/")
    return provider + separator + re.sub(r"(?<=\d)\.(?=\d)", "-", name)


def codex_spawn_model(model: str) -> str | None:
    """Translate a servable model id into codex's ``spawn_agent`` slug.

    :param model: Servable catalog id, e.g. ``"gpt-5-6-luna"``.
    :returns: The slug codex's spawn tool accepts, e.g.
        ``"gpt-5.6-luna"``, or ``"gpt-6-tier"`` for an arm with no minor;
        ``None`` when the id has no slug in codex's catalog (Kimi), so the
        caller can fall open instead of sending a value the CLI rejects.
    """
    bare = comparable_model_id(model)
    match = _GPT_ID_RE.match(bare)
    if match is None:
        return None
    family, major, minor, tier = match.groups()
    slug = f"{family}-{major}.{minor}" if minor else f"{family}-{major}"
    return f"{slug}-{tier}" if tier else slug


def codex_reachable_model_slug(
    model: str,
    options: Iterable[Mapping[str, Any]],  # type: ignore[explicit-any]  # raw model/list rows
) -> str | None:
    """Translate a routed model id into codex's own spelling, if it serves it.

    Doubles as the reachability check for a routed switch: the live catalog is
    the only authority on what this pane can be moved onto, so "no row names
    it" is the answer, not a reason to send the id anyway.

    :param model: Model id from a routing decision, e.g.
        ``"gpt-5-6-luna"``.
    :param options: Raw ``model/list`` rows, e.g.
        ``[{"id": "gpt-5.6-luna", "model": "gpt-5.6-luna"}]``.
    :returns: The matching row's ``id``, or ``None`` when no row names the
        same model (an empty catalog included).
    """
    if not isinstance(model, str) or not model.strip():
        return None
    target = comparable_model_id(model)
    for option in options:
        if not isinstance(option, Mapping):
            continue
        slug = option.get("id")
        if not isinstance(slug, str) or not slug.strip():
            continue
        # ``model`` is the servable id behind the row when codex reports one
        # separately from its own slug; matching either side keeps the
        # translation working whichever spelling the deployment lists.
        for spelling in (slug, option.get("model")):
            if isinstance(spelling, str) and comparable_model_id(spelling) == target:
                return slug.strip()
    return None
