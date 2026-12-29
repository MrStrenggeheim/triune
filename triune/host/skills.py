# Modified for Triune.
"""Host-owned menu discovery for directories and session agent bundles."""

from __future__ import annotations

import logging
import os
import tempfile
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from pathlib import Path

import httpx

from triune.harness_aliases import canonicalize_harness
from triune.host.frames import HostSkillsFrame
from triune.spec import load
from triune.spec.codex_plugin_skills import refresh_codex_plugin_skills
from triune.spec.skill_sources import (
    MenuSkillSources,
    resolve_menu_skill_sources,
    skill_source_context_from_env,
)
from triune.spec.types import AgentSpec, SkillSpec

SKILLS_CACHE_TTL_SECONDS = 60.0
_MAX_CACHED_CATALOGS = 128
_MAX_PLUGIN_REFRESHES = 4
_PLUGIN_MAX_AGE_SECONDS = 300.0
_PLUGIN_RETRY_SECONDS = 30.0

_log = logging.getLogger(__name__)
_CatalogKey = tuple[str | tuple[str, ...] | None, ...]
_FileStamp = tuple[int, int, int, int]


@dataclass(frozen=True)
class SkillCatalog:
    skills: list[dict[str, str]]
    plugins_pending: bool


@dataclass(frozen=True)
class _PluginCatalog:
    revision: tuple[_FileStamp | None, ...]
    retry_at: float
    expires_at: float = 0.0
    entries: tuple[tuple[SkillSpec, dict[Path, _FileStamp]], ...] = ()


def _file_stamp(path: Path) -> _FileStamp | None:
    try:
        info = path.stat()
    except OSError:
        return None
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns


def _plugin_revision(home: Path, root: Path) -> tuple[_FileStamp | None, ...]:
    # Codex can apply configuration at each workspace ancestor.
    paths = [home / "config.toml", home / "plugins" / "cache"]
    paths.extend(directory / ".codex" / "config.toml" for directory in (root, *root.parents))
    return tuple(map(_file_stamp, paths))


def _subagent_bundle(spec: AgentSpec, directory: Path, name: str) -> tuple[AgentSpec, Path]:
    """Find a child's actual bundle directory, including nested sub-agents."""
    if spec.name == name:
        return spec, directory
    for child in spec.sub_agents:
        segment = child.source_rel_dir
        if not segment or segment in (".", "..") or Path(segment).parts != (segment,):
            continue
        try:
            return _subagent_bundle(child, directory / "agents" / segment, name)
        except LookupError:
            continue
    raise LookupError(f"Sub-agent {name!r} is absent from the session bundle")


class HostSkillDiscovery:
    """Serve local menus and refresh each scoped Codex plugin catalog in the background."""

    def __init__(self, fetch_bundle: Callable[[HostSkillsFrame], httpx.Response]) -> None:
        self._fetch_bundle = fetch_bundle
        self._lock = threading.Lock()
        self._local: OrderedDict[_CatalogKey, tuple[float, MenuSkillSources]] = OrderedDict()
        self._plugins: OrderedDict[_CatalogKey, _PluginCatalog] = OrderedDict()
        self._refreshing: set[_CatalogKey] = set()
        self._workers = ThreadPoolExecutor(
            max_workers=_MAX_PLUGIN_REFRESHES, thread_name_prefix="host-plugin-skills"
        )

    def discover(self, frame: HostSkillsFrame, root: Path) -> SkillCatalog:
        """Return metadata for the exact launch target or effective session bundle."""
        key = (
            str(root),
            frame.harness,
            frame.session_id,
            frame.agent_id,
            frame.agent_version,
            frame.sub_agent_name,
            tuple(frame.skills_filter)
            if isinstance(frame.skills_filter, list)
            else frame.skills_filter,
            str(Path.home()),
            os.environ.get("CODEX_HOME"),
            os.environ.get("CLAUDE_CONFIG_DIR"),
        )
        with self._lock:
            cached = self._local.get(key)
            if cached is not None and cached[0] > time.monotonic():
                self._local.move_to_end(key)
            else:
                cached = None
        if cached is None:
            sources = self._discover_local(frame, root)
            with self._lock:
                self._local[key] = (time.monotonic() + SKILLS_CACHE_TTL_SECONDS, sources)
                self._local.move_to_end(key)
                if len(self._local) > _MAX_CACHED_CATALOGS:
                    self._local.popitem(last=False)
        else:
            sources = cached[1]

        plugins, pending = self._discover_plugins(key, sources, root)
        return SkillCatalog(
            skills=[
                {"name": skill.name, "description": skill.description}
                | ({"display_name": skill.display_name} if skill.display_name else {})
                for skill in sources.resolve(plugins)
            ],
            plugins_pending=pending,
        )

    def _discover_local(self, frame: HostSkillsFrame, root: Path) -> MenuSkillSources:
        if frame.session_id is None:
            ctx = skill_source_context_from_env(
                roots=(root,), harness=frame.harness, skills_filter=frame.skills_filter
            )
            return resolve_menu_skill_sources(ctx, frame.harness)

        response = self._fetch_bundle(frame)
        response.raise_for_status()
        if (
            response.headers.get("X-Agent-Id") != frame.agent_id
            or response.headers.get("X-Agent-Version") != frame.agent_version
        ):
            raise ValueError("The session's agent changed during discovery; retry")

        with tempfile.TemporaryDirectory(prefix="host-skill-bundle-") as tmp:
            directory = Path(tmp)
            spec = load(
                response.content,
                dest=directory,
                expand_env=response.headers.get("X-Agent-Session-Scoped") == "false",
                prune_invalid_sub_agents=True,
            )
            if frame.sub_agent_name:
                spec, directory = _subagent_bundle(spec, directory, frame.sub_agent_name)
            harness = canonicalize_harness(spec.executor.harness_kind)
            ctx = skill_source_context_from_env(
                roots=(root, directory),
                harness=harness,
                skills_filter=spec.skills_filter,
                bundle_dir=directory,
            )
            return resolve_menu_skill_sources(ctx, harness, spec.skills)

    def _discover_plugins(
        self, key: _CatalogKey, sources: MenuSkillSources, root: Path
    ) -> tuple[list[SkillSpec], bool]:
        home = sources.codex_home
        if home is None or not (home / "plugins" / "cache").is_dir():
            return [], False
        skills_filter = sources.skills_filter
        key += (
            str(home),
            tuple(skills_filter) if isinstance(skills_filter, list) else skills_filter,
        )
        revision = _plugin_revision(home, root)
        now = time.monotonic()
        with self._lock:
            cached = self._plugins.get(key)
            if cached is not None:
                self._plugins.move_to_end(key)
        plugins = []
        if cached is not None and cached.revision == revision and now < cached.expires_at:
            for skill, stamps in cached.entries:
                if all(_file_stamp(path) == stamp for path, stamp in stamps.items()):
                    plugins.append(skill)

        with self._lock:
            if key in self._refreshing:
                return plugins, True
            latest = self._plugins.get(key)
            due = latest is None or latest.revision != revision or now >= latest.retry_at
            if not due:
                # A newer refresh may have published after this request read the cache.
                return plugins, latest is not cached
            if len(self._refreshing) >= _MAX_PLUGIN_REFRESHES:
                return plugins, True
            self._refreshing.add(key)
            self._workers.submit(self._refresh_plugins, key, home, root, skills_filter, revision)
        return plugins, True

    def _refresh_plugins(
        self,
        key: _CatalogKey,
        home: Path,
        root: Path,
        skills_filter: str | list[str],
        revision: tuple[_FileStamp | None, ...],
    ) -> None:
        catalog = None
        try:
            skills = refresh_codex_plugin_skills(home, skills_filter, cwd=root)
            if skills is not None:
                entries = []
                cache = (home / "plugins" / "cache").resolve()
                for skill in skills:
                    if skill.skill_dir is not None:
                        path = skill.skill_dir / "SKILL.md"
                        resolved = path.resolve()
                        if not resolved.is_relative_to(cache):
                            continue
                        parts = resolved.relative_to(cache).parts
                        if len(parts) < 4:
                            continue
                        version_parent = cache.joinpath(*parts[:2])
                        file_stamp, version_stamp = _file_stamp(path), _file_stamp(version_parent)
                        if file_stamp is not None and version_stamp is not None:
                            entries.append(
                                (
                                    replace(skill, content=""),
                                    {path: file_stamp, version_parent: version_stamp},
                                )
                            )
                if _plugin_revision(home, root) == revision:
                    now = time.monotonic()
                    catalog = _PluginCatalog(
                        revision,
                        now + SKILLS_CACHE_TTL_SECONDS,
                        now + _PLUGIN_MAX_AGE_SECONDS,
                        tuple(entries),
                    )
        except Exception:  # noqa: BLE001 — errors in detached work must be logged.
            _log.exception("Could not refresh Codex plugin skills")
        finally:
            with self._lock:
                if catalog is None:
                    previous = self._plugins.get(key)
                    now = time.monotonic()
                    if (
                        previous is None
                        or previous.revision != revision
                        or now >= previous.expires_at
                    ):
                        previous = _PluginCatalog(revision, now)
                    catalog = replace(previous, retry_at=now + _PLUGIN_RETRY_SECONDS)
                self._plugins[key] = catalog
                self._plugins.move_to_end(key)
                if len(self._plugins) > _MAX_CACHED_CATALOGS:
                    self._plugins.popitem(last=False)
                self._refreshing.remove(key)
