#!/usr/bin/env python3
"""SMASH (Subscription Manager And Stream Handler) - backend task script.

This script runs as an external Stash plugin task (``interface: raw``). Stash
spawns it with ``python3`` (Python 3 + ``requests`` on the Stash host) and,
when triggered
from the UI, pipes a JSON payload to stdin containing the server connection
details and task arguments. It can also be run manually, e.g.::

    docker compose exec stash python3 \\
        /root/.stash/plugins/smash/smash.py \\
        --mode status

Modes
-----
sync      Import/update metadata-only scenes from StashDB for every enabled
          subscription and keep the subscription tags in sync.
covers    Fetch the cover images missing from imported (metadata-only)
          scenes in a separate, resumable pass. The sync itself writes no
          covers; this task finds scenes without one and downloads them from
          StashDB, staying inside the same requests/min budget. The sync
          queues this task automatically after it finishes, unless the
          "Fetch covers after each sync" setting is off.
reconcile Only reconcile the subscription tags (no StashDB import): the
          Subscribed tag, per-account "Sub: <name>" tags, the Missing tag
          (subscribed scenes without a local file) and the Locked tag
          (stream-only scenes of expired accounts).
rewrite   Re-apply the "Stream URL rewrites (JSON)" rules to already-imported
          scenes: the stored URL list of every covered scene is re-ranked
          with the current rules (and the via-member routing), so scenes
          imported before a rule was added start opening the new link. Only
          scenes whose list changes are patched; no StashDB calls.
export    Compute downloaded-vs-subscribed coverage per account/studio
          (plus each target's StashDB catalog size) and write the
          missing-scene list to the configured export directory
          (smash_missing.json / .csv / .txt), plus the Known missing
          links studio-outreach files (smash_known_missing_links.*).
          No library changes.
status    Resolve the configured subscriptions against the local database and
          print studio ids and scene counts without changing anything.
probe     Answer one worth-it stats lookup for the SMASH page ("Worth it?"
          buttons): a studio/network's StashDB catalog size, scenes released
          in the last 30 days, the latest release date and - when the page
          asks for it - scenes released since a given date. The page queues
          this task because the browser cannot reach StashDB (Stash's CSP
          blocks external connections); the result is cached in the
          stashdb_stats plugin setting for the page to pick up. No library
          changes.
links     Validate a small manual batch of each scene's actual watch link
          (normally the member-area URL; cached and paced, no credentials or
          cookies and no StashDB calls) for stream-only subscribed scenes.
          Only a clear 404/410 marks a link dead and adds the configurable
          "Dead link" tag; archive/metadata links are skipped, login walls
          stay unverified, and 429/503 hosts are cooled down.
cleanup_missing
          Optional cleanup for scenes already imported with StashDB's
          "Missing or Removed" tag: delete fileless matches, keep scenes
          with local files, and save the affected list with StashDB links.
          No StashDB calls; the sync already skips these scenes on import.

Logging follows the Stash plugin protocol: messages are written to stderr
prefixed with SOH + level character + STX (see ``pkg/plugin/common/log`` in
the Stash source). The final machine-readable result is printed to stdout as
JSON: {"output": "...", "error": "..."} - the raw plugin interface consumes it.
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import ipaddress
import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple
from urllib.parse import parse_qsl, quote, urlencode, urljoin, urlparse, urlunparse

try:
    import requests
except Exception as exc:  # pragma: no cover - only hit on broken installs
    sys.stderr.write(
        "[smash] fatal: the 'requests' module is missing "
        f"({exc}). Install it with 'pip3 install requests', or rebuild your "
        "Stash image with Python 3 + requests.\n"
    )
    raise SystemExit(2)


PLUGIN_ID = "smash"
PLUGIN_PAGE = "/subscriptions"
DEFAULT_STASH_URL = "http://localhost:9999/graphql"
DEFAULT_STASHDB_ENDPOINT = "https://stashdb.org/graphql"
USER_AGENT = "stash-smash/1.0"

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SESSION_TIMEOUT = 60

DEFAULT_REMIND_DAYS = 14

# Covers pass tuning (task mode "covers").
# Below this many missing covers, resolving each scene with findScene(id) is
# the cheapest strategy; above it, walking the subscribed targets' catalogs
# (100 scenes per request) usually resolves everything in a few requests.
COVERS_FINDSCENE_LIMIT = 100
# Image downloads share the StashDB request budget with the resolution
# queries. A slightly wider gap than the configured 60/rpm keeps the task a
# little under the limit even with timer jitter (~57/min at the default).
COVERS_IMAGE_MIN_INTERVAL = 1.05
COVERS_TIMEOUT = 25
COVERS_MAX_IMAGE_BYTES = 10 * 1024 * 1024
COVERS_PROGRESS_EVERY = 25
# Progress/report settings written by the covers pass (the UI shows the last
# pending count; the sweep itself needs no queue).
COVERS_REPORT_SETTING = "covers_report"
# Plugin task queued by the sync when the covers pass should run right after
# it (must match the task name in smash.yml).
COVERS_TASK_NAME = "Fetch Cover Images"
# Performer photos pass ("Fetch Performer Images" task).
PERFORMERS_REPORT_SETTING = "performer_images_report"
PERFORMERS_TASK_NAME = "Fetch Performer Images"
# One StashDB lookup per performer - log progress in batches.
PERFORMERS_PROGRESS_EVERY = 25
# Studio logo pass ("Fetch Studio Images" task) - the same covered-studios
# backfill every sync/reconcile runs, exposed as a task of its own.
STUDIOS_TASK_NAME = "Fetch Studio Images"
# Safety cap on the StashDB page walks the covers pass uses to resolve a
# large missing set; beyond this the rest is resolved one by one.
COVERS_WALK_PAGE_CAP = 300

# Worth-it stats probe ("Check Worth-It Stats" task). Stash's CSP blocks the
# plugin page from calling StashDB from the browser, so the page's "Worth
# it?" buttons queue this task and poll the stashdb_stats setting for the
# result (entries keyed "<box id>|<studio|network>|<since or empty>").
PROBE_SETTING = "stashdb_stats"
PROBE_ENTRY_VERSION = 2  # bumped when catalog filtering changes (invalidates old cache entries)
PROBE_MAX_AGE_SECONDS = 30 * 24 * 3600  # prune cached entries after 30 days
PROBE_MAX_ENTRIES = 200  # cap on the cache; newest entries win
# Scenes released in the last N days - the "release pace" number.
PROBE_RECENT_DAYS = 30
# Era buckets for the "coverage by decade" line (bounded at 2000/2010/2020;
# anything older lands in "pre-2000"). The probe only fetches the cumulative
# counts at these boundaries and derives the buckets by subtraction.
ERA_TIERS = (
    ("s2000", "2000s", "2000-01-01"),
    ("s2010", "2010s", "2010-01-01"),
    ("s2020", "2020s", "2020-01-01"),
)

# Hosts that serve scene *metadata* rather than the scene itself. When a
# scene has several URLs, these are pushed to the end so the watch button
# opens the actual studio page.
METADATA_URL_HOSTS = ("theporndb.net", "data18.com", "iafd.com")

# StashDB's editorial "this scene is gone" tag. StashDB defines it as "Scene
# is no longer available from its original studio, or its original studio no
# longer exists." The aliases are the tag's StashDB aliases; only the StashDB
# side matches them (the local SMASH "Missing" tag is a different thing).
MISSING_REMOVED_TAG_NAME = "Missing or Removed"
MISSING_REMOVED_REPORT_SETTING = "missing_removed_report"
MISSING_REMOVED_CLEANUP_REPORT_SETTING = "missing_removed_cleanup_report"
MISSING_REMOVED_CLEANUP_TASK_NAME = "Clean Up Missing or Removed"
STASHDB_MISSING_REMOVED_TAG_NAMES = frozenset(
    {
        "missing or removed",
        "missing/removed",
        "missing",
        "removed",
        "deleted",
        "unavailable",
        "nuked",
        "purged",
        "n/a",
        "不可用",
        "丢失",
        "丢失或删除",
        "已删除",
        "已移除",
    }
)
LOCAL_MISSING_REMOVED_TAG_NAMES = frozenset({"missing or removed", "missing/removed"})

# Performer field mapping helpers (StashDB performer records -> Stash fields).
# --------------------------------------------------------------------------
# Logging (Stash raw plugin protocol)
# --------------------------------------------------------------------------

_SOH = "\x01"
_STX = "\x02"

_LEVELS = {"t": 0, "d": 1, "i": 2, "w": 3, "e": 4}
_MIN_LEVEL = _LEVELS["i"]


def set_log_level(level: str) -> None:
    global _MIN_LEVEL
    _MIN_LEVEL = _LEVELS.get(level, _LEVELS["i"])


def _emit(level: str, message: str) -> None:
    if _LEVELS.get(level, 2) < _MIN_LEVEL:
        return
    sys.stderr.write(f"{_SOH}{level}{_STX}{message}\n")
    sys.stderr.flush()


def log_trace(message: str) -> None:
    _emit("t", message)


def log_debug(message: str) -> None:
    _emit("d", message)


def log_info(message: str) -> None:
    _emit("i", message)


def log_warning(message: str) -> None:
    _emit("w", message)


def log_error(message: str) -> None:
    _emit("e", message)


def log_progress(value: float) -> None:
    clamped = max(0.0, min(1.0, float(value)))
    sys.stderr.write(f"{_SOH}p{_STX}{clamped:.4f}\n")
    sys.stderr.flush()


# --------------------------------------------------------------------------
# Scene URL selection helpers (stream_url_rewrites)
# --------------------------------------------------------------------------


def _host_of(url: str) -> str:
    try:
        return (urlparse(url).netloc or "").lower()
    except ValueError:
        return ""


def _host_matches(host: str, candidates: Iterable[str]) -> bool:
    bare = host[4:] if host.startswith("www.") else host
    for candidate in candidates:
        candidate = (candidate or "").lower()
        candidate_bare = candidate[4:] if candidate.startswith("www.") else candidate
        if candidate_bare and (bare == candidate_bare or bare.endswith("." + candidate_bare)):
            return True
    return False


def _rewrite_rule_matches(host: str, match: str) -> bool:
    """Does a stream_url_rewrites rule match a URL host?

    ``match`` is a host substring; the leading ``www.`` is optional on both
    sides, so a rule written as ``www.example.com`` also matches
    ``example.com`` (and vice versa) without editing the rule.
    """
    if not match:
        return False
    if match in host:
        return True
    if match.startswith("www."):
        return match[4:] in host
    if host.startswith("www."):
        return match in host[4:]
    return False


def apply_url_rewrites(url: str, rules: Sequence[Dict[str, Any]]) -> Optional[str]:
    """Return the rewritten URL for the first matching rule, otherwise None."""
    host = _host_of(url)
    if not host:
        return None
    for rule in rules:
        match = str(rule.get("match") or "").strip().lower()
        if not _rewrite_rule_matches(host, match):
            continue
        target = rule.get("target")
        if isinstance(target, str) and target.strip():
            return target.strip()

        parsed = urlparse(url)
        changes: Dict[str, Any] = {}
        set_host = rule.get("set_host")
        if isinstance(set_host, str) and set_host.strip():
            changes["netloc"] = set_host.strip()
        path = parsed.path
        for replacement in rule.get("path_replace") or []:
            if isinstance(replacement, (list, tuple)) and len(replacement) == 2:
                path = path.replace(str(replacement[0]), str(replacement[1]))
        query = dict(parse_qsl(parsed.query, keep_blank_values=True))
        for key, value in (rule.get("add_query") or {}).items():
            query[str(key)] = str(value)
        changes["path"] = path
        changes["query"] = urlencode(query)
        rewritten = urlunparse(parsed._replace(**changes))
        return rewritten if rewritten and rewritten != url else None
    return None


def parse_url_rewrites(raw: Any) -> List[Dict[str, Any]]:
    """Parse the `stream_url_rewrites` plugin setting (JSON string or list)."""
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except ValueError:
            log_warning("stream_url_rewrites is not valid JSON; ignoring it")
            return []
    if not isinstance(raw, list):
        return []
    return [
        entry
        for entry in raw
        if isinstance(entry, dict) and str(entry.get("match") or "").strip()
    ]


def scene_has_missing_removed_tag(scene: Dict[str, Any], local: bool = False) -> bool:
    """Whether a scene carries StashDB's Missing or Removed tag.

    ``local=True`` matches only the canonical local tag names so SMASH's own
    ``Missing`` download tag can never be mistaken for the StashDB one.
    """
    names = LOCAL_MISSING_REMOVED_TAG_NAMES if local else STASHDB_MISSING_REMOVED_TAG_NAMES
    for tag in scene.get("tags") or []:
        if not isinstance(tag, dict):
            continue
        if str(tag.get("name") or "").strip().casefold() in names:
            return True
    return False


def parse_blocked_tags(raw: Any) -> List[Dict[str, str]]:
    """Parse the `blocked_tags` plugin setting (JSON string or list).

    Entries are ``{"id": ..., "name": ...}`` dicts as written by the
    "Blocked tags" panel, or plain strings (name only). The sync matches
    StashDB scene tags by name; the tag reconcile resolves the names to
    local tags for the cleanup. Names are deduplicated case-insensitively.
    """
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except ValueError:
            log_warning("blocked_tags is not valid JSON; ignoring it")
            return []
    if not isinstance(raw, list):
        return []
    blocked: List[Dict[str, str]] = []
    seen: Set[str] = set()
    for entry in raw:
        if isinstance(entry, str):
            entry_id = ""
            name = entry.strip()
        elif isinstance(entry, dict):
            entry_id = str(entry.get("id") or "").strip()
            name = str(entry.get("name") or "").strip()
        else:
            continue
        if not name or name.casefold() in seen:
            continue
        seen.add(name.casefold())
        blocked.append({"id": entry_id, "name": name})
    return blocked


def rank_scene_urls(
    urls: Sequence[str],
    studio_urls: Sequence[str],
    rules: Sequence[Dict[str, Any]],
    member_host: Optional[str] = None,
) -> List[str]:
    """Order a scene's URLs for the external launcher.

    Rewritten URLs (stream_url_rewrites) rank first, then URLs hosted on the
    scene's own studio domain, then any other URL; metadata aggregator URLs
    (theporndb/data18/iafd) rank last. The first URL is what the "Stream
    on ..." badge and the scene-page watch button open.

    When ``member_host`` is set (an account with a member-area host whose
    entry is flagged "via member"), URLs on the studio's own domains are
    also rewritten to that host - so the watch link opens the member area
    of the bundle the site is included in. The original URL stays in the
    list below it as an alternate.
    """
    studio_hosts = [host for host in (_host_of(u) for u in studio_urls) if host]
    member = (member_host or "").strip() or None
    member_bare = member.lower()[4:] if member and member.lower().startswith("www.") else (member.lower() if member else None)
    scores: Dict[str, int] = {}
    order: List[str] = []

    def remember(url: str, score: int) -> None:
        if not url:
            return
        if url not in scores:
            scores[url] = score
            order.append(url)
        else:
            scores[url] = max(scores[url], score)

    for raw_url in urls:
        if not isinstance(raw_url, str) or not raw_url.strip():
            continue
        url = raw_url.strip()
        rewritten = apply_url_rewrites(url, rules)
        if rewritten and rewritten != url:
            remember(rewritten, 100)
        host = _host_of(url)
        if member and host and _host_matches(host, studio_hosts):
            if not (host == member_bare or host.endswith("." + member_bare)):
                member_url = urlunparse(urlparse(url)._replace(netloc=member))
                remember(member_url, 100)
        if _host_matches(host, studio_hosts):
            score = 50
        elif _host_matches(host, METADATA_URL_HOSTS):
            score = 0
        else:
            score = 20
        remember(url, score)

    return sorted(order, key=lambda item: -scores[item])


# --------------------------------------------------------------------------
# Scene link states (off-site / archived / no link) and link repair
# --------------------------------------------------------------------------

ARCHIVE_URL_HOSTS = ("web.archive.org",)

LINK_STATE_OK = "ok"
LINK_STATE_ARCHIVED = "archived"
LINK_STATE_EXTERNAL = "external"
LINK_STATE_NO_LINK = "no_link"
LINK_STATE_UNKNOWN = "unknown"


def scene_link_state(
    urls: Sequence[str],
    studio_hosts: Sequence[str],
    ok_hosts: Sequence[str],
) -> Tuple[str, Optional[str]]:
    """Classify a scene's watch links against the studio's known sites.

    Returns ``(state, host)``:

    * ``ok``       - at least one link is on the studio's own domains (or a
      configured member/rewrite route); nothing to flag.
    * ``archived`` - the first link is a web.archive.org snapshot.
    * ``external`` - the first link is on some other host.
    * ``no_link``  - no usable link at all (none, or metadata sites only).
    * ``unknown``  - no studio hosts are known yet, so the scene cannot be
      judged (never flagged).

    ``host`` is the host of the URL the watch button would open.
    """
    site_urls = [
        u.strip()
        for u in urls or []
        if isinstance(u, str)
        and u.strip()
        and not _host_matches(_host_of(u), METADATA_URL_HOSTS)
    ]
    if not site_urls:
        return LINK_STATE_NO_LINK, None
    if not studio_hosts:
        return LINK_STATE_UNKNOWN, None
    for url in site_urls:
        host = _host_of(url)
        if _host_matches(host, studio_hosts) or _host_matches(host, ok_hosts):
            return LINK_STATE_OK, None
    host = _host_of(site_urls[0])
    if host.startswith("www."):
        # www and bare domains are the same site - report them as one host.
        host = host[4:]
    if host in ARCHIVE_URL_HOSTS:
        return LINK_STATE_ARCHIVED, host
    return LINK_STATE_EXTERNAL, host


def unwrap_archive_url(url: str) -> Optional[str]:
    """Return the original URL inside a web.archive.org snapshot URL.

    ``https://web.archive.org/web/2019.../https://www.site.com/page`` becomes
    ``https://www.site.com/page`` (default ports stripped). Returns None for
    URLs that are not archive snapshots.
    """
    parsed = urlparse(str(url or "").strip())
    if parsed.netloc.lower() not in ARCHIVE_URL_HOSTS:
        return None
    match = re.match(r"^/web/[0-9]+[a-z_]*/(.+)$", parsed.path, re.IGNORECASE)
    if not match:
        return None
    original = match.group(1)
    if not original.lower().startswith(("http://", "https://")):
        original = "http://" + original
    original_parsed = urlparse(original)
    netloc = original_parsed.netloc
    if netloc.endswith(":80"):
        netloc = netloc[:-3]
    if netloc.endswith(":443"):
        netloc = netloc[:-4]
    return urlunparse(original_parsed._replace(netloc=netloc))


# Link liveness check (the "Check Stream Links" task). It is manual - the
# page queues a small batch - and deliberately cheap for the studios: one
# paced request per URL, results cached, and a link is only called dead on a
# clear 404/410. Anything that looks like a login wall or a server problem
# stays "unknown" and is retried later instead of being flagged.
LINK_CHECK_CACHE_SETTING = "link_check_cache"
LINK_CHECK_REPORT_SETTING = "link_check_report"
LINK_CHECK_DEFAULT_BATCH = 20
LINK_CHECK_MAX_BATCH = 100
LINK_CHECK_ALIVE_DAYS = 30
LINK_CHECK_DEAD_DAYS = 7
LINK_CHECK_UNKNOWN_DAYS = 3
# Deliberately slow: one request at a time, spaced out globally and per
# host, so a manual batch looks nothing like a crawl. A 429/503 parks the
# host for a day (or its Retry-After, capped at a week).
LINK_CHECK_GLOBAL_INTERVAL = 2.0
LINK_CHECK_HOST_INTERVAL = 4.0
LINK_CHECK_TIMEOUT = (5, 8)
LINK_CHECK_MAX_REDIRECTS = 5
LINK_CHECK_COOLDOWN_SECONDS = 24 * 3600
LINK_CHECK_MAX_COOLDOWN_SECONDS = 7 * 86400
LINK_CHECK_CACHE_MAX = 2000

LINK_STATUS_ALIVE = "alive"
LINK_STATUS_DEAD = "dead"
LINK_STATUS_RESTRICTED = "restricted"
LINK_STATUS_UNKNOWN = "unknown"


def link_check_cache_key(url: str) -> str:
    return hashlib.sha1(str(url or "").encode("utf-8")).hexdigest()


def parse_link_check_hosts(raw: Any) -> Dict[str, Dict[str, Any]]:
    """Hosts parked after a 429/503, stored beside the URL cache."""
    data: Any = raw
    if isinstance(raw, str) and raw.strip():
        try:
            data = json.loads(raw)
        except (ValueError, TypeError):
            return {}
    if not isinstance(data, dict):
        return {}
    hosts_data = data.get("hosts")
    if not isinstance(hosts_data, dict):
        return {}
    hosts: Dict[str, Dict[str, Any]] = {}
    for host, entry in hosts_data.items():
        if not isinstance(entry, dict):
            continue
        try:
            until = float(entry.get("until") or 0)
        except (TypeError, ValueError):
            continue
        if until <= 0:
            continue
        hosts[str(host).strip().lower()] = {
            "until": until,
            "reason": str(entry.get("reason") or ""),
        }
    return hosts


def _link_check_host(url: str) -> str:
    """Hostname only (port stripped, lowercase) for link-check comparisons."""
    try:
        return (urlparse(str(url or "").strip()).hostname or "").lower()
    except ValueError:
        return ""


def link_check_is_public_url(url: str) -> bool:
    """Reject non-http(s), embedded credentials and obvious local targets."""
    try:
        parsed = urlparse(str(url or "").strip())
    except ValueError:
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    if parsed.username or parsed.password:
        return False
    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host:
        return False
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local") or host.endswith(".internal"):
        return False
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return True
    return not (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_multicast
        or address.is_reserved
        or address.is_unspecified
    )


def parse_link_check_cache(raw: Any) -> Dict[str, Dict[str, Any]]:
    """Stored URL -> result map. Bad entries are dropped, never fatal."""
    data: Any = raw
    if isinstance(raw, str) and raw.strip():
        try:
            data = json.loads(raw)
        except (ValueError, TypeError):
            return {}
    if not isinstance(data, dict):
        return {}
    # Accept either the bare map or {"entries": {...}}.
    if isinstance(data.get("entries"), dict):
        data = data["entries"]
    entries: Dict[str, Dict[str, Any]] = {}
    for key, entry in data.items():
        if not isinstance(entry, dict) or not entry.get("url"):
            continue
        clean = {
            "url": str(entry.get("url") or ""),
            "host": str(entry.get("host") or ""),
            "status": str(entry.get("status") or LINK_STATUS_UNKNOWN),
            "http": entry.get("http"),
            "final_url": str(entry.get("final_url") or ""),
            "detail": str(entry.get("detail") or ""),
            "checked_at": str(entry.get("checked_at") or ""),
            "checked_ts": entry.get("checked_ts") or 0,
        }
        try:
            clean["checked_ts"] = float(clean["checked_ts"] or 0)
        except (TypeError, ValueError):
            clean["checked_ts"] = 0.0
        entries[str(key)] = clean
    return entries


def link_check_is_fresh(entry: Optional[Dict[str, Any]], now: Optional[float] = None) -> bool:
    """Whether a cached result is still young enough to skip.

    Dead links are retried sooner (a page may be restored), alive links sit
    longer; login walls and errors are retried soonest.
    """
    if not entry:
        return False
    status = str(entry.get("status") or "")
    days = {
        LINK_STATUS_DEAD: LINK_CHECK_DEAD_DAYS,
        LINK_STATUS_ALIVE: LINK_CHECK_ALIVE_DAYS,
    }.get(status, LINK_CHECK_UNKNOWN_DAYS)
    checked = float(entry.get("checked_ts") or 0)
    if checked <= 0:
        return False
    age = (now if now is not None else time.time()) - checked
    return 0 <= age < days * 86400


def link_check_candidate_url(
    urls: Sequence[str],
    member_hosts: Iterable[str] = (),
) -> Optional[str]:
    """The actual watch link worth checking for a scene.

    SMASH opens the first non-metadata URL in the scene's ranked URL list;
    that is normally the rewritten member-area link (``site-ma...`` /
    ``members...``), then the studio's public page. Member/rewrite hosts are
    deliberately included: their links are the ones that matter here. A
    member-host URL wins even if a stale scene has it below a public URL.
    Archive snapshots and metadata aggregators are skipped; None means the
    scene has no checkable studio/watch link.
    """
    members = {link_check_member_host(host) for host in member_hosts}
    members.discard("")
    fallback: Optional[str] = None
    for raw in urls or []:
        if not isinstance(raw, str):
            continue
        url = raw.strip()
        if not url or not link_check_is_public_url(url):
            continue
        host = _link_check_host(url)
        if not host or host in ARCHIVE_URL_HOSTS or _host_matches(host, METADATA_URL_HOSTS):
            continue
        if members and _host_matches(host, members):
            return url
        if fallback is None:
            fallback = url
    return fallback


def link_check_member_host(value: Any) -> str:
    """Normalize a member/rewrite host setting (bare host or URL) to a host."""
    text = str(value or "").strip()
    if not text:
        return ""
    if "://" not in text:
        text = "https://" + text
    return _link_check_host(text)


def link_check_url_is_member(url: str, member_hosts: Iterable[str]) -> bool:
    host = _link_check_host(url)
    if not host:
        return False
    members = {link_check_member_host(item) for item in member_hosts}
    members.discard("")
    return bool(members and _host_matches(host, members))


def _parse_retry_after(value: Any) -> Optional[float]:
    if value is None:
        return None
    try:
        seconds = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    if seconds < 0:
        return 0.0
    return seconds


def _link_check_request(
    session: Any,
    url: str,
    method: str,
    headers: Dict[str, str],
    skip_hosts: Set[str],
) -> Tuple[Optional[int], str, Optional[Any], str]:
    """One request, following redirects manually and never into skip hosts.

    Redirects stay limited to a handful of hops and each hop is re-checked
    for a public destination; callers can pass hosts to refuse.
    """
    current = url
    for hop in range(LINK_CHECK_MAX_REDIRECTS + 1):
        if not link_check_is_public_url(current):
            return None, current, None, "not a public URL"
        host = _link_check_host(current)
        if skip_hosts and host and _host_matches(host, skip_hosts):
            return None, current, None, "redirected to a skipped host"
        try:
            response = session.request(
                method,
                current,
                allow_redirects=False,
                timeout=LINK_CHECK_TIMEOUT,
                headers=headers,
                stream=(method == "GET"),
            )
        except requests.RequestException as exc:
            return None, current, None, str(exc)[:200]
        except ValueError as exc:
            return None, current, None, str(exc)[:200]
        code = int(response.status_code)
        location = response.headers.get("Location")
        if code in (301, 302, 303, 307, 308) and location:
            try:
                response.close()
            except Exception:
                pass
            if hop >= LINK_CHECK_MAX_REDIRECTS:
                return None, current, None, "too many redirects"
            current = urljoin(current, location)
            continue
        return code, current, response, ""
    return None, current, None, "too many redirects"


def check_http_link(session: Any, url: str, skip_hosts: Optional[Iterable[str]] = None) -> Dict[str, Any]:
    """HEAD (then a ranged GET when HEAD is refused) one public URL.

    Only a 404/410 is reported as dead. 401/403, redirects to a login page,
    429, 5xx and transport errors stay unverified - they say nothing about
    whether the page exists behind a login or a transient outage. No cookies
    or credentials are sent; member links are checked like any other watch
    URL, while a login redirect is reported as a login wall.
    """
    headers = {
        "User-Agent": USER_AGENT + " (link check)",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    }
    skip = {str(host).strip().lower() for host in (skip_hosts or []) if str(host).strip()}
    if not link_check_is_public_url(url):
        return {
            "status": LINK_STATUS_UNKNOWN,
            "http": None,
            "final_url": "",
            "final_host": "",
            "detail": "not a public URL",
        }
    response = None
    try:
        code, final_url, response, error = _link_check_request(session, url, "HEAD", headers, skip)
        if response is None:
            return {
                "status": LINK_STATUS_RESTRICTED if error.startswith("redirected") else LINK_STATUS_UNKNOWN,
                "http": None,
                "final_url": final_url if error.startswith("redirected") else "",
                "final_host": _host_of(final_url) if error.startswith("redirected") else "",
                "detail": error,
            }
        if code in (405, 501):
            try:
                response.close()
            except Exception:
                pass
            response = None
            range_headers = dict(headers, Range="bytes=0-2047")
            code, final_url, response, error = _link_check_request(session, url, "GET", range_headers, skip)
            if response is None:
                return {
                    "status": LINK_STATUS_RESTRICTED if error.startswith("redirected") else LINK_STATUS_UNKNOWN,
                    "http": None,
                    "final_url": final_url if error.startswith("redirected") else "",
                    "final_host": _host_of(final_url) if error.startswith("redirected") else "",
                    "detail": error,
                }
        code = int(code or 0)
        path = urlparse(final_url).path.lower()
        final_host = _host_of(final_url)
        retry_after = _parse_retry_after(response.headers.get("Retry-After")) if response is not None else None
        detail = ""
        rate_limited = False
        if code in (401, 403):
            status = LINK_STATUS_RESTRICTED
            detail = "login wall"
        elif code in (404, 410):
            status = LINK_STATUS_DEAD
            detail = "HTTP " + str(code)
        elif 200 <= code < 400:
            if "login" in path or "signin" in path or "sign-in" in path:
                status = LINK_STATUS_RESTRICTED
                detail = "redirected to a login page"
            else:
                status = LINK_STATUS_ALIVE
        elif code == 429:
            status = LINK_STATUS_UNKNOWN
            detail = "rate limited (HTTP 429)"
            rate_limited = True
        elif code >= 500:
            status = LINK_STATUS_UNKNOWN
            detail = "server error (HTTP " + str(code) + ")"
            if code == 503:
                rate_limited = True
        else:
            status = LINK_STATUS_UNKNOWN
            detail = "HTTP " + str(code)
        return {
            "status": status,
            "http": code,
            "final_url": final_url,
            "final_host": final_host,
            "detail": detail,
            "retry_after": retry_after,
            "rate_limited": rate_limited,
        }
    except requests.RequestException as exc:
        return {
            "status": LINK_STATUS_UNKNOWN,
            "http": None,
            "final_url": "",
            "final_host": "",
            "detail": str(exc)[:200],
        }
    except Exception as exc:
        return {
            "status": LINK_STATUS_UNKNOWN,
            "http": None,
            "final_url": "",
            "final_host": "",
            "detail": str(exc)[:200],
        }
    finally:
        if response is not None:
            try:
                response.close()
            except Exception:
                pass


def _stashbox_base_url(endpoint: str) -> str:
    """The site base URL for a stash-box GraphQL endpoint (.../graphql dropped)."""
    return re.sub(r"/graphql/?$", "", (endpoint or "").strip().rstrip("/"), flags=re.IGNORECASE)


def _is_stashdb_endpoint(endpoint: str) -> bool:
    host = _host_of(endpoint or "")
    return host == "stashdb.org" or host.endswith(".stashdb.org")


def other_site_links(stash_ids: Any, kind: str) -> List[str]:
    """Scene/performer page links from stash-box ids on endpoints other than
    StashDB - the outreach outputs only point at other known sites.

    ``kind`` is ``"scenes"`` or ``"performers"``.
    """
    links: List[str] = []
    for ref in stash_ids or []:
        if not isinstance(ref, dict) or not ref.get("stash_id"):
            continue
        endpoint = str(ref.get("endpoint") or "")
        if _is_stashdb_endpoint(endpoint):
            continue
        base = _stashbox_base_url(endpoint)
        if not base:
            continue
        link = f"{base}/{kind}/{ref['stash_id']}"
        if link not in links:
            links.append(link)
    return links


def _performer_names(row: Dict[str, Any]) -> str:
    return ", ".join(
        performer.get("name") or ""
        for performer in row.get("performers") or []
        if performer.get("name")
    )


def _performer_line(row: Dict[str, Any]) -> str:
    """Performer names with their profile links on other known sites."""
    parts: List[str] = []
    for performer in row.get("performers") or []:
        name = performer.get("name") or ""
        if not name:
            continue
        links = [link for link in performer.get("links") or [] if link]
        parts.append(f"{name} ({', '.join(links)})" if links else name)
    return ", ".join(parts)


def known_missing_text(rows: Sequence[Dict[str, Any]]) -> str:
    """The plain per-studio listing for the studio outreach export."""
    lines = [
        "Known missing links - scenes no longer available on your site",
        "",
    ]
    order: List[str] = []
    by_studio: Dict[str, List[Dict[str, Any]]] = {}
    for row in rows:
        studio = row.get("studio") or "Unknown studio"
        if studio not in by_studio:
            by_studio[studio] = []
            order.append(studio)
        by_studio[studio].append(row)
    for studio in order:
        lines.append(f"{studio}:")
        for row in by_studio[studio]:
            names = _performer_names(row)
            head = f"  - {row.get('title') or ''}"
            if row.get("date"):
                head += f" ({row['date']})"
            if names:
                head += f" - {names}"
            lines.append(head)
            if any(performer.get("links") for performer in row.get("performers") or []):
                lines.append(f"    performers: {_performer_line(row)}")
            expected = row.get("expected_url") or row.get("stored_url") or ""
            stored = row.get("stored_url") or ""
            if expected:
                lines.append(f"    page no longer available: {expected}")
            elif stored:
                lines.append(f"    page no longer available: {stored}")
            if stored and stored != expected:
                label = "archive snapshot" if _host_matches(_host_of(stored), ARCHIVE_URL_HOSTS) else "stored link"
                lines.append(f"    {label}: {stored}")
            if row.get("member_url"):
                lines.append(f"    member route checked: {row['member_url']} (not present)")
            for link in row.get("info_links") or []:
                host = _host_of(link)
                lines.append(f"    {(host + ': ') if host else ''}{link}")
            if row.get("marked_at"):
                lines.append(f"    marked: {str(row['marked_at'])[:10]}")
        lines.append("")
    return "\n".join(lines) + "\n"


def known_missing_email_text(rows: Sequence[Dict[str, Any]]) -> str:
    """A ready-to-send e-mail: subject, greeting, listing and a closing."""
    count = len(rows)
    noun = "scene" if count == 1 else "scenes"
    lines = [
        f"Subject: Missing scenes on your site - restore request ({count} {noun})",
        "",
        "Hi,",
        "",
        "I subscribe to your site and notice that these scenes are no longer",
        "available - their pages do not open any more (I checked the member area",
        "too; links below). Could you let me know whether they can be restored,",
        "or where they moved to?",
        "",
        known_missing_text(rows),
        "Thanks!",
    ]
    return "\n".join(lines)


# --------------------------------------------------------------------------
# GraphQL plumbing
# --------------------------------------------------------------------------


class ApiError(Exception):
    """Raised for HTTP or generic GraphQL failures."""


class GraphQLResponseError(ApiError):
    """Raised when a GraphQL response contains an `errors` array."""


class GraphQLClient:
    """Small resilient GraphQL-over-HTTP client shared by Stash and StashDB."""

    def __init__(
        self,
        url: str,
        extra_headers: Optional[Dict[str, str]] = None,
        cookie: Optional[str] = None,
        timeout: int = SESSION_TIMEOUT,
        max_retries: int = 3,
    ) -> None:
        self.url = url
        self.timeout = timeout
        self.max_retries = max_retries
        self.session = requests.Session()
        self.session.headers.update(
            {
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": USER_AGENT,
            }
        )
        if extra_headers:
            self.session.headers.update(extra_headers)
        if cookie:
            self.session.headers["Cookie"] = cookie

    def gql(self, query: str, variables: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        body = {"query": query, "variables": variables or {}}
        last_error: Optional[Exception] = None

        for attempt in range(self.max_retries):
            try:
                response = self.session.post(self.url, json=body, timeout=self.timeout)
            except requests.RequestException as exc:
                last_error = exc
                log_warning(f"Request to {self.url} failed (attempt {attempt + 1}/{self.max_retries}): {exc}")
                time.sleep(2.0 * (attempt + 1))
                continue

            if response.status_code in (429, 502, 503, 504):
                last_error = ApiError(f"HTTP {response.status_code}: {response.text[:200]}")
                log_warning(
                    f"Transient HTTP {response.status_code} from {self.url} "
                    f"(attempt {attempt + 1}/{self.max_retries})"
                )
                time.sleep(3.0 * (attempt + 1))
                continue

            if response.status_code >= 400:
                raise ApiError(f"HTTP {response.status_code} from {self.url}: {response.text[:500]}")

            try:
                payload = response.json()
            except ValueError:
                raise ApiError(f"Non-JSON response from {self.url}: {response.text[:300]}")

            errors = payload.get("errors")
            if errors:
                messages = "; ".join(str(e.get("message", "unknown error")) for e in errors)
                raise GraphQLResponseError(messages)

            return payload.get("data") or {}

        raise ApiError(f"Request to {self.url} failed after {self.max_retries} attempts: {last_error}")


# --------------------------------------------------------------------------
# Local Stash GraphQL queries/mutations
# --------------------------------------------------------------------------

Q_CONFIGURATION = """
query SM_Configuration($ids: [ID!]) {
  configuration {
    general {
      stashBoxes {
        name
        endpoint
        api_key
        max_requests_per_minute
      }
    }
    plugins(include: $ids)
  }
}
"""

M_CONFIGURE_PLUGIN = """
mutation SM_ConfigurePlugin($plugin_id: ID!, $input: Map!) {
  configurePlugin(plugin_id: $plugin_id, input: $input)
}
"""

Q_ALL_STUDIOS = """
query SM_AllStudios {
  findStudios(filter: { per_page: -1 }) {
    count
    studios {
      id
      name
      image_path
      urls
      parent_studio {
        id
        name
      }
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

Q_ALL_TAGS = """
query SM_AllTags {
  findTags(filter: { per_page: -1 }) {
    count
    tags {
      id
      name
    }
  }
}
"""

Q_ALL_PERFORMERS = """
query SM_AllPerformers {
  findPerformers(filter: { per_page: -1 }) {
    count
    performers {
      id
      name
      image_path
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

Q_STUDIOS_BY_STASH_ID = """
query SM_StudiosByStashID($endpoint: String!, $stash_id: String!) {
  findStudios(
    studio_filter: {
      stash_ids_endpoint: { endpoint: $endpoint, stash_ids: [$stash_id], modifier: EQUALS }
    }
    filter: { per_page: 10 }
  ) {
    count
    studios {
      id
      name
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

Q_STUDIOS_BY_NAME = """
query SM_StudiosByName($name: String!) {
  findStudios(
    studio_filter: { name: { value: $name, modifier: EQUALS } }
    filter: { per_page: 10 }
  ) {
    count
    studios {
      id
      name
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

M_STUDIO_CREATE = """
mutation SM_StudioCreate($input: StudioCreateInput!) {
  studioCreate(input: $input) {
    id
    name
    image_path
    parent_studio {
      id
      name
    }
    stash_ids {
      endpoint
      stash_id
    }
  }
}
"""

M_STUDIO_UPDATE = """
mutation SM_StudioUpdate($input: StudioUpdateInput!) {
  studioUpdate(input: $input) {
    id
    name
    image_path
    parent_studio {
      id
      name
    }
    stash_ids {
      endpoint
      stash_id
    }
  }
}
"""

M_PERFORMER_CREATE = """
mutation SM_PerformerCreate($input: PerformerCreateInput!) {
  performerCreate(input: $input) {
    id
    name
    image_path
    stash_ids {
      endpoint
      stash_id
    }
  }
}
"""

M_PERFORMER_UPDATE = """
mutation SM_PerformerUpdate($input: PerformerUpdateInput!) {
  performerUpdate(input: $input) {
    id
    name
    image_path
    stash_ids {
      endpoint
      stash_id
    }
  }
}
"""

Q_PERFORMERS_BY_STASH_ID = """
query SM_PerformersByStashID($endpoint: String!, $stash_id: String!) {
  findPerformers(
    performer_filter: {
      stash_ids_endpoint: { endpoint: $endpoint, stash_ids: [$stash_id], modifier: EQUALS }
    }
    filter: { per_page: 10 }
  ) {
    count
    performers {
      id
      name
      image_path
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

Q_PERFORMERS_BY_NAME = """
query SM_PerformersByName($name: String!) {
  findPerformers(
    performer_filter: { name: { value: $name, modifier: EQUALS } }
    filter: { per_page: 10 }
  ) {
    count
    performers {
      id
      name
      image_path
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

M_TAG_CREATE = """
mutation SM_TagCreate($input: TagCreateInput!) {
  tagCreate(input: $input) {
    id
    name
  }
}
"""

Q_TAGS_BY_NAME = """
query SM_TagsByName($name: String!) {
  findTags(tag_filter: { name: { value: $name, modifier: EQUALS } }, filter: { per_page: 10 }) {
    count
    tags {
      id
      name
    }
  }
}
"""

Q_SCENES_BY_STASH_ID = """
query SM_ScenesByStashID($endpoint: String!, $stash_id: String!) {
  findScenes(
    scene_filter: {
      stash_ids_endpoint: { endpoint: $endpoint, stash_ids: [$stash_id], modifier: EQUALS }
    }
    filter: { per_page: 10 }
  ) {
    count
    scenes {
      id
    }
  }
}
"""

Q_SCENES_BY_URL = """
query SM_ScenesByURL($url: String!) {
  findScenes(scene_filter: { url: { value: $url, modifier: EQUALS } }, filter: { per_page: 10 }) {
    count
    scenes {
      id
    }
  }
}
"""

Q_SCENE = """
query SM_Scene($id: ID!) {
  findScene(id: $id) {
    id
    title
    details
    code
    date
    urls
    organized
    files {
      id
    }
    studio {
      id
      name
    }
    performers {
      id
      name
      stash_ids {
        endpoint
        stash_id
      }
    }
    tags {
      id
      name
    }
    stash_ids {
      endpoint
      stash_id
    }
  }
}
"""

M_SCENE_CREATE = """
mutation SM_SceneCreate($input: SceneCreateInput!) {
  sceneCreate(input: $input) {
    id
    title
  }
}
"""

M_SCENE_UPDATE = """
mutation SM_SceneUpdate($input: SceneUpdateInput!) {
  sceneUpdate(input: $input) {
    id
    title
  }
}
"""

M_SCENES_DESTROY = """
mutation SM_ScenesDestroy($input: ScenesDestroyInput!) {
  scenesDestroy(input: $input)
}
"""

M_SCENE_DESTROY = """
mutation SM_SceneDestroy($id: ID!) {
  sceneDestroy(input: { id: $id })
}
"""

M_RUN_PLUGIN_TASK = """
mutation SM_RunPluginTask($plugin_id: ID!, $task_name: String!, $args_map: Map) {
  runPluginTask(plugin_id: $plugin_id, task_name: $task_name, args_map: $args_map)
}
"""

Q_JOB_QUEUE = """
query SM_JobQueue {
  jobQueue {
    id
    status
    description
  }
}
"""

Q_SCENES_PAGE = """
query SM_ScenesPage($scene_filter: SceneFilterType, $page: Int!, $per_page: Int!) {
  findScenes(scene_filter: $scene_filter, filter: { page: $page, per_page: $per_page }) {
    count
    scenes {
      id
      title
      date
      play_count
      urls
      files {
        id
      }
      tags {
        id
      }
      studio {
        id
        name
      }
    }
  }
}
"""

Q_SCENES_PAGE_MISSING_REMOVED = """
query SM_ScenesPageMissingRemoved($scene_filter: SceneFilterType, $page: Int!, $per_page: Int!) {
  findScenes(scene_filter: $scene_filter, filter: { page: $page, per_page: $per_page }) {
    count
    scenes {
      id
      title
      date
      urls
      files {
        id
      }
      tags {
        id
        name
      }
      stash_ids {
        endpoint
        stash_id
      }
      studio {
        id
        name
      }
    }
  }
}
"""

Q_SCENES_PAGE_COVERS = """
query SM_ScenesPageCovers($scene_filter: SceneFilterType, $page: Int!, $per_page: Int!) {
  findScenes(scene_filter: $scene_filter, filter: { page: $page, per_page: $per_page }) {
    count
    scenes {
      id
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

# The local rewrite pass: scene URLs plus the studio's own URLs, which
# rank_scene_urls uses to keep official links above unrelated hosts.
Q_SCENES_PAGE_STUDIO_URLS = """
query SM_ScenesPageStudioUrls($scene_filter: SceneFilterType, $page: Int!, $per_page: Int!) {
  findScenes(scene_filter: $scene_filter, filter: { page: $page, per_page: $per_page }) {
    count
    scenes {
      id
      urls
      studio {
        id
        name
        urls
      }
    }
  }
}
"""

# The manual link check: titles + URLs + studio URLs + the tags needed to
# see the current Dead link marker.
Q_SCENES_PAGE_LINKS = """
query SM_ScenesPageLinks($scene_filter: SceneFilterType, $page: Int!, $per_page: Int!) {
  findScenes(scene_filter: $scene_filter, filter: { page: $page, per_page: $per_page }) {
    count
    scenes {
      id
      title
      urls
      files {
        id
      }
      tags {
        id
      }
      studio {
        id
        name
        urls
      }
    }
  }
}
"""

Q_STUDIOS_PAGE = """
query SM_StudiosPage($studio_filter: StudioFilterType, $page: Int!, $per_page: Int!) {
  findStudios(studio_filter: $studio_filter, filter: { page: $page, per_page: $per_page }) {
    count
    studios {
      id
      tags {
        id
      }
    }
  }
}
"""

Q_STUDIOS_BY_IDS = """
query SM_StudiosByIds($ids: [ID!]) {
  findStudios(ids: $ids, filter: { per_page: -1 }) {
    studios {
      id
      tags {
        id
      }
    }
  }
}
"""

Q_SCENES_BY_IDS = """
query SM_ScenesByIds($ids: [Int!], $page: Int!) {
  findScenes(scene_ids: $ids, filter: { page: $page, per_page: 500 }) {
    count
    scenes {
      id
      title
      date
      urls
      performers {
        name
        stash_ids {
          endpoint
          stash_id
        }
      }
      studio {
        id
        name
      }
      stash_ids {
        endpoint
        stash_id
      }
    }
  }
}
"""

M_BULK_SCENE_TAGS = """
mutation SM_BulkSceneTags($input: BulkSceneUpdateInput!) {
  bulkSceneUpdate(input: $input) {
    id
  }
}
"""

M_BULK_STUDIO_TAGS = """
mutation SM_BulkStudioTags($input: BulkStudioUpdateInput!) {
  bulkStudioUpdate(input: $input) {
    id
  }
}
"""


# --------------------------------------------------------------------------
# StashDB (stash-box) queries
# --------------------------------------------------------------------------


def build_box_scenes_query(
    include_release_date: bool,
    urls_are_objects: bool,
    include_images: bool,
    include_updated: bool = True,
    include_studio_images: bool = True,
) -> str:
    date_fields = "release_date\n      date" if include_release_date else "date"
    updated_field = "\n      updated" if include_updated else ""
    urls_field = "urls { url }" if urls_are_objects else "urls"
    image_field = "\n      images { url }" if include_images else ""
    studio_image_field = "\n        images { url }" if include_studio_images else ""
    performer_image_field = "\n          images { url }" if include_studio_images else ""
    return f"""
query SM_BoxScenes($input: SceneQueryInput!) {{
  queryScenes(input: $input) {{
    count
    scenes {{
      id
      title
      details
      code
      director
      duration
      {date_fields}{updated_field}
      {urls_field}{image_field}
      studio {{
        id
        name
        urls {{
          url
        }}{studio_image_field}
        parent {{
          id
          name{studio_image_field}
          parent {{
            id
            name{studio_image_field}
          }}
        }}
      }}
      performers {{
        as
        performer {{
          id
          name{performer_image_field}
        }}
      }}
      tags {{
        id
        name
      }}
    }}
  }}
}}
"""


BOX_QUERY_SCENE_IMAGES = """
query SM_BoxSceneImages($id: ID!) {
  findScene(id: $id) {
    id
    images {
      url
    }
  }
}
"""

BOX_QUERY_SCENE_IMAGE_PAGE = """
query SM_BoxSceneImagePage($input: SceneQueryInput!) {
  queryScenes(input: $input) {
    count
    scenes {
      id
      images {
        url
      }
    }
  }
}
"""

BOX_QUERY_TAG_BY_NAME = """
query SM_BoxTagByName($name: String!) {
  queryTags(input: { names: $name, page: 1, per_page: 5 }) {
    tags {
      id
      name
    }
  }
}
"""

BOX_QUERY_STUDIO_IMAGES = """
query SM_BoxStudioImages($id: ID!) {
  findStudio(id: $id) {
    id
    images {
      url
    }
  }
}
"""

BOX_QUERY_SUB_STUDIO_COUNT = """
query SM_BoxSubStudioCount($id: ID!) {
  findStudio(id: $id) {
    id
    sub_studios(input: { page: 1, per_page: 1 }) {
      count
    }
  }
}
"""

BOX_QUERY_PERFORMER_IMAGES = """
query SM_BoxPerformerImages($id: ID!) {
  findPerformer(id: $id) {
    id
    images {
      url
    }
  }
}
"""

BOX_QUERY_STUDIOS_V1 = """
query SM_BoxStudios($term: String!, $page: Int!, $per_page: Int!) {
  queryStudios(input: { names: $term, page: $page, per_page: $per_page }) {
    count
    studios {
      id
      name
      parent {
        id
        name
      }
      sub_studios(input: { per_page: 1 }) {
        count
      }
    }
  }
}
"""

BOX_QUERY_STUDIOS_V2 = """
query SM_BoxStudios($term: String!, $page: Int!, $per_page: Int!) {
  queryStudios(input: { names: $term, page: $page, per_page: $per_page }) {
    count
    studios {
      id
      name
      parent {
        id
        name
      }
    }
  }
}
"""

BOX_QUERY_STUDIOS_V3 = """
query SMLegacyStudioSearch($term: String!, $limit: Int!) {
  searchStudio(term: $term, limit: $limit) {
    id
    name
    parent {
      id
      name
    }
  }
}
"""

BOX_QUERY_SUB_STUDIOS_V1 = """
query SM_BoxSubStudios($id: ID!, $page: Int!, $per_page: Int!) {
  findStudio(id: $id) {
    id
    name
    parent {
      id
      name
    }
    sub_studios(input: { page: $page, per_page: $per_page }) {
      count
      studios {
        id
        name
      }
    }
  }
}
"""

BOX_QUERY_SUB_STUDIOS_V2 = """
query SM_BoxSubStudios($id: ID!) {
  findStudio(id: $id) {
    id
    name
    parent {
      id
      name
    }
    child_studios {
      id
      name
    }
  }
}
"""

# StashDB URL edits (queued from the Broken or missing links panel and
# processed by the "Submit StashDB Updates" task).

Q_BOX_SCENE_URLS = """
query SM_BoxSceneUrls($id: ID!) {
  findScene(id: $id) {
    id
    urls {
      url
      site {
        id
        name
      }
    }
  }
}
"""

Q_BOX_SCENE_URLS_STRINGS = """
query SM_BoxSceneUrlsStrings($id: ID!) {
  findScene(id: $id) {
    id
    urls
  }
}
"""

Q_BOX_SITES = """
query SM_BoxSites {
  querySites {
    count
    sites {
      id
      name
      regex
    }
  }
}
"""

M_BOX_SCENE_EDIT = """
mutation SM_BoxSceneEdit($input: SceneEditInput!) {
  sceneEdit(input: $input) {
    id
    status
    applied
  }
}
"""


# --------------------------------------------------------------------------
# Local data caches
# --------------------------------------------------------------------------


class StudioIndex:
    """All local studios, indexed for fast resolution during a sync."""

    def __init__(self) -> None:
        self.by_id: Dict[str, Dict[str, Any]] = {}
        self.by_stash_id: Dict[Tuple[str, str], Dict[str, Any]] = {}
        self.by_name: Dict[str, Dict[str, Any]] = {}
        self.children: Dict[str, List[str]] = {}

    def load(self, stash: "StashClient") -> None:
        data = stash.gql(Q_ALL_STUDIOS)
        studios = ((data.get("findStudios") or {}).get("studios")) or []
        for studio in studios:
            self.add(studio)
        log_debug(f"Loaded {len(self.by_id)} local studios")

    def add(self, studio: Dict[str, Any]) -> None:
        studio_id = str(studio.get("id") or "")
        if not studio_id:
            return
        self.by_id[studio_id] = studio
        name = (studio.get("name") or "").strip()
        if name:
            self.by_name.setdefault(name.casefold(), studio)
        for stash_id in studio.get("stash_ids") or []:
            endpoint = stash_id.get("endpoint")
            box_id = stash_id.get("stash_id")
            if endpoint and box_id:
                self.by_stash_id[(endpoint, str(box_id))] = studio
        parent = studio.get("parent_studio") or {}
        parent_id = str(parent.get("id") or "")
        if parent_id:
            self.children.setdefault(parent_id, [])
            if studio_id not in self.children[parent_id]:
                self.children[parent_id].append(studio_id)

    def descendants_of(self, studio_id: str) -> Set[str]:
        result: Set[str] = set()
        stack = [studio_id]
        while stack:
            current = stack.pop()
            for child_id in self.children.get(current, []):
                if child_id not in result:
                    result.add(child_id)
                    stack.append(child_id)
        return result

    def hosts_for(self, studio_id: Optional[str]) -> Set[str]:
        """Site hosts of a studio and its ancestors ("its own sites")."""
        hosts: Set[str] = set()
        seen: Set[str] = set()
        node = self.by_id.get(str(studio_id or ""))
        while node is not None and str(node.get("id")) not in seen:
            seen.add(str(node["id"]))
            for url in node.get("urls") or []:
                host = _host_of(url)
                if host:
                    hosts.add(host)
            node = self.by_id.get(str((node.get("parent_studio") or {}).get("id") or ""))
        return hosts

    def hosts_map(self) -> Dict[str, List[str]]:
        """Effective host set per studio id (own + ancestors), for the UI."""
        result: Dict[str, List[str]] = {}
        for studio_id in self.by_id:
            hosts = self.hosts_for(studio_id)
            if hosts:
                result[str(studio_id)] = sorted(hosts)
        return result

    def find_by_name(self, name: Optional[str]) -> Optional[Dict[str, Any]]:
        if not name:
            return None
        return self.by_name.get(name.strip().casefold())

    def find_by_stash_id(self, endpoint: str, box_id: str) -> Optional[Dict[str, Any]]:
        return self.by_stash_id.get((endpoint, str(box_id)))

    def all_ids(self) -> List[str]:
        return list(self.by_id.keys())


class TagIndex:
    """All local tags, indexed by name for fast resolution."""

    def __init__(self) -> None:
        self.by_id: Dict[str, Dict[str, Any]] = {}
        self.by_name: Dict[str, Dict[str, Any]] = {}

    def load(self, stash: "StashClient") -> None:
        data = stash.gql(Q_ALL_TAGS)
        tags = ((data.get("findTags") or {}).get("tags")) or []
        for tag in tags:
            self.add(tag)
        log_debug(f"Loaded {len(self.by_id)} local tags")

    def add(self, tag: Dict[str, Any]) -> None:
        tag_id = str(tag.get("id") or "")
        if not tag_id:
            return
        self.by_id[tag_id] = tag
        name = (tag.get("name") or "").strip()
        if name:
            self.by_name.setdefault(name.casefold(), tag)

    def find_by_name(self, name: Optional[str]) -> Optional[Dict[str, Any]]:
        if not name:
            return None
        return self.by_name.get(name.strip().casefold())

    def all_ids(self) -> List[str]:
        return list(self.by_id.keys())


# --------------------------------------------------------------------------
# Stash client
# --------------------------------------------------------------------------


class StashClient(GraphQLClient):
    """GraphQL access to the local Stash instance + resolution caches."""

    def __init__(self, url: str, cookie: Optional[str] = None) -> None:
        super().__init__(url, cookie=cookie)
        self.studio_index: Optional[StudioIndex] = None
        self.tag_index: Optional[TagIndex] = None
        self._performer_cache: Dict[Tuple[str, str], Optional[str]] = {}
        self._plugin_settings: Optional[Dict[str, Any]] = None

    # -------------------------------------------------------------- config --

    def get_configuration(self) -> Dict[str, Any]:
        data = self.gql(Q_CONFIGURATION, {"ids": [PLUGIN_ID]})
        return data.get("configuration") or {}

    def get_plugin_settings(self, refresh: bool = False) -> Dict[str, Any]:
        if self._plugin_settings is not None and not refresh:
            return self._plugin_settings
        configuration = self.get_configuration()
        plugins_map = configuration.get("plugins") or {}
        settings: Dict[str, Any] = {}
        if isinstance(plugins_map, dict):
            entry = plugins_map.get(PLUGIN_ID)
            if isinstance(entry, dict):
                settings = entry
            elif all(not isinstance(v, dict) for v in plugins_map.values()):
                # Defensive: some Stash versions may return the settings map directly.
                settings = plugins_map
        self._plugin_settings = settings
        return settings

    def save_plugin_setting(self, key: str, value: Any) -> None:
        """Merge a single key into the plugin settings via configurePlugin."""
        current = dict(self.get_plugin_settings(refresh=True))
        current[key] = value
        self.gql(M_CONFIGURE_PLUGIN, {"plugin_id": PLUGIN_ID, "input": current})
        self._plugin_settings = current

    # ------------------------------------------------------------- studios --

    def ensure_studio_index(self) -> StudioIndex:
        if self.studio_index is None:
            index = StudioIndex()
            index.load(self)
            self.studio_index = index
        return self.studio_index

    def find_studio_by_stash_id(self, endpoint: str, box_id: str) -> Optional[Dict[str, Any]]:
        index = self.ensure_studio_index()
        found = index.find_by_stash_id(endpoint, box_id)
        if found:
            return found
        data = self.gql(Q_STUDIOS_BY_STASH_ID, {"endpoint": endpoint, "stash_id": str(box_id)})
        studios = ((data.get("findStudios") or {}).get("studios")) or []
        if studios:
            index.add(studios[0])
            return studios[0]
        return None

    def find_studio_by_name(self, name: str) -> Optional[Dict[str, Any]]:
        index = self.ensure_studio_index()
        found = index.find_by_name(name)
        if found:
            return found
        data = self.gql(Q_STUDIOS_BY_NAME, {"name": name})
        studios = ((data.get("findStudios") or {}).get("studios")) or []
        if len(studios) == 1:
            index.add(studios[0])
            return studios[0]
        return None

    def attach_studio_stash_id(
        self, studio: Dict[str, Any], endpoint: str, box_id: str
    ) -> None:
        existing = [
            {"endpoint": s.get("endpoint"), "stash_id": s.get("stash_id")}
            for s in studio.get("stash_ids") or []
        ]
        if any(s.get("endpoint") == endpoint and str(s.get("stash_id")) == str(box_id) for s in existing):
            return
        merged = existing + [{"endpoint": endpoint, "stash_id": str(box_id)}]
        result = self.gql(
            M_STUDIO_UPDATE,
            {"input": {"id": str(studio["id"]), "stash_ids": merged}},
        )
        updated = (result.get("studioUpdate") or {})
        if updated:
            studio.update(updated)
            self.ensure_studio_index().add(studio)

    def update_studio_parent(self, studio: Dict[str, Any], parent_id: str) -> None:
        """Link a studio to a parent (self-heals the local hierarchy)."""
        result = self.gql(
            M_STUDIO_UPDATE,
            {"input": {"id": str(studio["id"]), "parent_id": str(parent_id)}},
        )
        updated = result.get("studioUpdate") or {}
        if updated:
            studio.update(updated)
            self.ensure_studio_index().add(studio)

    def update_studio_urls(self, studio: Dict[str, Any], urls: Sequence[str]) -> None:
        """Add site URLs to a studio that has none (never overwrites)."""
        clean = [str(u).strip() for u in urls if str(u).strip()]
        if not clean:
            return
        result = self.gql(
            M_STUDIO_UPDATE,
            {"input": {"id": str(studio["id"]), "urls": clean}},
        )
        updated = result.get("studioUpdate") or {}
        if updated:
            studio.update(updated)
        studio["urls"] = clean
        self.ensure_studio_index().add(studio)

    def update_studio_image(self, studio: Dict[str, Any], url: str) -> None:
        """Set a studio's image from a URL.

        Only the URL is sent - Stash downloads and stores the image itself.
        """
        result = self.gql(
            M_STUDIO_UPDATE,
            {"input": {"id": str(studio["id"]), "image": str(url)}},
        )
        updated = result.get("studioUpdate") or {}
        if updated:
            studio.update(updated)
        self.ensure_studio_index().add(studio)

    def ensure_studio_url(self, studio: Dict[str, Any], url: str) -> bool:
        """Append one URL to a studio's list, unless it is already there.

        Existing URLs are kept in order and never replaced; only the new one
        is added (the whole list is written back, as studioUpdate works that
        way). Returns True when the studio was updated.
        """
        clean = str(url or "").strip()
        if not clean:
            return False
        current = [
            str(existing).strip()
            for existing in studio.get("urls") or []
            if str(existing).strip()
        ]
        if any(existing.rstrip("/") == clean.rstrip("/") for existing in current):
            return False
        self.update_studio_urls(studio, current + [clean])
        return True

    def create_studio(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        result = self.gql(M_STUDIO_CREATE, {"input": payload})
        studio = result.get("studioCreate") or {}
        if studio:
            self.ensure_studio_index().add(studio)
        return studio

    # ---------------------------------------------------------- performers --

    def find_performer_by_stash_id(self, endpoint: str, box_id: str) -> Optional[Dict[str, Any]]:
        key = ("stash", f"{endpoint}:{box_id}")
        if key in self._performer_cache:
            performer_id = self._performer_cache[key]
            if performer_id is None:
                return None
            return {"id": performer_id}
        data = self.gql(Q_PERFORMERS_BY_STASH_ID, {"endpoint": endpoint, "stash_id": str(box_id)})
        performers = ((data.get("findPerformers") or {}).get("performers")) or []
        if performers:
            performer = performers[0]
            self._performer_cache[key] = str(performer["id"])
            return performer
        self._performer_cache[key] = None
        return None

    def find_performers_by_name(self, name: str) -> List[Dict[str, Any]]:
        data = self.gql(Q_PERFORMERS_BY_NAME, {"name": name})
        return ((data.get("findPerformers") or {}).get("performers")) or []

    def attach_performer_stash_id(self, performer: Dict[str, Any], endpoint: str, box_id: str) -> None:
        existing = [
            {"endpoint": s.get("endpoint"), "stash_id": s.get("stash_id")}
            for s in performer.get("stash_ids") or []
        ]
        if any(s.get("endpoint") == endpoint and str(s.get("stash_id")) == str(box_id) for s in existing):
            return
        merged = existing + [{"endpoint": endpoint, "stash_id": str(box_id)}]
        self.gql(
            M_PERFORMER_UPDATE,
            {"input": {"id": str(performer["id"]), "stash_ids": merged}},
        )
        self._performer_cache[("stash", f"{endpoint}:{box_id}")] = str(performer["id"])

    def update_performer_image(self, performer: Dict[str, Any], url: str) -> None:
        """Set a performer's image from a URL.

        Only the URL is sent - Stash downloads and stores the image itself.
        """
        result = self.gql(
            M_PERFORMER_UPDATE,
            {"input": {"id": str(performer["id"]), "image": str(url)}},
        )
        updated = result.get("performerUpdate") or {}
        if updated:
            performer.update(updated)

    def create_performer(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        result = self.gql(M_PERFORMER_CREATE, {"input": payload})
        performer = result.get("performerCreate") or {}
        if performer:
            self._performer_cache[("stash", f"{payload.get('stash_ids', [{}])[0].get('endpoint')}:{payload.get('stash_ids', [{}])[0].get('stash_id')}")] = str(performer["id"])
        return performer

    # ---------------------------------------------------------------- tags --

    def ensure_tag_index(self) -> TagIndex:
        if self.tag_index is None:
            index = TagIndex()
            index.load(self)
            self.tag_index = index
        return self.tag_index

    def find_tag_by_name(self, name: str) -> Optional[Dict[str, Any]]:
        index = self.ensure_tag_index()
        found = index.find_by_name(name)
        if found:
            return found
        data = self.gql(Q_TAGS_BY_NAME, {"name": name})
        tags = ((data.get("findTags") or {}).get("tags")) or []
        if tags:
            index.add(tags[0])
            return tags[0]
        return None

    def create_tag(self, name: str) -> Dict[str, Any]:
        result = self.gql(M_TAG_CREATE, {"input": {"name": name}})
        tag = result.get("tagCreate") or {}
        if tag:
            self.ensure_tag_index().add(tag)
        return tag

    def ensure_tag(self, name: str) -> Dict[str, Any]:
        existing = self.find_tag_by_name(name)
        if existing:
            return existing
        return self.create_tag(name)

    # ------------------------------------------------------------- scenes --

    def find_scene_by_stash_id(self, endpoint: str, box_id: str) -> Optional[str]:
        data = self.gql(Q_SCENES_BY_STASH_ID, {"endpoint": endpoint, "stash_id": str(box_id)})
        scenes = ((data.get("findScenes") or {}).get("scenes")) or []
        return str(scenes[0]["id"]) if scenes else None

    def find_scene_by_url(self, url: str) -> Optional[str]:
        data = self.gql(Q_SCENES_BY_URL, {"url": url})
        scenes = ((data.get("findScenes") or {}).get("scenes")) or []
        return str(scenes[0]["id"]) if scenes else None

    def get_scene(self, scene_id: str) -> Optional[Dict[str, Any]]:
        data = self.gql(Q_SCENE, {"id": scene_id})
        scene = data.get("findScene")
        return scene if isinstance(scene, dict) else None

    def bulk_destroy_scenes(self, scene_ids: Sequence[str]) -> None:
        """Delete scenes with Stash's bulk destroy (the standard UI path).

        Only ids are sent; file deletion is left off - these are fileless
        scenes by construction.
        """
        clean = [str(scene_id) for scene_id in scene_ids if str(scene_id)]
        if not clean:
            return
        self.gql(
            M_SCENES_DESTROY,
            {"input": {"ids": clean, "delete_file": False, "delete_generated": False}},
        )

    def destroy_scene(self, scene_id: str) -> None:
        """Delete a scene (used by the blocked-tags cleanup - fileless only)."""
        self.gql(M_SCENE_DESTROY, {"id": str(scene_id)})

    def find_scenes_by_ids(self, scene_ids: Sequence[str]) -> Dict[str, Dict[str, Any]]:
        """Scenes by id with title/date/performers/urls (outreach export)."""
        found: Dict[str, Dict[str, Any]] = {}
        ids = [str(i) for i in scene_ids]
        for start in range(0, len(ids), 200):
            chunk = [int(i) for i in ids[start : start + 200] if i.isdigit()]
            if not chunk:
                continue
            try:
                data = self.gql(Q_SCENES_BY_IDS, {"ids": chunk, "page": 1})
            except ApiError:
                # An older schema without the batch argument - fetch one by one.
                for scene_id in chunk:
                    scene = self.get_scene(str(scene_id))
                    if scene:
                        found[str(scene.get("id"))] = scene
                continue
            scenes = ((data.get("findScenes") or {}).get("scenes")) or []
            for scene in scenes:
                found[str(scene.get("id"))] = scene
        return found

    def create_scene(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        result = self.gql(M_SCENE_CREATE, {"input": payload})
        return result.get("sceneCreate") or {}

    def update_scene(self, scene_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        request = {"id": scene_id}
        request.update(payload)
        result = self.gql(M_SCENE_UPDATE, {"input": request})
        return result.get("sceneUpdate") or {}

    # ---------------------------------------------------------- job queue --

    def job_queue(self) -> List[Dict[str, Any]]:
        """Current Stash job queue (empty when the Jobs feature is off)."""
        data = self.gql(Q_JOB_QUEUE)
        jobs = data.get("jobQueue") or []
        return [job for job in jobs if isinstance(job, dict)]

    def run_plugin_task(self, task_name: str, args_map: Optional[Dict[str, Any]] = None) -> Optional[str]:
        """Queue one of this plugin's tasks on the Stash server.

        Returns the queued job id as text, or None when Stash did not accept
        the request. Used by the sync to chain the covers pass.
        """
        data = self.gql(
            M_RUN_PLUGIN_TASK,
            {"plugin_id": PLUGIN_ID, "task_name": task_name, "args_map": args_map or {}},
        )
        job_id = data.get("runPluginTask")
        return None if job_id is None else str(job_id)

    # ------------------------------------------------------------- pages --

    def scenes_page(self, scene_filter: Optional[Dict[str, Any]], page: int, per_page: int) -> Dict[str, Any]:
        data = self.gql(Q_SCENES_PAGE, {"scene_filter": scene_filter, "page": page, "per_page": per_page})
        return data.get("findScenes") or {"count": 0, "scenes": []}

    def scenes_page_missing_removed(
        self, scene_filter: Optional[Dict[str, Any]], page: int, per_page: int
    ) -> Dict[str, Any]:
        """Scene page with StashDB links for the Missing or Removed cleanup."""
        data = self.gql(
            Q_SCENES_PAGE_MISSING_REMOVED,
            {"scene_filter": scene_filter, "page": page, "per_page": per_page},
        )
        return data.get("findScenes") or {"count": 0, "scenes": []}

    def scenes_page_covers(self, scene_filter: Optional[Dict[str, Any]], page: int, per_page: int) -> Dict[str, Any]:
        """Scene page with the fields the covers pass needs (stash_ids)."""
        data = self.gql(Q_SCENES_PAGE_COVERS, {"scene_filter": scene_filter, "page": page, "per_page": per_page})
        return data.get("findScenes") or {"count": 0, "scenes": []}

    def scenes_page_studio_urls(
        self, scene_filter: Optional[Dict[str, Any]], page: int, per_page: int
    ) -> Dict[str, Any]:
        """Scene page with the studio's URLs, for the local rewrite pass."""
        data = self.gql(
            Q_SCENES_PAGE_STUDIO_URLS,
            {"scene_filter": scene_filter, "page": page, "per_page": per_page},
        )
        return data.get("findScenes") or {"count": 0, "scenes": []}

    def scenes_page_links(
        self, scene_filter: Optional[Dict[str, Any]], page: int, per_page: int
    ) -> Dict[str, Any]:
        """Scene page with the fields the link checker needs."""
        data = self.gql(
            Q_SCENES_PAGE_LINKS,
            {"scene_filter": scene_filter, "page": page, "per_page": per_page},
        )
        return data.get("findScenes") or {"count": 0, "scenes": []}

    def studios_page(self, studio_filter: Optional[Dict[str, Any]], page: int, per_page: int) -> Dict[str, Any]:
        data = self.gql(Q_STUDIOS_PAGE, {"studio_filter": studio_filter, "page": page, "per_page": per_page})
        return data.get("findStudios") or {"count": 0, "studios": []}

    def studios_missing_tag(self, studio_ids: Sequence[str], tag_id: str) -> List[str]:
        """Studio ids from the list that do not carry the tag yet."""
        missing: List[str] = []
        ids = [str(i) for i in studio_ids]
        for start in range(0, len(ids), 200):
            chunk = ids[start : start + 200]
            data = self.gql(Q_STUDIOS_BY_IDS, {"ids": chunk})
            studios = ((data.get("findStudios") or {}).get("studios")) or []
            for studio in studios:
                tag_ids = {str(t.get("id")) for t in studio.get("tags") or []}
                if str(tag_id) not in tag_ids:
                    missing.append(str(studio["id"]))
        return missing

    def bulk_scene_tags(self, scene_ids: Sequence[str], tag_id: str, mode: str) -> int:
        ids = [str(i) for i in scene_ids]
        total = 0
        for chunk_start in range(0, len(ids), 200):
            chunk = ids[chunk_start : chunk_start + 200]
            self.gql(
                M_BULK_SCENE_TAGS,
                {"input": {"ids": chunk, "tag_ids": {"ids": [str(tag_id)], "mode": mode}}},
            )
            total += len(chunk)
        return total

    def bulk_studio_tags(self, studio_ids: Sequence[str], tag_id: str, mode: str) -> int:
        ids = [str(i) for i in studio_ids]
        total = 0
        for chunk_start in range(0, len(ids), 200):
            chunk = ids[chunk_start : chunk_start + 200]
            self.gql(
                M_BULK_STUDIO_TAGS,
                {"input": {"ids": chunk, "tag_ids": {"ids": [str(tag_id)], "mode": mode}}},
            )
            total += len(chunk)
        return total


# --------------------------------------------------------------------------
# StashDB client
# --------------------------------------------------------------------------


class StashBoxClient(GraphQLClient):
    """GraphQL access to a StashDB (stash-box) instance with graceful
    degradation for slightly older schemas."""

    def __init__(
        self, endpoint: str, api_key: Optional[str], max_requests_per_minute: int = 60
    ) -> None:
        headers = {"User-Agent": USER_AGENT}
        if api_key:
            headers["ApiKey"] = api_key
        super().__init__(endpoint, extra_headers=headers)
        # Respect the rate limit configured for this stash-box in Stash.
        # StashDB's posted API rules ask for <= 60 requests/min by default;
        # 0/missing means the default, not "unlimited".
        try:
            rpm = int(max_requests_per_minute)
        except (TypeError, ValueError):
            rpm = 60
        if rpm <= 0:
            rpm = 60
        self.max_requests_per_minute = rpm
        self.min_interval = 60.0 / rpm
        self._last_request_at = 0.0
        self.scene_variant = 0  # index into the scenes query variants
        self.studio_query_variant = 0
        self.sub_studios_variant = 0
        self.include_studio_images = True  # studio/performer images in scene queries
        self._tag_id_cache: Dict[str, Optional[str]] = {}

    def throttle(self, extra_interval: float = 0.0) -> None:
        """Sleep until the next StashDB request slot and claim it.

        Shared by the GraphQL calls and the covers task's image downloads so
        one run never exceeds the configured requests/min across both. The
        optional ``extra_interval`` widens the gap for callers that want to
        sit a little under the budget (e.g. image fetches).
        """
        interval = max(self.min_interval, extra_interval)
        wait = interval - (time.monotonic() - self._last_request_at)
        if wait > 0:
            time.sleep(wait)
        self._last_request_at = time.monotonic()

    def gql(self, query: str, variables: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        self.throttle()
        return super().gql(query, variables)

    # ------------------------------------------------------------- scenes --

    def query_scenes(self, input_obj: Dict[str, Any]) -> Dict[str, Any]:
        # The sync no longer needs scene images - the covers pass fetches them
        # in its own rate-limited run - so the variants only degrade over
        # release_date / urls / updated. Studio and performer images ride
        # along when the schema has them (the sync uses them to fill studio
        # logos and performer photos); a schema without them flips the flag
        # off once and the sync keeps going without.
        variants = [
            (True, True, True),
            (False, True, True),
            (False, False, True),
            (False, False, False),
        ]
        last_error: Optional[Exception] = None

        while self.scene_variant < len(variants):
            include_release_date, urls_are_objects, include_updated = variants[self.scene_variant]
            query = build_box_scenes_query(
                include_release_date,
                urls_are_objects,
                False,
                include_updated,
                include_studio_images=self.include_studio_images,
            )
            try:
                data = self.gql(query, {"input": input_obj})
                return data.get("queryScenes") or {"count": 0, "scenes": []}
            except GraphQLResponseError as exc:
                message = str(exc)
                lowered = message.lower()
                last_error = exc
                if "release_date" in message and include_release_date:
                    self.scene_variant = 1
                    log_debug("StashDB schema has no release_date field; falling back to 'date'")
                    continue
                if "urls" in lowered and urls_are_objects:
                    self.scene_variant = 2
                    log_debug("StashDB schema returns scene urls as plain strings; adapting query")
                    continue
                if "updated" in lowered and "updated_at" not in lowered and include_updated:
                    self.scene_variant = 3
                    log_info(
                        "StashDB schema has no scene 'updated' field; incremental sync "
                        "will fall back to full walks"
                    )
                    continue
                if "images" in lowered and self.include_studio_images:
                    self.include_studio_images = False
                    log_debug(
                        "StashDB schema has no studio/performer images; adapting query"
                    )
                    continue
                raise
        raise ApiError(f"Unable to query StashDB scenes: {last_error}")

    def scene_images(self, scene_id: str) -> List[str]:
        """Image URLs of one stash-box scene (findScene), oldest first.

        Used by the covers pass to resolve a small missing set cheaply.
        A schema without scene images resolves to an empty list.
        """
        try:
            data = self.gql(BOX_QUERY_SCENE_IMAGES, {"id": scene_id})
        except GraphQLResponseError as exc:
            if "images" in str(exc).lower():
                log_debug("StashDB schema has no scene images; covers cannot be resolved")
                return []
            raise
        scene = data.get("findScene") or {}
        return [
            str(image["url"])
            for image in scene.get("images") or []
            if isinstance(image, dict) and image.get("url")
        ]

    def scene_image_page(self, input_obj: Dict[str, Any]) -> Dict[str, Any]:
        """One queryScenes page of scene ids + image URLs (covers pass)."""
        data = self.gql(BOX_QUERY_SCENE_IMAGE_PAGE, {"input": input_obj})
        return data.get("queryScenes") or {"count": 0, "scenes": []}

    def tag_id_by_name(self, name: str) -> Optional[str]:
        """Find a stash-box tag id by its exact name, cached per client."""
        clean = str(name or "").strip()
        key = clean.casefold()
        if not clean:
            return None
        if key in self._tag_id_cache:
            return self._tag_id_cache[key]
        data = self.gql(BOX_QUERY_TAG_BY_NAME, {"name": clean})
        tags = (data.get("queryTags") or {}).get("tags") or []
        found: Optional[str] = None
        for tag in tags:
            if (
                isinstance(tag, dict)
                and str(tag.get("name") or "").strip().casefold() == key
                and tag.get("id") is not None
            ):
                found = str(tag["id"])
                break
        self._tag_id_cache[key] = found
        return found

    def sub_studio_count(self, studio_id: str) -> Optional[int]:
        """Number of sub-studios of one stash-box studio (None when the
        schema has no findStudio query).

        The SMASH page cannot tell studios from networks (its own stash-box
        search is blocked by Stash's CSP), so the worth-it probe uses this
        to pick the network count semantics server-side.
        """
        try:
            data = self.gql(BOX_QUERY_SUB_STUDIO_COUNT, {"id": studio_id})
        except GraphQLResponseError as exc:
            message = str(exc).lower()
            if "findstudio" in message or "sub_st" in message:
                log_debug(
                    "StashDB schema has no sub-studio counts; "
                    "studios are counted directly"
                )
                return None
            raise
        studio = data.get("findStudio") or {}
        block = studio.get("sub_studios") or {}
        try:
            return int(block.get("count") or 0)
        except (TypeError, ValueError):
            return 0

    def studio_image_url(self, studio_id: str) -> Optional[str]:
        """First image URL of one stash-box studio (None when it has none).

        Used by the covered-studios backfill to resolve a missing logo.
        Schemas without the studio images field resolve to None.
        """
        try:
            data = self.gql(BOX_QUERY_STUDIO_IMAGES, {"id": studio_id})
        except GraphQLResponseError as exc:
            message = str(exc).lower()
            if "images" in message:
                log_debug("StashDB schema has no studio images; studio logos cannot be resolved")
                return None
            if "findstudio" in message:
                log_debug("StashDB schema has no findStudio query; studio logos cannot be resolved")
                return None
            raise
        studio = data.get("findStudio") or {}
        for image in studio.get("images") or []:
            if isinstance(image, dict) and image.get("url"):
                return str(image["url"])
        return None

    def performer_image_url(self, performer_id: str) -> Optional[str]:
        """First image URL of one stash-box performer (None when it has none).

        Used by the performer photos pass. Schemas without the performer
        images field resolve to None.
        """
        try:
            data = self.gql(BOX_QUERY_PERFORMER_IMAGES, {"id": performer_id})
        except GraphQLResponseError as exc:
            message = str(exc).lower()
            if "images" in message:
                log_debug("StashDB schema has no performer images; photos cannot be resolved")
                return None
            if "findperformer" in message:
                log_debug("StashDB schema has no findPerformer query; photos cannot be resolved")
                return None
            raise
        performer = data.get("findPerformer") or {}
        for image in performer.get("images") or []:
            if isinstance(image, dict) and image.get("url"):
                return str(image["url"])
        return None

    # ------------------------------------------------------------ studios --

    def query_studios(self, term: str, page: int = 1, per_page: int = 25) -> Dict[str, Any]:
        """Search studios by name/aliases. Returns {"count", "studios"}."""
        if self.studio_query_variant == 0:
            try:
                data = self.gql(BOX_QUERY_STUDIOS_V1, {"term": term, "page": page, "per_page": per_page})
                return data.get("queryStudios") or {"count": 0, "studios": []}
            except GraphQLResponseError as exc:
                message = str(exc)
                if "sub_studios" in message:
                    self.studio_query_variant = 1
                elif "names" in message or "queryStudios" in message or "StudioQueryInput" in message:
                    self.studio_query_variant = 2
                else:
                    raise
                log_debug(f"Adapting StashDB studio search after schema mismatch: {message}")

        if self.studio_query_variant == 1:
            try:
                data = self.gql(BOX_QUERY_STUDIOS_V2, {"term": term, "page": page, "per_page": per_page})
                return data.get("queryStudios") or {"count": 0, "studios": []}
            except GraphQLResponseError as exc:
                message = str(exc)
                if "names" in message or "queryStudios" in message or "StudioQueryInput" in message:
                    self.studio_query_variant = 2
                else:
                    raise

        data = self.gql(BOX_QUERY_STUDIOS_V3, {"term": term, "limit": per_page})
        studios = data.get("searchStudio") or []
        return {"count": len(studios), "studios": studios}

    def get_sub_studios(self, studio_id: str) -> Dict[str, Any]:
        """Sub-studios of a studio (paged), plus the studio's box parent.

        Returns ``{"studios": [...], "parent": {"id", "name"} | None}``. The
        parent lets the caller tell a mis-picked sub-studio (no children of
        its own, but a network above it) from a genuine standalone studio.
        """
        studios: List[Dict[str, Any]] = []
        if self.sub_studios_variant == 1:
            data = self.gql(BOX_QUERY_SUB_STUDIOS_V2, {"id": studio_id})
            studio = data.get("findStudio") or {}
            return {
                "studios": (studio.get("child_studios") or [])[:500],
                "parent": studio.get("parent"),
            }

        try:
            page = 1
            parent: Optional[Dict[str, Any]] = None
            while page <= 20:
                data = self.gql(
                    BOX_QUERY_SUB_STUDIOS_V1,
                    {"id": studio_id, "page": page, "per_page": 100},
                )
                studio = data.get("findStudio") or {}
                parent = studio.get("parent")
                block = studio.get("sub_studios") or {}
                studios.extend(block.get("studios") or [])
                count = block.get("count") or 0
                if len(studios) >= count or not block.get("studios"):
                    break
                page += 1
            return {"studios": studios, "parent": parent}
        except GraphQLResponseError as exc:
            if "sub_studios" in str(exc):
                self.sub_studios_variant = 1
                log_debug("StashDB schema has no sub_studios field; falling back to child_studios")
                return self.get_sub_studios(studio_id)
            raise

    # ----------------------------------------------------------- url edits --

    def query_scene_urls(self, scene_id: str) -> List[Dict[str, Any]]:
        """URLs of a stash-box scene as [{url, site_id, site_name}]."""
        try:
            data = self.gql(Q_BOX_SCENE_URLS, {"id": scene_id})
            found = data.get("findScene") or {}
            result: List[Dict[str, Any]] = []
            for entry in found.get("urls") or []:
                if isinstance(entry, dict) and entry.get("url"):
                    site = entry.get("site") or {}
                    result.append(
                        {
                            "url": str(entry["url"]),
                            "site_id": str(site.get("id") or "") or None,
                            "site_name": site.get("name"),
                        }
                    )
                elif isinstance(entry, str) and entry.strip():
                    result.append({"url": entry.strip(), "site_id": None, "site_name": None})
            return result
        except GraphQLResponseError as exc:
            if "urls" not in str(exc):
                raise
            log_debug("StashDB schema returns urls as plain strings; adapting")
            data = self.gql(Q_BOX_SCENE_URLS_STRINGS, {"id": scene_id})
            found = data.get("findScene") or {}
            return [
                {"url": str(entry), "site_id": None, "site_name": None}
                for entry in found.get("urls") or []
                if isinstance(entry, str) and entry.strip()
            ]

    def query_sites(self) -> List[Dict[str, Any]]:
        """The stash-box site registry (for URLInput site ids)."""
        data = self.gql(Q_BOX_SITES)
        return ((data.get("querySites") or {}).get("sites")) or []

    def submit_scene_edit(
        self, scene_id: str, urls: List[Dict[str, str]], comment: str
    ) -> Dict[str, Any]:
        """Submit a MODIFY edit replacing the scene's URL list."""
        data = self.gql(
            M_BOX_SCENE_EDIT,
            {
                "input": {
                    "edit": {"id": scene_id, "operation": "MODIFY", "comment": comment},
                    "details": {"urls": urls},
                },
            },
        )
        return data.get("sceneEdit") or {}


def normalize_box_scene(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize a raw StashDB scene dict to the shape the importer uses."""
    date = raw.get("release_date") or raw.get("date") or None
    if date and not DATE_RE.match(str(date)):
        date = str(date)[:10]
        if not DATE_RE.match(date):
            date = None

    urls: List[str] = []
    for candidate in raw.get("urls") or []:
        if isinstance(candidate, dict):
            candidate = candidate.get("url")
        if isinstance(candidate, str) and candidate.strip():
            clean = candidate.strip()
            if clean not in urls:
                urls.append(clean)

    cover_url: Optional[str] = None
    for image in raw.get("images") or []:
        if isinstance(image, dict) and image.get("url"):
            cover_url = str(image["url"])
            break

    performers: List[Dict[str, str]] = []
    seen_performers: Set[str] = set()
    for appearance in raw.get("performers") or []:
        performer = (appearance or {}).get("performer") or {}
        performer_id = performer.get("id")
        if performer_id and str(performer_id) not in seen_performers:
            seen_performers.add(str(performer_id))
            performers.append(
                {
                    "id": str(performer_id),
                    "name": performer.get("name") or f"Performer {performer_id}",
                    "image": box_image_url(performer),
                }
            )

    tags: List[Dict[str, str]] = []
    seen_tags: Set[str] = set()
    for tag in raw.get("tags") or []:
        tag_id = tag.get("id")
        if tag_id and str(tag_id) not in seen_tags:
            seen_tags.add(str(tag_id))
            tags.append({"id": str(tag_id), "name": tag.get("name") or f"Tag {tag_id}"})

    studio = raw.get("studio") or None
    studio_urls: List[str] = []
    if isinstance(studio, dict):
        for candidate in studio.get("urls") or []:
            if isinstance(candidate, dict):
                candidate = candidate.get("url")
            if isinstance(candidate, str) and candidate.strip():
                studio_urls.append(candidate.strip())

    return {
        "id": str(raw.get("id") or ""),
        "title": (raw.get("title") or "").strip() or None,
        "details": (raw.get("details") or "").strip() or None,
        "code": (raw.get("code") or "").strip() or None,
        "date": date,
        "updated": raw.get("updated"),
        "urls": urls,
        "cover_url": cover_url,
        "studio": studio,
        "studio_urls": studio_urls,
        "performers": performers,
        "tags": tags,
    }


def box_studio_urls(box_studio: Optional[Dict[str, Any]]) -> List[str]:
    """Site URLs of a StashDB studio dict (handles string and object forms)."""
    if not isinstance(box_studio, dict):
        return []
    urls: List[str] = []
    for candidate in box_studio.get("urls") or []:
        if isinstance(candidate, dict):
            candidate = candidate.get("url")
        if isinstance(candidate, str) and candidate.strip():
            clean = candidate.strip()
            if clean not in urls:
                urls.append(clean)
    return urls


def box_image_url(box_item: Optional[Dict[str, Any]]) -> str:
    """First image URL of a StashDB studio/performer dict ("" when none).

    The URL is handed to Stash as-is (studioUpdate / performerUpdate
    ``image``) - Stash downloads and stores the image itself.
    """
    if not isinstance(box_item, dict):
        return ""
    for image in box_item.get("images") or []:
        if isinstance(image, dict) and image.get("url"):
            return str(image["url"]).strip()
    return ""


def has_custom_image(entity: Dict[str, Any]) -> bool:
    """True when a local studio/performer has its own image.

    ``image_path`` is always set - without a custom image Stash points it
    at the placeholder (``...&default=true``), so that marker decides.
    """
    path = str(entity.get("image_path") or "")
    return bool(path) and "default=true" not in path


def studio_name_slug(name: str) -> str:
    """Site slug for a studio name: letters and digits only.

    Sub-sites of a bundle filter on the site's domain name (e.g.
    ``adultprime.com/studios/videos?website=Damntight``), which is the
    studio name with the spaces and punctuation dropped; the sites match it
    without regard to case.
    """
    return re.sub(r"[^0-9A-Za-z]", "", name or "")


def render_studio_url_template(template: str, name: str) -> Optional[str]:
    """Fill a studio-page URL template's placeholders for one studio.

    ``{name}`` becomes the URL-encoded studio name and ``{slug}`` the name
    with the spaces and punctuation dropped (also URL-encoded). Returns
    None when the template or name is empty, or nothing usable comes out.
    """
    if not template or not name:
        return None
    url = template.replace("{name}", quote(name, safe="")).replace(
        "{slug}", quote(studio_name_slug(name), safe="")
    )
    return url.strip() or None


# --------------------------------------------------------------------------
# Options & state
# --------------------------------------------------------------------------

WATERMARK_SETTING = "sync_watermarks"
# Scenes edited on StashDB between the start of one run and the next are
# covered by overlapping the new watermark with the previous run start.
WATERMARK_OVERLAP = timedelta(minutes=15)

# StashDB submission queue (queued from the Broken or missing links panel and
# processed by the "Submit StashDB Updates" task). The browser cannot reach
# StashDB directly (Stash's CSP blocks it), so the task does the submission.
STASHDB_QUEUE_SETTING = "stashdb_queue"
STASHDB_SUBMISSIONS_SETTING = "stashdb_submissions"
STASHDB_MAX_ATTEMPTS = 5

# Scenes whose watch link is verified gone from the studio's site ("Link not
# present" in the Broken or missing links panel). The panel keeps the list in
# this setting; the export task writes it to smash_known_missing_links.{json,
# csv,txt} for studio outreach.
KNOWN_MISSING_SETTING = "known_missing_links"

# Scenes flagged as broken by hand from the scene page's "Report broken link"
# button. The UI applies the matching link-state tag (Off-site link / No
# link) at flag time and keeps the record here; the tag reconcile leaves
# those tags alone while the flag is set (a manual override - the scene-page
# button clears both the flag and the tags again).
FLAGGED_LINKS_SETTING = "flagged_links"


def parse_timestamp(value: Any) -> Optional[datetime]:
    """Parse an ISO-8601 timestamp (Stash/StashDB ``...Z`` form) to UTC."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def format_timestamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def watermark_key(endpoint: str, box_id: str) -> str:
    """Composite key for one sync target in the sync_watermarks setting."""
    return f"{endpoint}|{box_id}"


def parse_sync_watermarks(raw: Any) -> Dict[str, str]:
    """Parse the ``sync_watermarks`` plugin setting (JSON string or dict)."""
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except ValueError:
            log_warning("sync_watermarks is not valid JSON; starting from a clean slate")
            return {}
    if not isinstance(raw, dict):
        return {}
    watermarks: Dict[str, str] = {}
    for key, value in raw.items():
        if isinstance(value, str) and value.strip():
            watermarks[str(key)] = value.strip()
    return watermarks


def parse_last_report(raw: Any) -> Optional[Dict[str, Any]]:
    """Parse the stored ``last_sync_report`` setting, if it is a JSON object."""
    if isinstance(raw, dict):
        report = raw
    elif isinstance(raw, str) and raw.strip():
        try:
            report = json.loads(raw)
        except ValueError:
            return None
    else:
        return None
    return report if isinstance(report, dict) else None


@dataclass
class SyncOptions:
    mode: str = "sync"
    dry_run: bool = False
    full: bool = False  # ignore stored watermarks and walk the whole catalog
    only_target: Optional[str] = None  # sync only this studio/network (StashDB box id)
    limit: int = 0  # max scenes per studio per run; 0 = no limit
    only_after: Optional[str] = None
    subscribed_tag_name: str = "Subscribed"
    missing_tag_name: str = "Missing"
    locked_tag_name: str = "Locked"
    offsite_tag_name: str = "Off-site link"
    nolink_tag_name: str = "No link"
    dead_link_tag_name: str = "Dead link"
    skip_missing_removed: bool = True
    blocked_tag_name: str = "Blocked"
    blocked_tags: List[Dict[str, str]] = field(default_factory=list)
    # Scenes flagged from the scene page ("Report broken link"): the UI puts
    # the link-state tag on and records the flag; the reconcile keeps the
    # tags while a flag is set (see reconcile_tags).
    flagged_links: List[Dict[str, Any]] = field(default_factory=list)
    export_path: str = ""
    tag_enabled: bool = True
    auto_covers: bool = True  # chain the "Fetch Cover Images" task after a sync
    auto_performer_images: bool = True  # chain the performer photos pass after a sync
    max_pages: int = 0  # 0 = auto (600 pages when unlimited, else 50)
    box_page_size: int = 100  # stash-box max page size
    url_rewrites: List[Dict[str, Any]] = field(default_factory=list)
    # One-shot submission args (task_args scene_id/url) - unused for other modes.
    submit_scene_id: Optional[str] = None
    submit_url: Optional[str] = None
    # One-shot worth-it probe args (task_args box_id/kind/since/request_id,
    # or a manual --mode probe run with --target as the box id) - unused for
    # other modes.
    probe_box_id: Optional[str] = None
    probe_kind: str = "studio"
    probe_since: Optional[str] = None
    probe_request_id: Optional[str] = None
    # Manual link check (mode "links"): local studio scope, depth, batch and
    # force flag. The task queues a small batch from the page.
    link_studio_id: Optional[str] = None
    link_depth: int = 0
    link_batch: int = LINK_CHECK_DEFAULT_BATCH
    link_force: bool = False
    # Optional cleanup scope (mode "cleanup_missing"): local studio id.
    cleanup_studio_id: Optional[str] = None

    @staticmethod
    def _as_bool(value: Any, default: bool = False) -> bool:
        if value is None:
            return default
        if isinstance(value, bool):
            return value
        return str(value).strip().lower() in ("1", "true", "yes", "on")

    @classmethod
    def from_sources(
        cls, cli: argparse.Namespace, task_args: Dict[str, Any], settings: Dict[str, Any]
    ) -> "SyncOptions":
        options = cls()

        mode = cli.mode or task_args.get("mode") or "sync"
        options.mode = str(mode).strip().lower()

        options.dry_run = bool(cli.dry_run) or cls._as_bool(task_args.get("dry_run"), False)

        options.full = bool(cli.full) or cls._as_bool(task_args.get("full"), False)

        target_raw = cli.target or task_args.get("target") or ""
        options.only_target = str(target_raw).strip() or None

        limit_raw = cli.limit if cli.limit is not None else task_args.get("limit", settings.get("max_scenes_per_studio", 0))
        if options.mode in ("covers", "performers"):
            # Covers/performer mode: only an explicit limit caps the run. The
            # sync's per-studio import setting must not throttle image fetching.
            limit_raw = cli.limit if cli.limit is not None else task_args.get("limit", 0)
        if options.mode == "links":
            # Link checks are a fixed-size batch: the page's "check next N"
            # button and the link_check_batch setting decide, not the import
            # cap.
            limit_raw = (
                cli.limit
                if cli.limit is not None
                else task_args.get("limit", settings.get("link_check_batch", LINK_CHECK_DEFAULT_BATCH))
            )
        try:
            options.limit = int(limit_raw)
        except (TypeError, ValueError):
            options.limit = 0
        if options.limit <= 0:
            options.limit = 0  # 0 means "no limit"

        after_raw = cli.after or task_args.get("only_after") or task_args.get("after") or settings.get("only_after") or ""
        after_raw = str(after_raw).strip()
        options.only_after = after_raw if DATE_RE.match(after_raw) else None

        tag_name = cli.tag_name or task_args.get("tag_name") or settings.get("subscribed_tag_name") or "Subscribed"
        options.subscribed_tag_name = str(tag_name).strip() or "Subscribed"

        missing_name = (
            cli.missing_tag_name
            or task_args.get("missing_tag_name")
            or settings.get("missing_tag_name")
            or "Missing"
        )
        options.missing_tag_name = str(missing_name).strip() or "Missing"

        locked_name = (
            cli.locked_tag_name
            or task_args.get("locked_tag_name")
            or settings.get("locked_tag_name")
            or "Locked"
        )
        options.locked_tag_name = str(locked_name).strip() or "Locked"

        offsite_name = (
            cli.offsite_tag_name
            or task_args.get("offsite_tag_name")
            or settings.get("offsite_tag_name")
            or "Off-site link"
        )
        options.offsite_tag_name = str(offsite_name).strip() or "Off-site link"

        nolink_name = (
            cli.nolink_tag_name
            or task_args.get("nolink_tag_name")
            or settings.get("nolink_tag_name")
            or "No link"
        )
        options.nolink_tag_name = str(nolink_name).strip() or "No link"

        # An explicitly cleared setting disables the dead-link tag; an unset
        # one keeps the default name.
        dead_name: Any = cli.dead_link_tag_name
        if dead_name is None:
            dead_name = task_args.get("dead_link_tag_name")
        if dead_name is None:
            dead_name = settings.get("dead_link_tag_name", "Dead link")
        options.dead_link_tag_name = str(dead_name if dead_name is not None else "Dead link").strip()

        # Built in: skip StashDB scenes whose editorial tag says the scene is
        # gone (missing/removed). The tag name itself is StashDB's; settings
        # only switch the behaviour off if someone wants those imports.
        options.skip_missing_removed = cls._as_bool(settings.get("skip_missing_removed"), True)

        blocked_name = (
            cli.blocked_tag_name
            or task_args.get("blocked_tag_name")
            or settings.get("blocked_tag_name")
            or "Blocked"
        )
        options.blocked_tag_name = str(blocked_name).strip() or "Blocked"
        options.blocked_tags = parse_blocked_tags(settings.get("blocked_tags"))

        # Scenes flagged as broken by hand from the scene page. The UI keeps
        # the record; the reconcile only needs the scene ids.
        options.flagged_links = parse_json_dict_list(
            settings.get(FLAGGED_LINKS_SETTING), FLAGGED_LINKS_SETTING
        )

        options.export_path = str(cli.export_path or settings.get("export_path") or "").strip()

        options.tag_enabled = cls._as_bool(settings.get("tag_scenes"), True)
        options.url_rewrites = parse_url_rewrites(settings.get("stream_url_rewrites"))
        if cls._as_bool(task_args.get("no_tags"), False):
            options.tag_enabled = False

        options.auto_covers = cls._as_bool(settings.get("auto_covers"), True)
        if "auto_covers" in task_args:
            options.auto_covers = cls._as_bool(task_args.get("auto_covers"), options.auto_covers)

        options.auto_performer_images = cls._as_bool(settings.get("auto_performer_images"), True)
        if "auto_performer_images" in task_args:
            options.auto_performer_images = cls._as_bool(
                task_args.get("auto_performer_images"), options.auto_performer_images
            )

        scene_arg = task_args.get("scene_id")
        options.submit_scene_id = str(scene_arg).strip() if scene_arg else None
        url_arg = task_args.get("url")
        options.submit_url = str(url_arg).strip() if url_arg else None

        box_arg = task_args.get("box_id")
        probe_box = str(box_arg).strip() if box_arg else (cli.target or "")
        options.probe_box_id = probe_box or None
        kind_arg = str(task_args.get("kind") or "").strip().lower()
        options.probe_kind = "network" if kind_arg == "network" else "studio"
        since_arg = str(task_args.get("since") or "").strip()
        options.probe_since = since_arg if DATE_RE.match(since_arg) else None
        request_arg = task_args.get("request_id")
        options.probe_request_id = str(request_arg).strip() if request_arg else None

        studio_arg = cli.link_studio_id or task_args.get("studio_id")
        options.link_studio_id = str(studio_arg).strip() if studio_arg else None
        cleanup_arg = getattr(cli, "cleanup_studio_id", None) or task_args.get("studio_id")
        options.cleanup_studio_id = str(cleanup_arg).strip() if cleanup_arg else None
        try:
            depth_arg = int(task_args.get("depth", 0))
        except (TypeError, ValueError):
            depth_arg = 0
        options.link_depth = -1 if depth_arg < 0 else 0
        options.link_force = bool(cli.force) or cls._as_bool(task_args.get("force"), False)
        if options.mode == "links":
            options.link_batch = max(1, min(options.limit or LINK_CHECK_DEFAULT_BATCH, LINK_CHECK_MAX_BATCH))
            if not options.link_studio_id:
                options.limit = options.link_batch

        if cli.max_pages:
            options.max_pages = int(cli.max_pages)

        return options


@dataclass
class BoxFetchResult:
    """Outcome of one target's StashDB fetch."""

    box_count: int
    scenes: List[Dict[str, Any]]
    incremental: bool
    watermark: Optional[str]
    complete: bool


def parse_state(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        state = raw
    elif isinstance(raw, str) and raw.strip():
        try:
            state = json.loads(raw)
        except ValueError:
            raise ApiError("The stored subscription state is not valid JSON. Open the SMASH page and re-save it.")
    else:
        state = {}
    if not isinstance(state, dict):
        state = {}
    accounts = state.get("accounts")
    if not isinstance(accounts, list):
        state["accounts"] = []
    return state


def parse_stashdb_queue(raw: Any) -> List[Dict[str, Any]]:
    """Parse the `stashdb_queue` plugin setting (JSON string or list)."""
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except ValueError:
            log_warning("stashdb_queue is not valid JSON; ignoring it")
            return []
    if not isinstance(raw, list):
        return []
    entries: List[Dict[str, Any]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        scene_id = str(entry.get("scene_id") or "").strip()
        url = str(entry.get("url") or "").strip()
        if not scene_id or not url:
            continue
        try:
            attempts = int(entry.get("attempts") or 0)
        except (TypeError, ValueError):
            attempts = 0
        entries.append(
            {
                "scene_id": scene_id,
                "url": url,
                "queued_at": entry.get("queued_at"),
                "attempts": attempts,
            }
        )
    return entries


def probe_cache_key(box_id: str, kind: str, since: Optional[str]) -> str:
    """Key for one worth-it stats entry in the stashdb_stats setting."""
    return f"{box_id}|{kind}|{since or ''}"


def probe_days_ago_iso(days: int) -> str:
    """YYYY-MM-DD `days` ago (UTC) for the date GREATER_THAN filters."""
    return time.strftime("%Y-%m-%d", time.gmtime(time.time() - days * 86400))


def _probe_entry_at(value: Any) -> int:
    """The `at` timestamp of a stashdb_stats entry, defensively parsed."""
    if not isinstance(value, dict):
        return 0
    try:
        return int(value.get("at") or 0)
    except (TypeError, ValueError):
        return 0


def merge_probe_cache(raw: Any, key: str, entry: Dict[str, Any]) -> Dict[str, Any]:
    """Parse + prune + insert one worth-it stats entry (stashdb_stats)."""
    parsed: Any = {}
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except ValueError:
            log_warning("stashdb_stats is not valid JSON; rebuilding it")
    elif isinstance(raw, dict):
        parsed = raw
    cache: Dict[str, Any] = {}
    if isinstance(parsed, dict):
        now = int(time.time())
        for cached_key, value in parsed.items():
            if now - _probe_entry_at(value) <= PROBE_MAX_AGE_SECONDS:
                cache[str(cached_key)] = value
    cache[key] = entry
    if len(cache) > PROBE_MAX_ENTRIES:
        newest = sorted(cache.items(), key=lambda item: _probe_entry_at(item[1]), reverse=True)
        cache = dict(newest[:PROBE_MAX_ENTRIES])
    return cache


def parse_json_dict_list(raw: Any, label: str) -> List[Dict[str, Any]]:
    """Parse a plugin setting that holds a JSON list of objects."""
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except ValueError:
            log_warning(f"{label} is not valid JSON; ignoring it")
            return []
    if not isinstance(raw, list):
        return []
    return [entry for entry in raw if isinstance(entry, dict)]


def _site_id_for_url(url: str, sites: Sequence[Dict[str, Any]]) -> str:
    """First stash-box site whose regex matches the URL, or ''."""
    for site in sites:
        regex = str(site.get("regex") or "").strip()
        if not regex:
            continue
        try:
            if re.search(regex, url):
                return str(site.get("id") or "")
        except re.error:
            continue
    return ""


def parse_account_date(value: Any) -> Optional[date]:
    """Parse a YYYY-MM-DD account expiry date; None when absent or invalid."""
    if value is None:
        return None
    text = str(value).strip()
    if not DATE_RE.match(text):
        return None
    try:
        return datetime.strptime(text, "%Y-%m-%d").date()
    except ValueError:
        return None


def account_status(account: Dict[str, Any], now: Optional[date] = None) -> Dict[str, Any]:
    """Derive an account's subscription status from its expiry date.

    ``status`` is one of:

    * ``lifetime`` - no (or invalid) expiry date; the subscription never ends.
    * ``active``   - more than ``remind_days`` left.
    * ``expiring`` - expires within ``remind_days`` (inclusive of today).
    * ``expired``  - the expiry date has passed.

    A subscription is still valid on its expiry day (end-of-day semantics).
    """
    today = now or date.today()
    expires = parse_account_date(account.get("expires_at"))
    try:
        remind_days = int(account.get("remind_days"))
    except (TypeError, ValueError):
        remind_days = DEFAULT_REMIND_DAYS
    if remind_days < 0:
        remind_days = DEFAULT_REMIND_DAYS
    renew_url = str(account.get("renew_url") or "").strip() or None

    status: Dict[str, Any] = {
        "expires_at": expires.isoformat() if expires else None,
        "renew_url": renew_url,
        "remind_days": remind_days,
        "days_left": None,
        "status": "lifetime",
    }
    if expires is not None:
        days_left = (expires - today).days
        status["days_left"] = days_left
        if days_left < 0:
            status["status"] = "expired"
        elif days_left <= remind_days:
            status["status"] = "expiring"
        else:
            status["status"] = "active"
    return status


def entry_status(entry: Dict[str, Any], account: Dict[str, Any], now: Optional[date] = None) -> Dict[str, Any]:
    """Effective subscription status for one entry inside an account.

    An entry can override the account's expiry:

    * ``expires_at`` absent/empty - follow the account's expiry.
    * ``expires_at: "lifetime"``  - never expires, whatever the account says.
    * ``expires_at: YYYY-MM-DD``  - expires on that date.

    ``remind_days`` and ``renew_url`` fall back to the account's when the
    entry does not set them.
    """
    raw = entry.get("expires_at")
    text = str(raw).strip() if raw is not None else ""
    if not text:
        return account_status(account, now)
    if text.lower() == "lifetime":
        return account_status({}, now)
    merged: Dict[str, Any] = {"expires_at": text}
    merged["remind_days"] = entry.get("remind_days")
    if merged["remind_days"] is None:
        merged["remind_days"] = account.get("remind_days")
    renew = str(entry.get("renew_url") or "").strip() or str(account.get("renew_url") or "").strip()
    if renew:
        merged["renew_url"] = renew
    return account_status(merged, now)


def collect_targets(state: Dict[str, Any], include_covered: bool = False) -> List[Dict[str, Any]]:
    """Flatten accounts/studios state into enabled sync targets.

    ``include_covered`` also yields one target per sub-studio of an enabled
    network (normally covered by the network target and therefore left out).
    The sync dropdown lists those, so a single sub-studio can be picked and
    resolved here.
    """
    targets: List[Dict[str, Any]] = []
    seen: Set[Tuple[str, str]] = set()

    for account in state.get("accounts") or []:
        if not isinstance(account, dict) or account.get("enabled") is False:
            continue
        account_name = (account.get("name") or "").strip() or "Subscription"
        entries = [e for e in (account.get("studios") or []) if isinstance(e, dict) and e.get("box_id")]
        enabled_parents = {str(e["box_id"]) for e in entries if e.get("kind") == "parent" and e.get("enabled")}
        # Sub-studios switched off are skipped when a network's child list is
        # expanded into individual targets.
        disabled_children = {
            str(e["box_id"])
            for e in entries
            if e.get("kind") == "child" and e.get("enabled") is False and e.get("box_id")
        }
        # Per-studio page-link overrides (account -> {box_id: url}); win over
        # the account's studio_url_template for that studio.
        studio_links = account.get("studio_links")
        overrides: Dict[str, str] = {}
        if isinstance(studio_links, dict):
            for box_id, url in studio_links.items():
                clean = str(url or "").strip()
                if str(box_id or "").strip() and clean:
                    overrides[str(box_id)] = clean
        template = str(account.get("studio_url_template") or "").strip() or None

        def add_target(
            entry: Dict[str, Any],
            box_id: str,
            name: str,
            kind: str,
            parent_box_id: Optional[str],
            parent_name: Optional[str],
            excluded: Optional[List[str]] = None,
            covered: Optional[Set[str]] = None,
        ) -> None:
            key = (kind, box_id)
            if key in seen:
                return
            seen.add(key)
            targets.append(
                {
                    "kind": "network" if kind == "parent" else "studio",
                    "box_id": box_id,
                    "name": name,
                    "account_name": account_name,
                    "account_id": str(account.get("id") or account_name),
                    "account": account,
                    "entry": entry,
                    "parent_box_id": parent_box_id or None,
                    "parent_name": parent_name or None,
                    "excluded_box_ids": list(excluded or []),
                    "child_count": len(entry.get("children") or []) if kind == "parent" else 0,
                    "via_member": bool(entry.get("via_member")),
                    "member_host": str(account.get("member_host") or "").strip() or None,
                    "studio_url_template": template,
                    "studio_url_overrides": overrides,
                    "covered_box_ids": set(covered) if covered is not None else {box_id},
                }
            )

        for entry in entries:
            if not entry.get("enabled"):
                continue
            kind = "parent" if entry.get("kind") == "parent" else "child"
            entry_id = str(entry["box_id"])
            name = (entry.get("name") or "").strip() or entry_id
            parent_id = str(entry.get("parent_box_id") or "")
            if kind == "child" and parent_id in enabled_parents and not include_covered:
                continue  # already covered by the enabled network
            excluded: List[str] = []
            # The studios this target covers (itself + a network's sub-studios)
            # are the ones that get the account's studio-page link.
            covered: Set[str] = {entry_id}
            if kind == "parent":
                for child in entry.get("children") or []:
                    if isinstance(child, dict) and child.get("box_id"):
                        covered.add(str(child["box_id"]))
                excluded = [
                    str(child.get("box_id"))
                    for child in entries
                    if child.get("kind") == "child"
                    and child.get("enabled") is False
                    and str(child.get("parent_box_id") or "") == entry_id
                    and child.get("box_id")
                ]
            add_target(
                entry,
                entry_id,
                name,
                kind,
                parent_id or None,
                (entry.get("parent_name") or "").strip() or None,
                excluded=excluded,
                covered=covered,
            )
            if kind == "parent" and include_covered:
                for child in entry.get("children") or []:
                    if not isinstance(child, dict) or not child.get("box_id"):
                        continue
                    child_id = str(child["box_id"])
                    if child_id in disabled_children:
                        continue
                    add_target(
                        entry,
                        child_id,
                        (child.get("name") or "").strip() or child_id,
                        "child",
                        entry_id,
                        name,
                    )
    return targets


def collect_ok_hosts(state: Dict[str, Any], settings: Optional[Dict[str, Any]]) -> Set[str]:
    """Hosts a watch link may legitimately open besides the studio's own.

    Covers the user's stream_url_rewrites targets and the member-area hosts of
    entries flagged "via member" - URLs already routed through those are fine.
    """
    hosts: Set[str] = set()
    for rule in parse_url_rewrites((settings or {}).get("stream_url_rewrites")):
        set_host = str(rule.get("set_host") or "").strip().lower()
        if set_host:
            hosts.add(set_host)
        target_host = _host_of(str(rule.get("target") or ""))
        if target_host:
            hosts.add(target_host)
    for target in collect_targets(state):
        if target.get("via_member") and target.get("member_host"):
            hosts.add(str(target["member_host"]).strip().lower())
    return hosts


# --------------------------------------------------------------------------
# Sync engine
# --------------------------------------------------------------------------


class SyncEngine:
    def __init__(
        self,
        stash: StashClient,
        box: Optional[StashBoxClient],
        options: SyncOptions,
        state: Dict[str, Any],
        watermarks: Optional[Dict[str, str]] = None,
        last_report: Optional[Dict[str, Any]] = None,
    ) -> None:
        self.stash = stash
        self.box = box
        self.options = options
        self.state = state
        self.endpoint = box.url if box else DEFAULT_STASHDB_ENDPOINT

        self._studio_id_cache: Dict[Tuple[str, str], Optional[str]] = {}
        self._performer_id_cache: Dict[Tuple[str, str], Optional[str]] = {}
        # StashDB studio image URL per box studio id (queried once per run).
        self._studio_image_cache: Dict[str, Optional[str]] = {}
        # Member-area host of the target currently being processed (set in
        # run_target when the entry is flagged "via member").
        self._active_member_host: Optional[str] = None
        # Studio-page link settings of the account being processed: a URL
        # template plus per-studio overrides, applied to the URLs of the
        # studios the target covers.
        self._active_studio_url_template: Optional[str] = None
        self._active_studio_url_overrides: Dict[str, str] = {}
        self._active_covered_box_ids: Set[str] = set()

        # Blocked tags, matched by name against StashDB scene tags at import
        # (case-insensitive). The cleanup of already-imported scenes happens
        # in reconcile_tags.
        self.blocked_tag_names: Set[str] = {
            str(entry.get("name") or "").strip().casefold()
            for entry in self.options.blocked_tags
            if str(entry.get("name") or "").strip()
        }

        # Incremental sync state: per-target StashDB watermarks + the last
        # saved report (used to seed watermarks after an upgrade).
        self.watermarks: Dict[str, str] = dict(watermarks or {})
        self._initial_watermarks: Dict[str, str] = dict(self.watermarks)
        self.last_report = last_report
        self.run_started_at: datetime = datetime.now(timezone.utc)

        self.stats: Dict[str, int] = {
            "created": 0,
            "updated": 0,
            "unchanged": 0,
            "skipped": 0,
            "blocked_scenes": 0,
            "missing_removed_skipped": 0,
            "blocked_deleted": 0,
            "blocked_kept": 0,
            "blocked_untagged": 0,
            "errors": 0,
            "studios_created": 0,
            "studio_images": 0,
            "performers_created": 0,
            "performers_missing": 0,
            "performers_fetched": 0,
            "performers_failed": 0,
            "performers_no_image": 0,
            "tags_created": 0,
            "scenes_tagged": 0,
            "scenes_untagged": 0,
            "studios_tagged": 0,
            "covers_missing": 0,
            "covers_fetched": 0,
            "covers_failed": 0,
            "covers_no_image": 0,
        }
        self.target_reports: List[Dict[str, Any]] = []
        # StashDB scenes skipped because they carry the Missing or Removed tag
        # (keyed by StashDB scene id; collected across targets for the UI).
        self.missing_removed_scenes: Dict[str, Dict[str, Any]] = {}

    # --------------------------------------------------------- resolution --

    def resolve_studio(self, box_studio: Optional[Dict[str, Any]], depth: int = 0) -> Optional[str]:
        """Resolve (or create) the local studio for a StashDB studio dict."""
        if not box_studio or not box_studio.get("id"):
            return None
        box_id = str(box_studio["id"])
        cache_key = (self.endpoint, box_id)
        if cache_key in self._studio_id_cache:
            cached = self._studio_id_cache[cache_key]
            if cached:
                node = self.stash.ensure_studio_index().by_id.get(str(cached))
                if node is not None:
                    self._link_studio_page(node, box_id, str(box_studio.get("name") or ""))
            return cached

        index = self.stash.ensure_studio_index()
        local = index.find_by_stash_id(self.endpoint, box_id)

        if local is None:
            name = (box_studio.get("name") or "").strip()
            if name:
                local = index.find_by_name(name)
                if local is not None:
                    log_debug(f"Linking existing studio '{local.get('name')}' to StashDB id {box_id}")
                    if not self.options.dry_run:
                        self.stash.attach_studio_stash_id(local, self.endpoint, box_id)

        if local is None:
            name = (box_studio.get("name") or "").strip() or f"Studio {box_id}"
            if self.options.dry_run:
                log_debug(f"DRY RUN: would create studio '{name}' (StashDB id {box_id})")
                self._studio_id_cache[cache_key] = None
                return None
            payload: Dict[str, Any] = {"name": name}
            parent = box_studio.get("parent")
            if parent and parent.get("id") and depth < 4:
                parent_id = self.resolve_studio(parent, depth + 1)
                if parent_id:
                    payload["parent_id"] = parent_id
            box_urls = box_studio_urls(box_studio)
            if box_urls:
                payload["urls"] = box_urls
            image_url = box_image_url(box_studio)
            if image_url:
                payload["image"] = image_url
            payload["stash_ids"] = [{"endpoint": self.endpoint, "stash_id": box_id}]
            try:
                created = self.stash.create_studio(payload)
                self.stats["studios_created"] += 1
                log_debug(f"Created studio '{name}' (StashDB id {box_id})")
                local = created
            except ApiError as exc:
                log_warning(f"Could not create studio '{name}': {exc}")
                self.stats["errors"] += 1
                self._studio_id_cache[cache_key] = None
                return None

        # Keep the local parent hierarchy in sync with StashDB. Self-heals
        # studios that exist locally but are missing their parent link.
        if local is not None and not self.options.dry_run:
            box_parent = box_studio.get("parent")
            if box_parent and box_parent.get("id") and depth < 4:
                current_parent_id = str((local.get("parent_studio") or {}).get("id") or "")
                desired_parent_id = self.resolve_studio(box_parent, depth + 1)
                if desired_parent_id and desired_parent_id != current_parent_id:
                    log_debug(
                        f"Linking studio '{local.get('name')}' under parent {desired_parent_id} (StashDB hierarchy)"
                    )
                    self.stash.update_studio_parent(local, desired_parent_id)

            # Enrich studios that have no site URLs yet: the link check needs
            # the studio's own domains to tell official links from off-site
            # ones. Existing URLs are never touched.
            if not (local.get("urls") or []):
                box_urls = box_studio_urls(box_studio)
                if box_urls:
                    self.stash.update_studio_urls(local, box_urls)

            # Fill a studio's missing logo from StashDB. The URL is handed
            # to Stash as-is; Stash downloads and stores the image.
            if not has_custom_image(local):
                image_url = box_image_url(box_studio)
                if image_url:
                    self.fill_studio_image(local, image_url)

            self._link_studio_page(local, box_id, (box_studio.get("name") or "").strip())

        local_id = str(local["id"])
        self._studio_id_cache[cache_key] = local_id
        name = (local.get("name") or "").strip()
        if name:
            index.by_name.setdefault(name.casefold(), local)
        return local_id

    def _link_studio_page(self, local: Dict[str, Any], box_id: str, name: str) -> None:
        """Add the account's studio-page link to a local studio's URLs.

        The link is the account's studio URL template with the studio name
        filled in, for the studios the current target covers, or a per-studio
        override from the account's ``studio_links`` map. Existing URLs are
        kept and a link that is already there is not added twice.
        """
        if self.options.dry_run or not local:
            return
        url = self._active_studio_url_overrides.get(box_id)
        if not url:
            if not self._active_studio_url_template or box_id not in self._active_covered_box_ids:
                return
            url = render_studio_url_template(
                self._active_studio_url_template,
                name or str(local.get("name") or ""),
            )
        if not url:
            return
        try:
            if self.stash.ensure_studio_url(local, url):
                log_debug(f"Studio page link for '{local.get('name')}': {url}")
        except ApiError as exc:
            log_warning(f"Could not add the studio page link to '{local.get('name')}': {exc}")

    def resolve_performer(self, box_performer: Dict[str, Any]) -> Optional[str]:
        performer_id = str(box_performer.get("id") or "")
        name = (box_performer.get("name") or "").strip()
        if not performer_id and not name:
            return None

        cache_key = (self.endpoint, performer_id)
        if performer_id and cache_key in self._performer_id_cache:
            return self._performer_id_cache[cache_key]

        if performer_id:
            existing = self.stash.find_performer_by_stash_id(self.endpoint, performer_id)
            if existing:
                self._performer_id_cache[cache_key] = str(existing["id"])
                # Fill a missing performer photo from StashDB (the URL is
                # handed to Stash as-is). Dicts without image_path are cache
                # stubs from an earlier full resolve in this run.
                if "image_path" in existing:
                    self.fill_performer_image(existing, box_performer)
                return str(existing["id"])

        if name:
            matches = self.stash.find_performers_by_name(name)
            if len(matches) == 1:
                performer = matches[0]
                if performer_id and not self.options.dry_run:
                    self.stash.attach_performer_stash_id(performer, self.endpoint, performer_id)
                self.fill_performer_image(performer, box_performer)
                self._performer_id_cache[cache_key] = str(performer["id"])
                return str(performer["id"])

        if not name:
            return None

        if self.options.dry_run:
            log_debug(f"DRY RUN: would create performer '{name}'")
            return None

        payload: Dict[str, Any] = {"name": name}
        if performer_id:
            payload["stash_ids"] = [{"endpoint": self.endpoint, "stash_id": performer_id}]
        image_url = box_image_url(box_performer)
        if image_url:
            payload["image"] = image_url
        try:
            created = self.stash.create_performer(payload)
            self.stats["performers_created"] += 1
            log_debug(f"Created performer '{name}'")
            created_id = str(created.get("id") or "")
            if performer_id and created_id:
                self._performer_id_cache[cache_key] = created_id
            return created_id or None
        except ApiError as exc:
            log_warning(f"Could not create performer '{name}': {exc}")
            self.stats["errors"] += 1
            return None

    def resolve_tag(self, name: str) -> Optional[str]:
        name = (name or "").strip()
        if not name:
            return None
        existing = self.stash.find_tag_by_name(name)
        if existing:
            return str(existing["id"])
        if self.options.dry_run:
            log_debug(f"DRY RUN: would create tag '{name}'")
            return None
        try:
            created = self.stash.create_tag(name)
            self.stats["tags_created"] += 1
            log_debug(f"Created tag '{name}'")
            return str(created.get("id") or "") or None
        except ApiError as exc:
            log_warning(f"Could not create tag '{name}': {exc}")
            self.stats["errors"] += 1
            return None

    def fill_studio_image(self, local: Dict[str, Any], image_url: str) -> bool:
        """Set a studio's image from a StashDB URL.

        Only the URL is handed over - Stash downloads and stores the image
        itself (studioUpdate ``image``), so nothing is fetched here. Used at
        resolve time (a studio seen in a scene) and by the covered-studios
        backfill.
        """
        if self.options.dry_run or not local or not image_url:
            return False
        try:
            self.stash.update_studio_image(local, image_url)
        except ApiError as exc:
            log_warning(f"Could not fetch the studio image for '{local.get('name')}': {exc}")
            return False
        log_debug(f"Studio image for '{local.get('name')}': {image_url}")
        return True

    def fill_performer_image(self, local: Dict[str, Any], box_performer: Dict[str, Any]) -> bool:
        """Set a performer's missing photo from the StashDB record (URL only)."""
        if self.options.dry_run or not local or has_custom_image(local):
            return False
        image_url = box_image_url(box_performer)
        if not image_url:
            return False
        try:
            self.stash.update_performer_image(local, image_url)
        except ApiError as exc:
            log_warning(f"Could not fetch the performer image for '{local.get('name')}': {exc}")
            return False
        log_debug(f"Performer image for '{local.get('name')}': {image_url}")
        return True

    def backfill_studio_images(self, index: StudioIndex, allowed: Set[str]) -> int:
        """Fill missing logos for studios covered by the enabled subscriptions.

        The scene-import enrichment only touches studios seen in a scraped
        scene, so incremental runs would leave already-imported studios
        without a logo. This walks the covered set once per run (a no-op
        after the first fill) and resolves each missing studio's image URL
        from StashDB - Stash downloads and stores the image itself.
        """
        if not allowed:
            return 0
        if self.options.dry_run:
            log_debug("DRY RUN - not fetching studio images")
            return 0
        filled = 0
        for studio_id in sorted(allowed):
            local = index.by_id.get(str(studio_id))
            if local is None or has_custom_image(local):
                continue
            box_id = ""
            for stash_id in local.get("stash_ids") or []:
                if stash_id.get("endpoint") == self.endpoint and stash_id.get("stash_id"):
                    box_id = str(stash_id["stash_id"])
                    break
            if not box_id:
                continue
            if box_id not in self._studio_image_cache:
                try:
                    self._studio_image_cache[box_id] = self.box.studio_image_url(box_id)
                except ApiError as exc:
                    log_warning(f"Could not resolve the studio image for '{local.get('name')}': {exc}")
                    self._studio_image_cache[box_id] = None
            image_url = self._studio_image_cache.get(box_id)
            if not image_url:
                continue
            if self.fill_studio_image(local, image_url):
                filled += 1
        if filled:
            self.stats["studio_images"] += filled
            log_info(f"Studio images: filled {filled} missing logo(s) from StashDB")
        return filled

    def run_studio_images(self) -> Dict[str, Any]:
        """Fill the missing logos for the studios the subscriptions cover.

        The same backfill every sync/reconcile runs, exposed as a task so it
        can be started on its own. Only the image URL is handed to Stash,
        which downloads and stores the logo.
        """
        if self.box is None:
            raise ApiError(
                "No StashDB endpoint/API key available. Configure StashDB under "
                "Settings -> Metadata Providers, or set the overrides on the "
                f"SMASH page ({PLUGIN_PAGE})."
            )
        index = self.stash.ensure_studio_index()
        allowed: Set[str] = set()
        for target in collect_targets(self.state):
            _, target_allowed = self._target_local_set(target, index)
            allowed |= target_allowed
        if not allowed:
            log_warning("Studio images: no enabled subscriptions resolved to local studios; nothing to do")
            return {"covered": 0, "filled": 0}
        filled = self.backfill_studio_images(index, allowed)
        log_info(f"Studio images: {len(allowed)} covered studio(s), {filled} logo(s) filled")
        return {"covered": len(allowed), "filled": filled}

    @staticmethod
    def fetch_cover_data_uri(session: requests.Session, url: str) -> Optional[str]:
        """Download one cover over ``session`` and return a base64 data URI.

        Returns None on any failure (HTTP error, non-image body, empty or
        oversized payload) so the caller counts and skips the scene instead
        of aborting the run.
        """
        try:
            response = session.get(url, timeout=COVERS_TIMEOUT)
        except requests.RequestException as exc:
            log_debug(f"Cover download failed for {url}: {exc}")
            return None
        if response.status_code != 200:
            log_debug(f"Cover download failed for {url} (HTTP {response.status_code})")
            return None
        content = response.content or b""
        if not content or len(content) > COVERS_MAX_IMAGE_BYTES:
            log_debug(
                f"Cover download failed for {url} ({len(content)} bytes; empty or over the "
                f"{COVERS_MAX_IMAGE_BYTES // (1024 * 1024)} MB cap)"
            )
            return None
        content_type = (response.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if content_type and not content_type.startswith("image/"):
            log_debug(f"Cover download failed for {url} (not an image: {content_type})")
            return None
        if not content_type:
            content_type = "image/jpeg"
        encoded = base64.b64encode(content).decode("ascii")
        return f"data:{content_type};base64,{encoded}"

    # ------------------------------------------------------ scene import --

    def process_scene(self, box_scene: Dict[str, Any], extra_tag_ids: List[str]) -> str:
        """Import or update a single StashDB scene. Returns a status string."""
        urls = box_scene["urls"]
        local_id = self.stash.find_scene_by_stash_id(self.endpoint, box_scene["id"])
        if local_id is None:
            for url in urls:
                local_id = self.stash.find_scene_by_url(url)
                if local_id:
                    log_debug(f"Matched scene by URL instead of StashID: {url}")
                    break

        if local_id is None:
            return self.create_scene(box_scene, extra_tag_ids)
        return self.update_scene(local_id, box_scene, extra_tag_ids)

    def create_scene(self, box_scene: Dict[str, Any], extra_tag_ids: List[str]) -> str:
        studio_id = self.resolve_studio(box_scene.get("studio"))
        performer_ids: List[str] = []
        for performer in box_scene.get("performers") or []:
            performer_id = self.resolve_performer(performer)
            if performer_id and performer_id not in performer_ids:
                performer_ids.append(performer_id)

        tag_ids: List[str] = []
        for tag in box_scene.get("tags") or []:
            tag_id = self.resolve_tag(tag.get("name") or "")
            if tag_id and tag_id not in tag_ids:
                tag_ids.append(tag_id)
        for tag_id in extra_tag_ids:
            if tag_id and tag_id not in tag_ids:
                tag_ids.append(tag_id)

        if self.options.dry_run:
            log_info(f"DRY RUN: would create scene '{box_scene['title'] or box_scene['id']}'")
            return "would_create"

        payload: Dict[str, Any] = {"stash_ids": [{"endpoint": self.endpoint, "stash_id": box_scene["id"]}]}
        if box_scene.get("title"):
            payload["title"] = box_scene["title"]
        if box_scene.get("details"):
            payload["details"] = box_scene["details"]
        if box_scene.get("code"):
            payload["code"] = box_scene["code"]
        if box_scene.get("date"):
            payload["date"] = box_scene["date"]
        ranked_urls = rank_scene_urls(
            box_scene["urls"],
            box_scene.get("studio_urls") or [],
            self.options.url_rewrites,
            member_host=self._active_member_host,
        )
        if ranked_urls:
            payload["urls"] = ranked_urls
        if studio_id:
            payload["studio_id"] = studio_id
        if performer_ids:
            payload["performer_ids"] = performer_ids
        if tag_ids:
            payload["tag_ids"] = tag_ids

        # Covers are deliberately not downloaded here: scene creation is now
        # pure-local (fast imports). The separate "Fetch Cover Images" task
        # finds scenes without a cover and fetches them inside the StashDB
        # request budget.
        try:
            self.stash.create_scene(payload)
        except ApiError as exc:
            self.stats["errors"] += 1
            log_warning(f"Could not create scene {box_scene['id']}: {exc}")
            return "error"

        self.stats["created"] += 1
        log_debug(f"Created scene '{box_scene['title'] or box_scene['id']}'")
        return "created"

    def update_scene(self, local_id: str, box_scene: Dict[str, Any], extra_tag_ids: List[str]) -> str:
        current = self.stash.get_scene(local_id)
        if not current:
            return "skipped"

        fileless = not (current.get("files") or [])
        patch: Dict[str, Any] = {}

        if box_scene.get("title") and (fileless or not current.get("title")) and current.get("title") != box_scene["title"]:
            patch["title"] = box_scene["title"]
        if box_scene.get("details") and (fileless or not current.get("details")) and current.get("details") != box_scene["details"]:
            patch["details"] = box_scene["details"]
        if box_scene.get("code") and (fileless or not current.get("code")) and current.get("code") != box_scene["code"]:
            patch["code"] = box_scene["code"]
        if box_scene.get("date") and (fileless or not current.get("date")) and current.get("date") != box_scene["date"]:
            patch["date"] = box_scene["date"]

        current_urls = [u for u in (current.get("urls") or []) if u]
        ranked_urls = rank_scene_urls(
            current_urls + list(box_scene["urls"]),
            box_scene.get("studio_urls") or [],
            self.options.url_rewrites,
            member_host=self._active_member_host,
        )
        if ranked_urls != current_urls:
            patch["urls"] = ranked_urls

        current_stash_ids = [
            {"endpoint": s.get("endpoint"), "stash_id": s.get("stash_id")}
            for s in current.get("stash_ids") or []
            if s.get("endpoint") and s.get("stash_id")
        ]
        merged_stash_ids = list(current_stash_ids)
        same_endpoint = [s for s in merged_stash_ids if s.get("endpoint") == self.endpoint]
        if not same_endpoint:
            merged_stash_ids.append({"endpoint": self.endpoint, "stash_id": box_scene["id"]})
        elif not any(str(s.get("stash_id")) == box_scene["id"] for s in same_endpoint):
            # Stash only allows one stash_id per endpoint on a scene, and a
            # second entry makes the update fail with a UNIQUE constraint
            # error. Keep the existing link (the other fields still update).
            log_debug(
                f"Scene {local_id} already has a StashID for {self.endpoint} "
                f"({same_endpoint[0].get('stash_id')}); keeping it instead of {box_scene['id']}"
            )
        if merged_stash_ids != current_stash_ids:
            patch["stash_ids"] = merged_stash_ids

        studio_id = self.resolve_studio(box_scene.get("studio"))
        if studio_id and not (current.get("studio") or {}).get("id"):
            patch["studio_id"] = studio_id

        current_performer_ids = [str(p.get("id")) for p in current.get("performers") or [] if p.get("id")]
        merged_performer_ids = list(current_performer_ids)
        for performer in box_scene.get("performers") or []:
            performer_id = self.resolve_performer(performer)
            if performer_id and performer_id not in merged_performer_ids:
                merged_performer_ids.append(performer_id)
        if merged_performer_ids != current_performer_ids and not self.options.dry_run:
            patch["performer_ids"] = merged_performer_ids

        current_tag_ids = [str(t.get("id")) for t in current.get("tags") or [] if t.get("id")]
        merged_tag_ids = list(current_tag_ids)
        for tag in box_scene.get("tags") or []:
            tag_id = self.resolve_tag(tag.get("name") or "")
            if tag_id and tag_id not in merged_tag_ids:
                merged_tag_ids.append(tag_id)
        for tag_id in extra_tag_ids:
            if tag_id and tag_id not in merged_tag_ids:
                merged_tag_ids.append(tag_id)
        if merged_tag_ids != current_tag_ids and not self.options.dry_run:
            patch["tag_ids"] = merged_tag_ids

        if self.options.dry_run:
            if patch:
                log_info(f"DRY RUN: would update scene '{box_scene['title'] or local_id}' ({', '.join(sorted(patch))})")
                return "would_update"
            return "unchanged"

        if not patch:
            self.stats["unchanged"] += 1
            return "unchanged"

        try:
            self.stash.update_scene(local_id, patch)
        except ApiError as exc:
            self.stats["errors"] += 1
            log_warning(f"Could not update scene {local_id}: {exc}")
            return "error"

        self.stats["updated"] += 1
        log_debug(f"Updated scene '{box_scene['title'] or local_id}' ({', '.join(sorted(patch))})")
        return "updated"

    # ------------------------------------------------------------ targets --

    @staticmethod
    def _box_studio_chain_ids(box_studio: Optional[Dict[str, Any]]) -> List[str]:
        """Studio id plus its ancestors (up to 3 levels) from a stash-box dict."""
        ids: List[str] = []
        node = box_studio
        depth = 0
        while isinstance(node, dict) and node.get("id") and depth < 4:
            ids.append(str(node["id"]))
            node = node.get("parent")
            depth += 1
        return ids

    def _seed_watermark(self, target: Dict[str, Any]) -> Optional[str]:
        """Seed a target's watermark from the last sync report, if possible.

        The library is already fully imported, so after an upgrade the stored
        report lets the first incremental run skip a redundant full walk.
        """
        report = self.last_report
        if not isinstance(report, dict):
            return None
        if report.get("mode") != "sync" or report.get("dry_run"):
            return None
        finished = parse_timestamp(report.get("finished_at"))
        if finished is None:
            return None
        for entry in report.get("targets") or []:
            if not isinstance(entry, dict):
                continue
            if str(entry.get("box_id") or "") != target["box_id"]:
                continue
            if entry.get("error") or entry.get("box_scene_count") is None:
                return None
            return format_timestamp(finished)
        return None

    def _advance_watermark(self, key: str) -> None:
        """Move a target's watermark to (run start - overlap) after a full fetch."""
        self.watermarks[key] = format_timestamp(self.run_started_at - WATERMARK_OVERLAP)

    def fetch_box_scenes(self, target: Dict[str, Any]) -> BoxFetchResult:
        """Fetch the scenes that changed for a target since the last run.

        The first sync of a target (and ``--full`` runs) walk the whole
        catalog sorted by release date. Later runs ask StashDB for scenes
        sorted by ``updated`` (descending) and stop at the first scene older
        than the stored watermark. Watermarks only advance when the walk
        completed (reached the watermark or exhausted the catalog).
        """
        if self.box is None:
            raise ApiError(
                "No StashDB endpoint/API key available. Configure StashDB under "
                "Settings -> Metadata Providers, or set the overrides on the "
                f"SMASH page ({PLUGIN_PAGE})."
            )

        key = watermark_key(self.endpoint, target["box_id"])
        watermark: Optional[str] = None if self.options.full else self.watermarks.get(key)
        if watermark is None and not self.options.full:
            watermark = self._seed_watermark(target)
            if watermark:
                log_debug(f"{target['name']}: seeded watermark from the last sync report ({watermark})")
        watermark_dt = parse_timestamp(watermark) if watermark else None
        if watermark and watermark_dt is None:
            log_warning(
                f"{target['name']}: stored sync watermark '{watermark}' is not a valid "
                "timestamp; doing a full walk"
            )
            watermark = None
        incremental = watermark_dt is not None

        base_input: Dict[str, Any] = {
            "direction": "DESC",
            "sort": "UPDATED_AT" if incremental else "DATE",
            "per_page": self.options.box_page_size,
        }
        if target["kind"] == "network":
            base_input["parentStudio"] = target["box_id"]
        else:
            base_input["studios"] = {"value": [target["box_id"]], "modifier": "EQUALS"}
        if self.options.only_after:
            base_input["date"] = {"value": self.options.only_after, "modifier": "GREATER_THAN"}

        collected: List[Dict[str, Any]] = []
        box_count = 0
        page = 1
        page_cap = self.options.max_pages or (600 if not self.options.limit else 50)
        complete = False
        reached_watermark = False
        missing_updated_logged = False
        sort_fallback_done = False
        while page <= page_cap:
            input_obj = dict(base_input)
            input_obj["page"] = page
            try:
                result = self.box.query_scenes(input_obj)
            except GraphQLResponseError as exc:
                if base_input["sort"] != "UPDATED_AT" or "updated" not in str(exc).lower():
                    raise
                # Older stash-box schemas may not know UPDATED_AT in
                # SceneSortEnum. Fall back to a full walk for this run.
                sort_fallback_done = True
                incremental = False
                watermark_dt = None
                base_input["sort"] = "DATE"
                log_info(
                    f"{target['name']}: StashDB does not support 'updated' sorting ({exc}); "
                    "falling back to a full walk"
                )
                continue
            box_count = result.get("count") or 0
            raw_scenes = result.get("scenes") or []
            if not raw_scenes:
                complete = True
                break
            for raw in raw_scenes:
                scene = normalize_box_scene(raw)
                if not scene["id"]:
                    continue
                if incremental:
                    updated_dt = parse_timestamp(scene.get("updated"))
                    if updated_dt is None:
                        if not missing_updated_logged:
                            missing_updated_logged = True
                            log_info(
                                f"{target['name']}: StashDB did not return scene 'updated' "
                                "timestamps; falling back to a full walk for this target"
                            )
                        incremental = False
                        watermark_dt = None
                        base_input["sort"] = "DATE"
                    elif updated_dt < watermark_dt:
                        reached_watermark = True
                        break
                if self.options.only_after and scene["date"] and scene["date"] < self.options.only_after:
                    continue
                collected.append(scene)
            if reached_watermark:
                complete = True
                break
            if self.options.limit and len(collected) >= self.options.limit:
                break
            if len(collected) >= box_count:
                complete = True
                break
            page += 1

        if self.options.limit:
            collected = collected[: self.options.limit]

        if complete:
            self._advance_watermark(key)
        elif sort_fallback_done or missing_updated_logged:
            log_debug(
                f"{target['name']}: full-walk fallback was truncated; keeping the "
                "previous watermark"
            )

        return BoxFetchResult(
            box_count=box_count,
            scenes=collected,
            incremental=incremental,
            watermark=watermark if incremental else None,
            complete=complete,
        )

    def _stashdb_scene_url(self, box_scene_id: str) -> str:
        """Public StashDB (or configured stash-box) scene URL."""
        clean = str(box_scene_id or "").strip()
        if not clean:
            return ""
        base = _stashbox_base_url(self.endpoint).rstrip("/")
        return f"{base}/scenes/{quote(clean, safe='')}" if base else ""

    def _record_missing_removed_scene(
        self, box_scene: Dict[str, Any], target: Dict[str, Any]
    ) -> None:
        box_id = str(box_scene.get("id") or "").strip()
        if not box_id:
            return
        studio = box_scene.get("studio") or {}
        if not isinstance(studio, dict):
            studio = {}
        self.missing_removed_scenes[box_id] = {
            "id": box_id,
            "title": str(box_scene.get("title") or ""),
            "studio_id": str(studio.get("id") or ""),
            "studio": str(studio.get("name") or ""),
            "date": str(box_scene.get("date") or ""),
            "stashdb_url": self._stashdb_scene_url(box_id),
        }

    def run_target(self, target: Dict[str, Any]) -> Dict[str, Any]:
        report: Dict[str, Any] = {
            "box_id": target["box_id"],
            "name": target["name"],
            "kind": target["kind"],
            "account": target["account_name"],
            "box_scene_count": None,
            "incremental": False,
            "processed": 0,
            "created": 0,
            "updated": 0,
            "unchanged": 0,
            "blocked": 0,
            "missing_removed": 0,
            "errors": 0,
        }

        # Route this target's watch links through the account's member area
        # when the entry is flagged "via member" (addon sites included in the
        # subscription).
        self._active_member_host = (
            target.get("member_host") if target.get("via_member") else None
        )

        # The account's studio-page link settings: applied to the studios
        # this target covers (the entry itself and, for a network, its
        # sub-studios) as they get resolved.
        self._active_studio_url_template = target.get("studio_url_template") or None
        self._active_studio_url_overrides = dict(target.get("studio_url_overrides") or {})
        self._active_covered_box_ids = set(target.get("covered_box_ids") or {target["box_id"]})

        # Ensure the target studio itself exists locally (so its page shows up
        # and children can link to it).
        target_studio: Dict[str, Any] = {"id": target["box_id"], "name": target["name"]}
        if target.get("parent_box_id"):
            target_studio["parent"] = {
                "id": target["parent_box_id"],
                "name": target.get("parent_name") or target["parent_box_id"],
            }
        self.resolve_studio(target_studio)

        # Give the studios this target covers - and any with an override -
        # their page link even when no scene resolves them this run (an
        # already-imported sub-studio is never looked up again otherwise).
        # Only studios that exist locally are touched; none are created.
        index = self.stash.ensure_studio_index()
        for covered_id in set(self._active_covered_box_ids) | set(self._active_studio_url_overrides):
            node = index.find_by_stash_id(self.endpoint, covered_id)
            if node is not None:
                self._link_studio_page(node, covered_id, str(node.get("name") or ""))

        fetch = self.fetch_box_scenes(target)
        scenes = fetch.scenes
        report["box_scene_count"] = fetch.box_count
        report["incremental"] = fetch.incremental
        if fetch.incremental:
            detail = f"incremental since {fetch.watermark}, {len(scenes)} changed scene(s)"
        elif self.options.full:
            detail = f"full walk (--full), processing {len(scenes)} scene(s)"
        else:
            detail = f"starting sync (full walk), processing {len(scenes)} scene(s)"
        log_info(f"{target['name']}: {detail} ({fetch.box_count} on StashDB)")

        extra_tags: List[str] = []
        if self.options.tag_enabled:
            subscribed_tag = self.stash.ensure_tag(self.options.subscribed_tag_name)
            if subscribed_tag:
                extra_tags.append(str(subscribed_tag["id"]))
            account_tag_name = f"Sub: {target['account_name']}"
            account_tag = self.stash.ensure_tag(account_tag_name)
            if account_tag:
                extra_tags.append(str(account_tag["id"]))

        excluded_box_ids = set(target.get("excluded_box_ids") or [])
        for index, scene in enumerate(scenes, start=1):
            if excluded_box_ids and set(self._box_studio_chain_ids(scene.get("studio"))) & excluded_box_ids:
                self.stats["skipped"] += 1
                log_progress(self._target_progress_target + (index / max(1, len(scenes))) * self._target_progress_weight)
                continue
            if self.blocked_tag_names and any(
                str(tag.get("name") or "").strip().casefold() in self.blocked_tag_names
                for tag in scene.get("tags") or []
            ):
                # Blocked tags are the user's explicit choice, so they win the
                # skip reason when a scene also happens to be Missing or Removed.
                report["blocked"] += 1
                self.stats["blocked_scenes"] += 1
                log_debug(f"Scene {scene['id']} skipped: carries a blocked tag")
                log_progress(self._target_progress_target + (index / max(1, len(scenes))) * self._target_progress_weight)
                continue
            if self.options.skip_missing_removed and scene_has_missing_removed_tag(scene):
                report["missing_removed"] += 1
                self.stats["missing_removed_skipped"] += 1
                self._record_missing_removed_scene(scene, target)
                log_debug(
                    f"Scene {scene['id']} skipped: StashDB Missing or Removed tag"
                )
                log_progress(self._target_progress_target + (index / max(1, len(scenes))) * self._target_progress_weight)
                continue
            try:
                status = self.process_scene(scene, extra_tags)
            except ApiError as exc:
                self.stats["errors"] += 1
                report["errors"] += 1
                log_warning(f"Scene {scene['id']} failed: {exc}")
                continue
            report["processed"] += 1
            if status in ("created", "would_create"):
                report["created"] += 1
            elif status in ("updated", "would_update"):
                report["updated"] += 1
            elif status == "unchanged":
                report["unchanged"] += 1
            elif status == "error":
                report["errors"] += 1
            log_progress(self._target_progress_target + (index / max(1, len(scenes))) * self._target_progress_weight)
        return report

    # --------------------------------------------------------- tagging --

    def _all_scene_ids(self) -> Set[str]:
        return set(self.stash.ensure_studio_index().by_id.keys())

    def _target_local_set(self, target: Dict[str, Any], index: StudioIndex) -> Tuple[Optional[str], Set[str]]:
        """Resolve a target to (local studio id, allowed local studio id set).

        The allowed set contains the resolved studio and its local
        descendants, minus any explicitly excluded sub-studios.
        """
        cache_key = (self.endpoint, target["box_id"])
        local_id = self._studio_id_cache.get(cache_key)
        if local_id is None:
            local = index.find_by_stash_id(self.endpoint, target["box_id"]) or index.find_by_name(target["name"])
            local_id = str(local["id"]) if local else None
        if local_id is None:
            return None, set()
        allowed = {local_id} | index.descendants_of(local_id)
        for excluded_box_id in target.get("excluded_box_ids") or []:
            excluded_local = index.find_by_stash_id(self.endpoint, excluded_box_id)
            if excluded_local is None:
                continue
            excluded_id = str(excluded_local["id"])
            allowed -= {excluded_id} | index.descendants_of(excluded_id)
        return local_id, allowed

    def _save_studio_map(self, studio_map: Dict[str, List[Dict[str, str]]]) -> None:
        """Store the local-studio -> account-id map used by the UI."""
        if self.options.dry_run:
            log_debug("DRY RUN - not storing the studio map")
            return
        try:
            self.stash.save_plugin_setting("studio_map", json.dumps(studio_map))
        except ApiError as exc:
            log_warning(f"Could not store the studio map: {exc}")

    def reconcile_tags(self) -> Dict[str, int]:
        """Bring the subscription tags in line with the enabled subscriptions."""
        index = self.stash.ensure_studio_index()
        report = {
            "tagged_scenes": 0,
            "untagged_scenes": 0,
            "tagged_studios": 0,
            "untagged_studios": 0,
            "missing_tagged": 0,
            "missing_untagged": 0,
            "locked_tagged": 0,
            "locked_untagged": 0,
            "offsite_tagged": 0,
            "offsite_untagged": 0,
            "nolink_tagged": 0,
            "nolink_untagged": 0,
            "blocked_deleted": 0,
            "blocked_kept": 0,
            "blocked_untagged": 0,
        }

        subscribed_tag = self.stash.ensure_tag(self.options.subscribed_tag_name)
        if not subscribed_tag:
            raise ApiError(f"Could not create/find the '{self.options.subscribed_tag_name}' tag.")
        subscribed_tag_id = str(subscribed_tag["id"])

        # Blocked tags: scenes carrying one are skipped by the sync and
        # cleaned up here. The names are resolved to local tags up front
        # (they need not exist yet - the sync matches StashDB tags by name);
        # pass 1 records the matches, the cleanup runs after the
        # per-account passes. `blocked_scenes` maps scene id -> (has a local
        # file, its tag ids as read); fileless scenes are deleted, kept ones
        # get the marker tag.
        blocked_local_ids: Set[str] = set()
        for entry in self.options.blocked_tags:
            tag = self.stash.find_tag_by_name(str(entry.get("name") or ""))
            if tag:
                blocked_local_ids.add(str(tag["id"]))
        if self.options.blocked_tags and not blocked_local_ids:
            log_warning(
                "Blocked tags: none of the configured tag name(s) exist locally yet; "
                "nothing to clean up (new scenes are still skipped by name)"
            )
        blocked_tag_id: Optional[str] = None
        blocked_tag = self.stash.find_tag_by_name(self.options.blocked_tag_name)
        blocked_tag_id = str(blocked_tag["id"]) if blocked_tag else None
        # Scene id -> (has a local file, tag ids as read). The tag ids let the
        # cleanup below write only what actually changes - kept scenes are
        # collected on every run, so unguarded writes would bump their
        # updated_at on every sync.
        blocked_scenes: Dict[str, Tuple[bool, Set[str]]] = {}

        # Manually flagged scenes ("Report broken link" on the scene page):
        # the UI puts the matching link-state tag on at flag time, so the
        # reconcile must not take those tags away while the flag is set -
        # that is what keeps the scene in the repair list until the user
        # resolves it (Repair, Delete, or unflag from the scene page).
        flagged_ids: Set[str] = {
            str(entry.get("scene_id") or "").strip()
            for entry in self.options.flagged_links
            if str(entry.get("scene_id") or "").strip()
        }

        # Resolve the local studio id sets.
        allowed_all: Set[str] = set()
        expired_allowed: Set[str] = set()
        studio_map: Dict[str, List[Dict[str, str]]] = {}
        per_account: Dict[str, Dict[str, Any]] = {}
        for target in collect_targets(self.state):
            local_id, allowed = self._target_local_set(target, index)
            if local_id is None:
                log_debug(f"Tag reconcile: no local studio for '{target['name']}' yet; skipped")
                continue
            allowed_all |= allowed
            account = per_account.setdefault(
                target["account_name"],
                {"tag_id": None, "allowed": set()},
            )
            if account["tag_id"] is None and self.options.tag_enabled:
                account_tag = self.stash.ensure_tag(f"Sub: {target['account_name']}")
                account["tag_id"] = str(account_tag["id"]) if account_tag else None
            account["allowed"] |= allowed

            account_id = str(target.get("account_id") or target["account_name"])
            ref = {"account": account_id, "box": str(target["box_id"])}
            for studio_id in allowed:
                mapped = studio_map.setdefault(studio_id, [])
                if ref not in mapped:
                    mapped.append(ref)

            if entry_status(target.get("entry") or {}, target["account"]).get("status") == "expired":
                expired_allowed |= allowed

        self._save_studio_map(studio_map)
        ok_hosts = collect_ok_hosts(self.state, self.stash.get_plugin_settings())
        self._save_studio_hosts(index)
        # Studios whose scenes were not re-synced this run still get their
        # missing logo from StashDB (no-op once a studio has one).
        self.backfill_studio_images(index, allowed_all)

        if not allowed_all:
            log_warning("Tag reconcile: no enabled subscriptions resolved to local studios; nothing to do")
            return report

        def pages(scene_filter: Dict[str, Any]) -> Iterable[Dict[str, Any]]:
            page = 1
            while page <= 200:
                block = self.stash.scenes_page(scene_filter, page, 500)
                scenes = block.get("scenes") or []
                if not scenes:
                    return
                yield from scenes
                if page * 500 >= (block.get("count") or 0):
                    return
                page += 1

        # The Missing tag marks subscribed scenes without a local file
        # ("stream only"). Resolved up front so pass 1 can collect its
        # changes in the same walk as the Subscribed tag.
        missing_tag_id: Optional[str] = None
        if self.options.tag_enabled:
            missing_tag = self.stash.ensure_tag(self.options.missing_tag_name)
            missing_tag_id = str(missing_tag["id"]) if missing_tag else None
            if missing_tag_id is None:
                log_warning(f"Could not create/find the '{self.options.missing_tag_name}' tag; skipping it")

        # The Off-site link tag marks scenes whose watch link is not on the
        # studio's own sites (or a configured member/rewrite route); the No
        # link tag marks scenes with no usable stream link at all. Both are
        # collected in the same pass as the tags above.
        offsite_tag_id: Optional[str] = None
        nolink_tag_id: Optional[str] = None
        if self.options.tag_enabled:
            offsite_tag = self.stash.ensure_tag(self.options.offsite_tag_name)
            offsite_tag_id = str(offsite_tag["id"]) if offsite_tag else None
            if offsite_tag_id is None:
                log_warning(f"Could not create/find the '{self.options.offsite_tag_name}' tag; skipping it")
            nolink_tag = self.stash.ensure_tag(self.options.nolink_tag_name)
            nolink_tag_id = str(nolink_tag["id"]) if nolink_tag else None
            if nolink_tag_id is None:
                log_warning(f"Could not create/find the '{self.options.nolink_tag_name}' tag; skipping it")

        # 1) Add the Subscribed tag to scenes of active subscriptions; collect
        #    the Missing / Off-site link / No link changes in the same pass.
        #    depth 0: the allowed set already contains every local descendant
        #    (see _target_local_set). depth -1 would also match sub-studios
        #    that are switched off (they sit outside the set) and the removal
        #    passes below would untag those scenes again in the same run - an
        #    add/remove ping-pong rewriting the scenes on every sync.
        filter_add = {"studios": {"value": sorted(allowed_all), "modifier": "INCLUDES", "depth": 0}}
        to_add: List[str] = []
        missing_add: Set[str] = set()
        missing_remove: Set[str] = set()
        offsite_add: Set[str] = set()
        offsite_remove: Set[str] = set()
        nolink_add: Set[str] = set()
        nolink_remove: Set[str] = set()
        for scene in pages(filter_add):
            scene_id = str(scene["id"])
            tag_ids = {str(t.get("id")) for t in scene.get("tags") or []}
            if blocked_local_ids and (blocked_local_ids & tag_ids):
                # Queued for the blocked cleanup below; never (re-)tag it.
                blocked_scenes[scene_id] = (bool(scene.get("files")), tag_ids)
            if subscribed_tag_id not in tag_ids and scene_id not in blocked_scenes:
                to_add.append(scene_id)
            if missing_tag_id:
                has_files = bool(scene.get("files"))
                has_tag = missing_tag_id in tag_ids
                if not has_files and not has_tag:
                    missing_add.add(scene_id)
                elif has_files and has_tag:
                    missing_remove.add(scene_id)
            if offsite_tag_id or nolink_tag_id:
                studio_id = str((scene.get("studio") or {}).get("id") or "")
                state, _host = scene_link_state(
                    scene.get("urls") or [],
                    sorted(index.hosts_for(studio_id)),
                    ok_hosts,
                )
                if state != LINK_STATE_UNKNOWN:
                    is_offsite = state in (LINK_STATE_ARCHIVED, LINK_STATE_EXTERNAL)
                    if offsite_tag_id:
                        has_tag = offsite_tag_id in tag_ids
                        if is_offsite and not has_tag:
                            offsite_add.add(scene_id)
                        elif not is_offsite and has_tag and scene_id not in flagged_ids:
                            offsite_remove.add(scene_id)
                    if nolink_tag_id:
                        has_tag = nolink_tag_id in tag_ids
                        if state == LINK_STATE_NO_LINK and not has_tag:
                            nolink_add.add(scene_id)
                        elif state != LINK_STATE_NO_LINK and has_tag and scene_id not in flagged_ids:
                            nolink_remove.add(scene_id)
        if to_add and not self.options.dry_run:
            report["tagged_scenes"] += self.stash.bulk_scene_tags(to_add, subscribed_tag_id, "ADD")
        elif to_add:
            report["tagged_scenes"] += len(to_add)
        self.stats["scenes_tagged"] += report["tagged_scenes"]
        log_info(f"Subscribed tag: +{report['tagged_scenes']} scene(s)")

        # 2) Remove the Subscribed tag from scenes no longer covered.
        filter_remove = {"tags": {"value": [subscribed_tag_id], "modifier": "INCLUDES", "depth": 0}}
        to_remove: List[str] = []
        for scene in pages(filter_remove):
            studio = scene.get("studio") or {}
            studio_id = str(studio.get("id") or "")
            if studio_id not in allowed_all:
                to_remove.append(str(scene["id"]))
        if to_remove and not self.options.dry_run:
            report["untagged_scenes"] += self.stash.bulk_scene_tags(to_remove, subscribed_tag_id, "REMOVE")
        elif to_remove:
            report["untagged_scenes"] += len(to_remove)
        self.stats["scenes_untagged"] += report["untagged_scenes"]
        log_info(f"Subscribed tag: -{report['untagged_scenes']} scene(s)")

        # 2b) Missing tag: finish the reconcile. Fileless scenes inside the
        #     subscription scope were collected in pass 1; scenes carrying the
        #     tag outside the scope (or with a new local file) lose it here.
        if missing_tag_id:
            for scene in pages({"tags": {"value": [missing_tag_id], "modifier": "INCLUDES", "depth": 0}}):
                studio_id = str((scene.get("studio") or {}).get("id") or "")
                if studio_id not in allowed_all:
                    missing_remove.add(str(scene["id"]))
            missing_add -= set(blocked_scenes)
            missing_remove -= missing_add
            if missing_add:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(missing_add), missing_tag_id, "ADD")
                report["missing_tagged"] = len(missing_add)
            if missing_remove:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(missing_remove), missing_tag_id, "REMOVE")
                report["missing_untagged"] = len(missing_remove)
            log_info(
                f"'{self.options.missing_tag_name}' tag: "
                f"+{report['missing_tagged']}/-{report['missing_untagged']} scene(s)"
            )

        # 2c) Off-site link tag: subscribed scenes whose watch link is not on
        #     the studio's own sites (or a configured member/rewrite route).
        #     Scenes outside the subscription scope - or whose links now
        #     resolve on-site - lose it here.
        if offsite_tag_id:
            for scene in pages({"tags": {"value": [offsite_tag_id], "modifier": "INCLUDES", "depth": 0}}):
                scene_id = str(scene["id"])
                if scene_id in offsite_add:
                    continue
                studio_id = str((scene.get("studio") or {}).get("id") or "")
                if studio_id not in allowed_all:
                    offsite_remove.add(scene_id)
                    continue
                state, _host = scene_link_state(
                    scene.get("urls") or [],
                    sorted(index.hosts_for(studio_id)),
                    ok_hosts,
                )
                if state != LINK_STATE_UNKNOWN and state not in (LINK_STATE_ARCHIVED, LINK_STATE_EXTERNAL) and scene_id not in flagged_ids:
                    offsite_remove.add(scene_id)
            offsite_add -= set(blocked_scenes)
            offsite_remove -= offsite_add
            if offsite_add:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(offsite_add), offsite_tag_id, "ADD")
                report["offsite_tagged"] = len(offsite_add)
            if offsite_remove:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(offsite_remove), offsite_tag_id, "REMOVE")
                report["offsite_untagged"] = len(offsite_remove)
            log_info(
                f"'{self.options.offsite_tag_name}' tag: "
                f"+{report['offsite_tagged']}/-{report['offsite_untagged']} scene(s)"
            )

        # 2d) No link tag: subscribed scenes with no usable stream link at all
        #     (no URLs, or metadata sites only - the watch button has nothing
        #     to open for them).
        if nolink_tag_id:
            for scene in pages({"tags": {"value": [nolink_tag_id], "modifier": "INCLUDES", "depth": 0}}):
                scene_id = str(scene["id"])
                if scene_id in nolink_add:
                    continue
                studio_id = str((scene.get("studio") or {}).get("id") or "")
                if studio_id not in allowed_all:
                    nolink_remove.add(scene_id)
                    continue
                state, _host = scene_link_state(
                    scene.get("urls") or [],
                    sorted(index.hosts_for(studio_id)),
                    ok_hosts,
                )
                if state != LINK_STATE_NO_LINK and scene_id not in flagged_ids:
                    nolink_remove.add(scene_id)
            nolink_add -= set(blocked_scenes)
            nolink_remove -= nolink_add
            if nolink_add:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(nolink_add), nolink_tag_id, "ADD")
                report["nolink_tagged"] = len(nolink_add)
            if nolink_remove:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(nolink_remove), nolink_tag_id, "REMOVE")
                report["nolink_untagged"] = len(nolink_remove)
            log_info(
                f"'{self.options.nolink_tag_name}' tag: "
                f"+{report['nolink_tagged']}/-{report['nolink_untagged']} scene(s)"
            )

        # 3) Per-account tags on scenes.
        if self.options.tag_enabled:
            for account_name, account in per_account.items():
                account_tag_id = account["tag_id"]
                if not account_tag_id or not account["allowed"]:
                    continue
                filter_account = {
                    # depth 0: same scope as the removal below - scenes of
                    # switched-off sub-studios are not covered here either.
                    "studios": {"value": sorted(account["allowed"]), "modifier": "INCLUDES", "depth": 0}
                }
                account_add: List[str] = []
                for scene in pages(filter_account):
                    scene_id = str(scene["id"])
                    if scene_id in blocked_scenes:
                        continue
                    tag_ids = {str(t.get("id")) for t in scene.get("tags") or []}
                    if account_tag_id not in tag_ids:
                        account_add.append(scene_id)
                if account_add and not self.options.dry_run:
                    self.stash.bulk_scene_tags(account_add, account_tag_id, "ADD")
                log_info(f"'Sub: {account_name}' tag: +{len(account_add)} scene(s)")

                filter_account_remove = {"tags": {"value": [account_tag_id], "modifier": "INCLUDES", "depth": 0}}
                account_remove: List[str] = []
                for scene in pages(filter_account_remove):
                    studio = scene.get("studio") or {}
                    studio_id = str(studio.get("id") or "")
                    if studio_id not in account["allowed"]:
                        account_remove.append(str(scene["id"]))
                if account_remove and not self.options.dry_run:
                    self.stash.bulk_scene_tags(account_remove, account_tag_id, "REMOVE")
                log_info(f"'Sub: {account_name}' tag: -{len(account_remove)} scene(s)")

                # Account tag on the account's studios (add + remove).
                account_studios_missing = self.stash.studios_missing_tag(sorted(account["allowed"]), account_tag_id)
                if account_studios_missing and not self.options.dry_run:
                    self.stash.bulk_studio_tags(account_studios_missing, account_tag_id, "ADD")
                account_studios_remove: List[str] = []
                page = 1
                while page <= 200:
                    block = self.stash.studios_page(
                        {"tags": {"value": [account_tag_id], "modifier": "INCLUDES", "depth": 0}}, page, 500
                    )
                    studios = block.get("studios") or []
                    if not studios:
                        break
                    for studio in studios:
                        if str(studio.get("id")) not in account["allowed"]:
                            account_studios_remove.append(str(studio["id"]))
                    if page * 500 >= (block.get("count") or 0):
                        break
                    page += 1
                if account_studios_remove and not self.options.dry_run:
                    self.stash.bulk_studio_tags(account_studios_remove, account_tag_id, "REMOVE")
                log_info(
                    f"'Sub: {account_name}' studios: +{len(account_studios_missing)}/-{len(account_studios_remove)}"
                )

        # 4) Tag the studios themselves (adds only when the tag is missing).
        studio_add = self.stash.studios_missing_tag(sorted(allowed_all), subscribed_tag_id)
        if studio_add and not self.options.dry_run:
            report["tagged_studios"] = self.stash.bulk_studio_tags(studio_add, subscribed_tag_id, "ADD")
        else:
            report["tagged_studios"] = len(studio_add)
        self.stats["studios_tagged"] += report["tagged_studios"]
        if studio_add:
            log_info(f"Subscribed tag: +{report['tagged_studios']} studio(s)")

        to_untag_studios: List[str] = []
        page = 1
        while page <= 200:
            block = self.stash.studios_page({"tags": {"value": [subscribed_tag_id], "modifier": "INCLUDES", "depth": 0}}, page, 500)
            studios = block.get("studios") or []
            if not studios:
                break
            for studio in studios:
                if str(studio.get("id")) not in allowed_all:
                    to_untag_studios.append(str(studio["id"]))
            if page * 500 >= (block.get("count") or 0):
                break
            page += 1
        if to_untag_studios and not self.options.dry_run:
            report["untagged_studios"] += self.stash.bulk_studio_tags(to_untag_studios, subscribed_tag_id, "REMOVE")
        elif to_untag_studios:
            report["untagged_studios"] += len(to_untag_studios)

        # 5) Locked tag: stream-only scenes whose subscription has expired.
        #    Scenes with a local file always lose the tag (downloaded is
        #    yours), and renewing an account strips it on the next run.
        if self.options.tag_enabled:
            locked_tag = self.stash.find_tag_by_name(self.options.locked_tag_name)
            locked_tag_id = str(locked_tag["id"]) if locked_tag else None
            if expired_allowed and locked_tag_id is None:
                created = self.stash.ensure_tag(self.options.locked_tag_name)
                locked_tag_id = str(created["id"]) if created else None
                if locked_tag_id is None:
                    log_warning(f"Could not create/find the '{self.options.locked_tag_name}' tag; skipping it")
            locked_add: Set[str] = set()
            locked_remove: Set[str] = set()
            if locked_tag_id and expired_allowed:
                # depth 0: the expired set already includes descendants;
                # depth -1 would leak switched-off sub-studios here too.
                for scene in pages(
                    {"studios": {"value": sorted(expired_allowed), "modifier": "INCLUDES", "depth": 0}}
                ):
                    scene_id = str(scene["id"])
                    tag_ids = {str(t.get("id")) for t in scene.get("tags") or []}
                    has_files = bool(scene.get("files"))
                    has_tag = locked_tag_id in tag_ids
                    if not has_files and not has_tag:
                        locked_add.add(scene_id)
                    elif has_files and has_tag:
                        locked_remove.add(scene_id)
            if locked_tag_id:
                for scene in pages({"tags": {"value": [locked_tag_id], "modifier": "INCLUDES", "depth": 0}}):
                    studio_id = str((scene.get("studio") or {}).get("id") or "")
                    if studio_id not in expired_allowed:
                        locked_remove.add(str(scene["id"]))
            locked_remove -= locked_add
            if locked_add:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(locked_add), locked_tag_id, "ADD")
                report["locked_tagged"] = len(locked_add)
            if locked_remove:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(sorted(locked_remove), locked_tag_id, "REMOVE")
                report["locked_untagged"] = len(locked_remove)
            if locked_tag_id:
                log_info(
                    f"'{self.options.locked_tag_name}' tag: "
                    f"+{report['locked_tagged']}/-{report['locked_untagged']} scene(s)"
                )

        # 6) Blocked tags: scenes carrying one never show up - the sync skips
        #    StashDB scenes by name at import, and the ones imported earlier
        #    are cleaned up here. Fileless scenes are deleted; a scene with a
        #    local file stays (downloaded is yours) - it loses the
        #    subscription tags and keeps the "Blocked" marker instead.
        if blocked_scenes:
            deleted = 0
            kept: List[str] = []
            doomed: List[str] = []
            for scene_id, (has_files, _tag_ids) in blocked_scenes.items():
                if has_files:
                    kept.append(scene_id)
                    continue
                if self.options.dry_run:
                    deleted += 1
                    continue
                doomed.append(scene_id)
            # The standard Stash bulk delete (the same mutation the UI uses
            # for a selection). Fileless scenes only; nothing on disk is
            # touched.
            for start in range(0, len(doomed), 100):
                chunk = doomed[start : start + 100]
                try:
                    self.stash.bulk_destroy_scenes(chunk)
                    deleted += len(chunk)
                except ApiError as exc:
                    log_warning(f"Could not delete blocked scenes: {exc}")
                    self.stats["errors"] += 1
                    kept.extend(chunk)
            if kept and not self.options.dry_run:
                # Kept scenes are collected on every run, so each write is
                # issued only for the scenes that need it - an unguarded write
                # would bump their updated_at on every sync forever.
                subscribed_keep = sorted(
                    scene_id for scene_id in kept if subscribed_tag_id in blocked_scenes[scene_id][1]
                )
                if subscribed_keep:
                    self.stash.bulk_scene_tags(subscribed_keep, subscribed_tag_id, "REMOVE")
                for account in per_account.values():
                    account_tag_id = account.get("tag_id")
                    if not account_tag_id:
                        continue
                    account_keep = sorted(
                        scene_id for scene_id in kept if account_tag_id in blocked_scenes[scene_id][1]
                    )
                    if account_keep:
                        self.stash.bulk_scene_tags(account_keep, account_tag_id, "REMOVE")
                if blocked_tag_id is None:
                    created = self.stash.ensure_tag(self.options.blocked_tag_name)
                    blocked_tag_id = str(created["id"]) if created else None
                    if blocked_tag_id is None:
                        log_warning(
                            f"Could not create/find the '{self.options.blocked_tag_name}' tag; "
                            "the kept scenes will not be marked"
                        )
                if blocked_tag_id:
                    marker_keep = sorted(
                        scene_id for scene_id in kept if blocked_tag_id not in blocked_scenes[scene_id][1]
                    )
                    if marker_keep:
                        self.stash.bulk_scene_tags(marker_keep, blocked_tag_id, "ADD")
            report["blocked_deleted"] = deleted
            report["blocked_kept"] = len(kept)
            self.stats["blocked_deleted"] += deleted
            self.stats["blocked_kept"] += len(kept)
            log_info(
                f"Blocked tags: {deleted} scene(s) deleted, {len(kept)} kept (local file)"
            )

        # 6b) Marker lifecycle: a scene that no longer carries a blocked tag
        #     (or whose tag left the list) drops the "Blocked" tag again.
        if blocked_tag_id:
            blocked_remove: List[str] = []
            for scene in pages({"tags": {"value": [blocked_tag_id], "modifier": "INCLUDES", "depth": 0}}):
                scene_id = str(scene["id"])
                if scene_id in blocked_scenes:
                    continue
                tag_ids = {str(t.get("id")) for t in scene.get("tags") or []}
                if not (blocked_local_ids & tag_ids):
                    blocked_remove.append(scene_id)
            if blocked_remove:
                if not self.options.dry_run:
                    self.stash.bulk_scene_tags(blocked_remove, blocked_tag_id, "REMOVE")
                report["blocked_untagged"] = len(blocked_remove)
                self.stats["blocked_untagged"] += len(blocked_remove)
                log_info(
                    f"'{self.options.blocked_tag_name}' tag: -{report['blocked_untagged']} scene(s)"
                )

        # Store the cleanup result for the page's "Blocked tags" panel.
        if self.options.blocked_tags and not self.options.dry_run:
            try:
                self.stash.save_plugin_setting(
                    "blocked_report",
                    json.dumps(
                        {
                            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "deleted": report["blocked_deleted"],
                            "kept": report["blocked_kept"],
                            "marker_removed": report["blocked_untagged"],
                            "tags": [entry["name"] for entry in self.options.blocked_tags],
                        }
                    ),
                )
            except ApiError as exc:
                log_warning(f"Could not store the blocked tags report: {exc}")

        return report

    def _save_studio_hosts(self, index: StudioIndex) -> None:
        """Store the effective site-host set per local studio for the UI."""
        if self.options.dry_run:
            log_debug("DRY RUN - not storing the studio hosts")
            return
        try:
            self.stash.save_plugin_setting("studio_hosts", json.dumps(index.hosts_map()))
        except ApiError as exc:
            log_warning(f"Could not store the studio hosts: {exc}")

    def run_export(self) -> Dict[str, Any]:
        """Compute downloaded-vs-subscribed coverage and the missing list.

        The summary (totals, per-account and per-studio coverage) is stored in
        the ``coverage_report`` plugin setting; the full missing-scene list is
        written to the configured ``export_path`` as smash_missing.json /
        .csv / .txt, and the Known missing links panel list as
        smash_known_missing_links.json / .csv / .txt for studio outreach.
        Nothing in the Stash library is modified.
        """
        index = self.stash.ensure_studio_index()
        plugin_settings = self.stash.get_plugin_settings()
        ok_hosts = collect_ok_hosts(self.state, plugin_settings)
        self._save_studio_hosts(index)
        today = date.today()

        accounts_info: Dict[str, Dict[str, Any]] = {}
        allowed_all: Set[str] = set()
        resolved_targets: List[Tuple[Dict[str, Any], str, Set[str]]] = []
        entry_refs: Dict[str, Dict[str, Any]] = {}
        for target in collect_targets(self.state):
            local_id, allowed = self._target_local_set(target, index)
            if local_id is None:
                log_debug(f"Coverage: no local studio for '{target['name']}' yet; skipped")
                continue
            allowed_all |= allowed
            resolved_targets.append((target, local_id, allowed))
            account_id = str(target.get("account_id") or target["account_name"])
            info = accounts_info.setdefault(
                account_id,
                {
                    "id": account_id,
                    "name": target["account_name"],
                    "status": account_status(target["account"], today),
                    "allowed": set(),
                    "studios": [],
                },
            )
            info["allowed"] |= allowed
            info["studios"].append(
                {
                    "box_id": str(target["box_id"]),
                    "name": target["name"],
                    "kind": target["kind"],
                    "local_id": local_id,
                    "child_count": target.get("child_count") or 0,
                    "status": entry_status(target.get("entry") or {}, target["account"], today),
                    "subscribed": 0,
                    "local": 0,
                    "missing": 0,
                }
            )
            entry_refs[local_id] = info["studios"][-1]

        if not allowed_all:
            log_warning("Coverage export: no enabled subscriptions resolved to local studios")
            summary: Dict[str, Any] = {
                "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "dry_run": self.options.dry_run,
                "totals": {
                    "subscribed": 0,
                    "local": 0,
                    "missing": 0,
                    "offsite": 0,
                    "offsite_archived": 0,
                    "offsite_external": 0,
                    "no_link": 0,
                },
                "accounts": [],
                "studios": [],
            }
            if not self.options.dry_run:
                try:
                    self.stash.save_plugin_setting("coverage_report", json.dumps(summary))
                except ApiError as exc:
                    log_warning(f"Could not store the coverage report: {exc}")
            return {"summary": summary, "missing": [], "written": []}

        # Catalog size per target (one StashDB count query each; skipped when
        # no stash-box client is available).
        box_by_local: Dict[str, int] = {}
        if self.box is not None:
            for target, local_id, _allowed in resolved_targets:
                try:
                    input_obj: Dict[str, Any] = {
                        "page": 1,
                        "per_page": 1,
                        "direction": "DESC",
                        "sort": "DATE",
                    }
                    if target["kind"] == "network":
                        input_obj["parentStudio"] = target["box_id"]
                    else:
                        input_obj["studios"] = {"value": [target["box_id"]], "modifier": "EQUALS"}
                    count = (self.box.query_scenes(input_obj).get("count")) or 0
                    box_by_local[local_id] = count
                except ApiError as exc:
                    log_debug(f"StashDB catalog count failed for '{target['name']}': {exc}")

        def pages(scene_filter: Dict[str, Any]) -> Iterable[Dict[str, Any]]:
            page = 1
            while page <= 200:
                block = self.stash.scenes_page(scene_filter, page, 500)
                scenes = block.get("scenes") or []
                if not scenes:
                    return
                yield from scenes
                if page * 500 >= (block.get("count") or 0):
                    return
                page += 1

        totals = {
            "subscribed": 0,
            "local": 0,
            "missing": 0,
            "offsite": 0,
            "offsite_archived": 0,
            "offsite_external": 0,
            "no_link": 0,
        }
        per_account_counts: Dict[str, Dict[str, int]] = {
            account_id: {"subscribed": 0, "local": 0, "missing": 0} for account_id in accounts_info
        }
        per_studio: Dict[str, Dict[str, Any]] = {}
        missing_rows: List[Dict[str, Any]] = []

        # depth 0: exact allowed set (descendants are included already).
        for scene in pages(
            {"studios": {"value": sorted(allowed_all), "modifier": "INCLUDES", "depth": 0}}
        ):
            studio = scene.get("studio") or {}
            studio_id = str(studio.get("id") or "")
            has_files = bool(scene.get("files"))
            bucket = "local" if has_files else "missing"
            totals["subscribed"] += 1
            totals[bucket] += 1

            row = per_studio.setdefault(
                studio_id or "?",
                {
                    "id": studio_id or None,
                    "name": studio.get("name") or studio_id or "Unknown studio",
                    "subscribed": 0,
                    "local": 0,
                    "missing": 0,
                    "offsite": 0,
                    "offsite_archived": 0,
                    "offsite_external": 0,
                    "no_link": 0,
                    "offsite_hosts": {},
                    "accounts": [],
                    "box_scene_count": None,
                },
            )
            row["subscribed"] += 1
            row[bucket] += 1

            # Link check: is the watch link on the studio's own sites (or a
            # configured member/rewrite route), an archive snapshot, some
            # other host, or missing entirely?
            link_state, link_host = scene_link_state(
                scene.get("urls") or [],
                sorted(index.hosts_for(studio_id)),
                ok_hosts,
            )
            if link_state == LINK_STATE_NO_LINK:
                totals["no_link"] += 1
                row["no_link"] += 1
            elif link_state in (LINK_STATE_ARCHIVED, LINK_STATE_EXTERNAL):
                totals["offsite"] += 1
                row["offsite"] += 1
                if link_state == LINK_STATE_ARCHIVED:
                    totals["offsite_archived"] += 1
                    row["offsite_archived"] += 1
                else:
                    totals["offsite_external"] += 1
                    row["offsite_external"] += 1
                if link_host:
                    row["offsite_hosts"][link_host] = row["offsite_hosts"].get(link_host, 0) + 1

            scene_account_ids = [
                account_id
                for account_id, info in accounts_info.items()
                if studio_id in info["allowed"]
            ]
            for account_id in scene_account_ids:
                counts = per_account_counts[account_id]
                counts["subscribed"] += 1
                counts[bucket] += 1
                account_name = accounts_info[account_id]["name"]
                if account_name not in row["accounts"]:
                    row["accounts"].append(account_name)

            if has_files:
                continue

            statuses = [accounts_info[account_id]["status"] for account_id in scene_account_ids]
            access = "expired" if statuses and all(s["status"] == "expired" for s in statuses) else "active"
            expiring = sorted(
                statuses,
                key=lambda s: s["days_left"] if s["days_left"] is not None else 10**6,
            )
            soonest = expiring[0] if expiring else None
            # Metadata aggregator URLs (theporndb/data18/iafd) are useless to
            # a downloader; keep the ranked site/member URLs only (the
            # rewritten members link is already first when a rule matched).
            urls = [
                u
                for u in (scene.get("urls") or [])
                if isinstance(u, str)
                and u.strip()
                and not _host_matches(_host_of(u), METADATA_URL_HOSTS)
            ]
            missing_rows.append(
                {
                    "scene_id": str(scene["id"]),
                    "title": scene.get("title") or "",
                    "studio": studio.get("name") or "",
                    "studio_id": studio_id or None,
                    "accounts": [accounts_info[account_id]["name"] for account_id in scene_account_ids],
                    "access": access,
                    "link_state": link_state,
                    "link_host": link_host,
                    "expires_at": soonest["expires_at"] if soonest else None,
                    "days_left": soonest["days_left"] if soonest else None,
                    "date": scene.get("date") or None,
                    "play_count": scene.get("play_count") or 0,
                    "urls": urls,
                    "stream_url": urls[0] if urls else None,
                }
            )

        missing_rows.sort(
            key=lambda r: (
                0 if r["access"] == "expired" else 1,
                -(r["days_left"] or 0) if r["access"] == "expired" else (r["days_left"] if r["days_left"] is not None else 10**6),
                -(r["play_count"] or 0),
                (r["title"] or "").lower(),
            )
        )

        # Attach catalog sizes to the studio rows; targets with no imported
        # scenes at all still get a row so the catalog size is visible.
        # "imported" for a target counts its whole set (a network's scenes
        # live under its sub-studios).
        for target, local_id, allowed in resolved_targets:
            box_count = box_by_local.get(local_id)
            imported_total = sum(
                (per_studio.get(studio_id) or {}).get("subscribed", 0) for studio_id in allowed
            )
            row = per_studio.get(local_id)
            if row is not None:
                if box_count is not None:
                    row["box_scene_count"] = box_count
                row["imported_total"] = imported_total
            elif box_count is not None or imported_total:
                per_studio[local_id] = {
                    "id": local_id,
                    "name": target["name"],
                    "subscribed": 0,
                    "local": 0,
                    "missing": 0,
                    "accounts": [target["account_name"]],
                    "box_scene_count": box_count,
                    "imported_total": imported_total,
                }
            entry_row = entry_refs.get(local_id)
            if entry_row is not None:
                entry_row["box_scene_count"] = box_count
                entry_row["imported_total"] = imported_total
            if box_count is not None and imported_total < box_count:
                log_info(
                    f"{target['name']}: {imported_total} imported of {box_count} on StashDB "
                    "(import limit or release-date filter may apply)"
                )

        account_rows = []
        for account_id, info in accounts_info.items():
            counts = per_account_counts[account_id]
            account_rows.append(
                {
                    "id": account_id,
                    "name": info["name"],
                    "status": info["status"]["status"],
                    "expires_at": info["status"]["expires_at"],
                    "days_left": info["status"]["days_left"],
                    "renew_url": info["status"]["renew_url"],
                    "entries": info["studios"],
                    "subscribed": counts["subscribed"],
                    "local": counts["local"],
                    "missing": counts["missing"],
                }
            )

        # Group the studio rows under their target: network row first (with
        # rollup totals across the whole set), then its sub-studios.
        studio_rows: List[Dict[str, Any]] = []
        claimed: Set[str] = set()
        for target, local_id, allowed in resolved_targets:
            row = per_studio.get(local_id)
            if row is not None:
                rollup = {
                    "subscribed": 0,
                    "local": 0,
                    "missing": 0,
                    "offsite": 0,
                    "offsite_archived": 0,
                    "offsite_external": 0,
                    "no_link": 0,
                }
                rollup_hosts: Dict[str, int] = {}
                for studio_id in allowed:
                    child = per_studio.get(studio_id)
                    if child is None:
                        continue
                    for key in rollup:
                        rollup[key] += child.get(key) or 0
                    for host, count in (child.get("offsite_hosts") or {}).items():
                        rollup_hosts[host] = rollup_hosts.get(host, 0) + count
                for key in rollup:
                    row[key] = rollup[key]
                row["offsite_hosts"] = rollup_hosts
                row["group_id"] = None
                row["entry_status"] = entry_status(target.get("entry") or {}, target["account"], today)
                studio_rows.append(row)
                claimed.add(local_id)
                entry_row = entry_refs.get(local_id)
                if entry_row is not None:
                    entry_row.update(rollup)
            child_rows: List[Dict[str, Any]] = []
            for studio_id in allowed:
                if studio_id == local_id or studio_id in claimed:
                    continue
                child = per_studio.get(studio_id)
                if child is None:
                    continue
                child["group_id"] = local_id
                child_rows.append(child)
            child_rows.sort(key=lambda r: (-(r["missing"]), (r["name"] or "").lower()))
            for child in child_rows:
                claimed.add(str(child.get("id") or ""))
            studio_rows.extend(child_rows)
        # Anything not covered by a target (should not happen) keeps a row.
        leftovers = [
            row
            for studio_id, row in per_studio.items()
            if studio_id not in claimed and row not in studio_rows
        ]
        leftovers.sort(key=lambda r: (-(r["missing"]), (r["name"] or "").lower()))
        for row in leftovers:
            row["group_id"] = None
        studio_rows.extend(leftovers)

        summary: Dict[str, Any] = {
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "dry_run": self.options.dry_run,
            "totals": totals,
            "accounts": account_rows,
            "studios": studio_rows,
        }

        # The "Known missing links" panel marks scenes whose page is verified
        # not present on the studio's site; the outreach export carries the
        # scene name, release date, performers and the StashDB info.
        known_missing_rows = self._known_missing_rows(plugin_settings.get(KNOWN_MISSING_SETTING))

        written: List[str] = []
        if self.options.export_path:
            if self.options.dry_run:
                log_info(f"DRY RUN - would write the export files to {self.options.export_path}")
            else:
                written = self._write_export_files(
                    self.options.export_path, summary, missing_rows, known_missing_rows
                )
        else:
            log_info("export_path is not set; skipping the server-side export files")

        if not self.options.dry_run:
            try:
                self.stash.save_plugin_setting("coverage_report", json.dumps(summary))
            except ApiError as exc:
                log_warning(f"Could not store the coverage report: {exc}")

        log_info(
            f"Coverage: {totals['subscribed']} subscribed, {totals['local']} local, "
            f"{totals['missing']} missing"
        )
        return {"summary": summary, "missing": missing_rows, "written": written}

    def _write_export_files(
        self,
        export_path: str,
        summary: Dict[str, Any],
        missing_rows: List[Dict[str, Any]],
        known_missing_rows: Sequence[Dict[str, Any]] = (),
    ) -> List[str]:
        """Write the missing-list and known-missing-links export files."""
        written: List[str] = []
        try:
            os.makedirs(export_path, exist_ok=True)
        except OSError as exc:
            log_error(f"Could not create the export directory '{export_path}': {exc}")
            return written

        payload = dict(summary)
        payload["missing"] = missing_rows

        buffer = io.StringIO()
        writer = csv.writer(buffer)
        writer.writerow(
            [
                "scene_id",
                "title",
                "studio",
                "account",
                "access",
                "link_state",
                "expires_at",
                "days_left",
                "release_date",
                "play_count",
                "stream_url",
                "urls",
            ]
        )
        for row in missing_rows:
            writer.writerow(
                [
                    row["scene_id"],
                    row["title"],
                    row["studio"],
                    "; ".join(row["accounts"]),
                    row["access"],
                    row.get("link_state") or "",
                    row["expires_at"] or "",
                    row["days_left"] if row["days_left"] is not None else "",
                    row["date"] or "",
                    row["play_count"],
                    row["stream_url"] or "",
                    " ".join(row["urls"]),
                ]
            )

        txt_lines = [row["stream_url"] for row in missing_rows if row.get("stream_url")]

        known_buffer = io.StringIO()
        known_writer = csv.writer(known_buffer)
        known_writer.writerow(
            [
                "scene_id",
                "title",
                "release_date",
                "performers",
                "performer_links",
                "studio",
                "info_links",
                "expected_url",
                "stored_url",
                "member_url",
                "marked_at",
            ]
        )
        for row in known_missing_rows:
            known_writer.writerow(
                [
                    row["scene_id"],
                    row["title"],
                    row["date"],
                    _performer_names(row),
                    " ".join(
                        link
                        for performer in row["performers"]
                        for link in performer.get("links") or []
                        if link
                    ),
                    row["studio"],
                    " ".join(row.get("info_links") or []),
                    row["expected_url"],
                    row["stored_url"],
                    row["member_url"],
                    row["marked_at"],
                ]
            )

        files = {
            "smash_missing.json": json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
            "smash_missing.csv": buffer.getvalue(),
            "smash_missing.txt": ("\n".join(txt_lines) + "\n") if txt_lines else "",
            "smash_known_missing_links.json": json.dumps(
                {
                    "generated_at": summary.get("finished_at"),
                    "total": len(known_missing_rows),
                    "entries": list(known_missing_rows),
                },
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            "smash_known_missing_links.csv": known_buffer.getvalue(),
            "smash_known_missing_links.txt": known_missing_text(known_missing_rows),
            "smash_known_missing_links_email.txt": known_missing_email_text(known_missing_rows),
        }
        row_counts = {
            "smash_known_missing_links.json": len(known_missing_rows),
            "smash_known_missing_links.csv": len(known_missing_rows),
            "smash_known_missing_links.txt": len(known_missing_rows),
            "smash_known_missing_links_email.txt": len(known_missing_rows),
        }
        for filename, content in files.items():
            path = os.path.join(export_path, filename)
            try:
                temp_path = path + ".tmp"
                with open(temp_path, "w", encoding="utf-8") as handle:
                    handle.write(content)
                os.replace(temp_path, path)
                written.append(path)
                log_info(f"Wrote {path} ({row_counts.get(filename, len(missing_rows))} row(s))")
            except OSError as exc:
                log_error(f"Could not write '{path}': {exc}")
        return written

    def _known_missing_rows(self, raw: Any) -> List[Dict[str, Any]]:
        """Build the studio outreach rows for the Known missing links panel.

        The panel stores the scene id plus a snapshot (title, URLs); fresh
        scene details (release date, performers, studio) are looked up here so
        the export carries the full local metadata, falling back to the
        snapshot for scenes that no longer exist. Profile/info links come only
        from stash-box endpoints other than StashDB - the outputs must not
        point at StashDB.
        """
        entries = parse_json_dict_list(raw, KNOWN_MISSING_SETTING)
        if not entries:
            return []
        scenes: Dict[str, Dict[str, Any]] = {}
        ids = [str(entry.get("scene_id") or "").strip() for entry in entries]
        ids = [scene_id for scene_id in ids if scene_id]
        if ids:
            try:
                scenes = self.stash.find_scenes_by_ids(ids)
            except ApiError as exc:
                log_warning(f"Could not load the known-missing scenes; using the stored snapshots: {exc}")
        rows: List[Dict[str, Any]] = []
        for entry in entries:
            scene_id = str(entry.get("scene_id") or "").strip()
            if not scene_id:
                continue
            scene = scenes.get(scene_id) or {}
            performers: List[Dict[str, Any]] = []
            for performer in scene.get("performers") or []:
                if not isinstance(performer, dict) or not performer.get("name"):
                    continue
                performers.append(
                    {
                        "name": str(performer["name"]),
                        "links": other_site_links(performer.get("stash_ids"), "performers"),
                    }
                )
            studio = scene.get("studio") or {}
            stored_url = str(entry.get("url") or "")
            if not stored_url:
                site_urls = [
                    u.strip()
                    for u in scene.get("urls") or []
                    if isinstance(u, str) and u.strip() and not _host_matches(_host_of(u), METADATA_URL_HOSTS)
                ]
                stored_url = site_urls[0] if site_urls else ""
            rows.append(
                {
                    "scene_id": scene_id,
                    "title": str(scene.get("title") or entry.get("title") or ""),
                    "date": str(scene.get("date") or ""),
                    "performers": performers,
                    "studio": str(studio.get("name") or entry.get("studio") or ""),
                    "info_links": other_site_links(scene.get("stash_ids"), "scenes"),
                    "expected_url": str(entry.get("expected_url") or ""),
                    "stored_url": stored_url,
                    "member_url": str(entry.get("member_url") or ""),
                    "marked_at": str(entry.get("marked_at") or ""),
                }
            )
        rows.sort(key=lambda row: ((row["studio"] or "").lower(), (row["title"] or "").lower()))
        return rows

    # -------------------------------------------------------------- engine --

    _target_progress_target = 0.0
    _target_progress_weight = 1.0

    def backfill_child_lists(self) -> None:
        """Fill missing sub-studio lists in the UI state from the stash-box.

        Runs server-side so the UI never depends on the browser being able
        to reach the stash-box directly. Re-reads the freshest state and
        merges, so concurrent UI edits are not clobbered.
        """
        if self.box is None:
            return
        try:
            settings = self.stash.get_plugin_settings(refresh=True)
            state = parse_state(settings.get("state"))
        except ApiError:
            return
        changed = False
        for account in state.get("accounts") or []:
            for entry in account.get("studios") or []:
                if (
                    entry.get("kind") != "parent"
                    or entry.get("children")
                    or not entry.get("enabled")
                ):
                    continue
                box_id = str(entry.get("box_id") or "")
                if not box_id:
                    continue
                try:
                    info = self.box.get_sub_studios(box_id)
                except ApiError as exc:
                    log_debug(f"Sub-studio prefetch failed for '{entry.get('name')}': {exc}")
                    continue
                children = info.get("studios") or []
                entry["children"] = [
                    {"box_id": str(c.get("id")), "name": c.get("name") or str(c.get("id"))}
                    for c in children[:300]
                    if c.get("id")
                ]
                # Remember that this studio's children have been looked up,
                # so the page can show "no sub-studios on StashDB" instead of
                # promising a load that will never come.
                entry["children_checked"] = True
                parent = info.get("parent") or {}
                if entry["children"]:
                    entry.pop("network_hint", None)
                    log_debug(f"Filled {len(entry['children'])} sub-studio(s) for '{entry.get('name')}'")
                elif parent.get("id"):
                    # A parent but no children: the entry points at a
                    # sub-studio, not at the network itself (e.g. "Naughty
                    # America" vs "Naughty America (Network)"). Keep the
                    # network around so the page can offer a switch.
                    entry["network_hint"] = {
                        "box_id": str(parent["id"]),
                        "name": parent.get("name") or str(parent["id"]),
                    }
                    log_info(
                        f"'{entry.get('name')}' has no sub-studios on StashDB - "
                        f"its network is '{entry['network_hint']['name']}'"
                    )
                else:
                    entry.pop("network_hint", None)
                    log_info(f"'{entry.get('name')}' has no sub-studios on StashDB (standalone studio)")
                changed = True
        if changed and not self.options.dry_run:
            try:
                self.stash.save_plugin_setting("state", json.dumps(state))
                log_info("Stored sub-studio lists for the subscription page")
            except ApiError as exc:
                log_warning(f"Could not store updated sub-studio lists: {exc}")

    # ------------------------------------------------------------ covers --

    def _covers_missing_scenes(self) -> List[Tuple[str, str]]:
        """(local scene id, StashDB scene id) for imported scenes without a cover.

        Scoped to metadata-only scenes linked to the active stash-box endpoint
        (only those can resolve a StashDB image). Scenes with a local file keep
        their own screenshots, and scenes without a StashDB link are skipped.
        """
        scene_filter = {
            "is_missing": "cover",
            "file_count": {"value": 0, "modifier": "EQUALS"},
            "stash_id_endpoint": {"endpoint": self.endpoint, "stash_id": "", "modifier": "NOT_NULL"},
        }
        missing: List[Tuple[str, str]] = []
        seen: Set[str] = set()
        page = 1
        while page <= 400:
            block = self.stash.scenes_page_covers(scene_filter, page, 500)
            scenes = block.get("scenes") or []
            if not scenes:
                break
            for scene in scenes:
                scene_id = str(scene.get("id") or "")
                box_id = ""
                for entry in scene.get("stash_ids") or []:
                    if str(entry.get("endpoint") or "") == self.endpoint:
                        box_id = str(entry.get("stash_id") or "")
                        break
                if scene_id and box_id and box_id not in seen:
                    seen.add(box_id)
                    missing.append((scene_id, box_id))
            if page * 500 >= (block.get("count") or 0):
                break
            page += 1
        return missing

    def _walk_target_cover_pages(self, unresolved: Set[str], resolved: Dict[str, List[str]]) -> Set[str]:
        """Resolve cover URLs by walking each subscribed target's catalog.

        A large missing set is mostly scenes imported by the enabled
        subscriptions, so walking those catalogs (newest releases first, 100
        scenes per request) resolves it in far fewer requests than one
        findScene per scene. Stops early once only COVERS_FINDSCENE_LIMIT ids
        are left (the caller resolves those individually). Returns the
        unresolved ids.
        """
        targets = collect_targets(self.state)
        if not targets:
            return unresolved
        pages = 0
        for target in targets:
            if len(unresolved) <= COVERS_FINDSCENE_LIMIT:
                break
            base_input: Dict[str, Any] = {
                "direction": "DESC",
                "sort": "DATE",
                "per_page": self.options.box_page_size,
            }
            if target["kind"] == "network":
                base_input["parentStudio"] = target["box_id"]
            else:
                base_input["studios"] = {"value": [target["box_id"]], "modifier": "EQUALS"}
            page = 1
            total = 0
            while len(unresolved) > COVERS_FINDSCENE_LIMIT and page <= COVERS_WALK_PAGE_CAP:
                input_obj = dict(base_input)
                input_obj["page"] = page
                result = self.box.scene_image_page(input_obj)
                scenes = result.get("scenes") or []
                total = result.get("count") or total
                if not scenes:
                    break
                for scene in scenes:
                    box_id = str(scene.get("id") or "")
                    if box_id in unresolved:
                        resolved[box_id] = [
                            str(image["url"])
                            for image in scene.get("images") or []
                            if isinstance(image, dict) and image.get("url")
                        ]
                        unresolved.discard(box_id)
                pages += 1
                page += 1
                if page * self.options.box_page_size >= total:
                    break
                if pages % 20 == 0:
                    log_info(
                        f"Covers: {len(resolved)} scene image URL(s) resolved so far "
                        f"({len(unresolved)} to go)"
                    )
            log_debug(
                f"{target['name']}: covers walk done - {len(resolved)} resolved, "
                f"{len(unresolved)} still to look up"
            )
        if unresolved:
            log_debug(f"Covers: {len(unresolved)} scene(s) not found in the target walks; resolving individually")
        return unresolved

    def _resolve_cover_urls(self, box_ids: Sequence[str]) -> Dict[str, List[str]]:
        """Map StashDB scene id -> image URLs (an empty list means none there)."""
        resolved: Dict[str, List[str]] = {}
        unresolved = set(box_ids)
        if len(unresolved) > COVERS_FINDSCENE_LIMIT:
            log_info(
                f"Covers: resolving {len(unresolved)} scene image URL(s), starting with "
                "walks of the subscribed catalogs"
            )
            unresolved = self._walk_target_cover_pages(unresolved, resolved)
        for position, box_id in enumerate(sorted(unresolved), start=1):
            resolved[box_id] = self.box.scene_images(box_id)
            if position % COVERS_PROGRESS_EVERY == 0:
                log_info(f"Covers: resolved {position}/{len(unresolved)} remaining scene image URL(s)")
        return resolved

    def _finish_covers(
        self, *, fetched: int, failed: int, no_image: int, total_missing: int, started: float
    ) -> Dict[str, Any]:
        """Store the covers report setting and build the task result."""
        remaining = max(total_missing - fetched, 0)
        report = {
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "missing": total_missing,
            "fetched": fetched,
            "failed": failed,
            "no_image": no_image,
            "remaining": remaining,
            "duration_s": round(time.monotonic() - started, 1),
        }
        self.stats["covers_fetched"] = fetched
        self.stats["covers_failed"] = failed
        self.stats["covers_no_image"] = no_image
        if self.options.dry_run:
            log_debug(f"DRY RUN - not storing the covers report: {json.dumps(report)}")
        else:
            try:
                self.stash.save_plugin_setting(COVERS_REPORT_SETTING, json.dumps(report))
            except ApiError as exc:
                log_warning(f"Could not store the covers report: {exc}")
        result = dict(report)
        result.pop("finished_at")
        return result

    def run_covers(self) -> Dict[str, Any]:
        """Fetch StashDB cover images for metadata-only scenes missing one.

        The missing set is recomputed from the local database on every run, so
        the pass is resumable: covers already stored drop out and an
        interrupted run continues where it stopped. StashDB requests (image
        resolution and image downloads) share the configured requests/min
        budget through the stash-box throttle.
        """
        if self.box is None:
            raise ApiError(
                "No StashDB endpoint/API key available. Configure StashDB under "
                "Settings -> Metadata Providers, or set the overrides on the "
                f"SMASH page ({PLUGIN_PAGE})."
            )

        started = time.monotonic()
        missing = self._covers_missing_scenes()
        total_missing = len(missing)
        self.stats["covers_missing"] = total_missing
        max_fetch = self.options.limit or 0
        if max_fetch:
            missing = missing[:max_fetch]

        if not missing:
            log_info("Covers: every imported scene already has a cover; nothing to do")
            return self._finish_covers(fetched=0, failed=0, no_image=0, total_missing=total_missing, started=started)

        if self.options.dry_run:
            images = self._resolve_cover_urls([box_id for _, box_id in missing])
            no_image = sum(1 for urls in images.values() if not urls)
            log_info(f"DRY RUN: would fetch {len(missing) - no_image} cover(s); {no_image} scene(s) have no image on StashDB")
            result = self._finish_covers(fetched=0, failed=0, no_image=no_image, total_missing=total_missing, started=started)
            result["would_fetch"] = len(missing) - no_image
            return result

        log_info(f"Covers: {len(missing)} scene(s) missing a cover, resolving StashDB images ...")
        images = self._resolve_cover_urls([box_id for _, box_id in missing])

        session = requests.Session()
        session.headers.update({"User-Agent": USER_AGENT})
        fetched = failed = no_image = 0
        total = len(missing)
        for position, (scene_id, box_id) in enumerate(missing, start=1):
            urls = images.get(box_id) or []
            if not urls:
                no_image += 1
            else:
                self.box.throttle(COVERS_IMAGE_MIN_INTERVAL)
                data_uri = self.fetch_cover_data_uri(session, urls[0])
                if data_uri is None:
                    failed += 1
                else:
                    try:
                        self.stash.update_scene(scene_id, {"cover_image": data_uri})
                        fetched += 1
                    except ApiError as exc:
                        failed += 1
                        log_warning(f"Could not store the cover for scene {scene_id}: {exc}")
            if position % COVERS_PROGRESS_EVERY == 0 or position == total:
                log_info(
                    f"Covers: {position}/{total} processed "
                    f"({fetched} fetched, {no_image} without image, {failed} failed)"
                )
                log_progress(position / total)
        return self._finish_covers(fetched=fetched, failed=failed, no_image=no_image, total_missing=total_missing, started=started)

    def _task_queued(self, task_name: str) -> bool:
        """True when one of this plugin's tasks is already queued or running."""
        try:
            jobs = self.stash.job_queue()
        except ApiError as exc:
            log_debug(f"Could not inspect the job queue: {exc}")
            return False
        return any(task_name in str(job.get("description") or "") for job in jobs)

    def _performers_missing_images(self) -> List[Tuple[str, str]]:
        """(local performer id, StashDB performer id) for performers missing a photo.

        Only performers linked to the active stash-box endpoint are resolved -
        the others have no image source. Placeholder image paths (Stash's
        ``...&default=true`` marker) count as missing.
        """
        data = self.stash.gql(Q_ALL_PERFORMERS)
        performers = ((data.get("findPerformers") or {}).get("performers")) or []
        missing: List[Tuple[str, str]] = []
        seen: Set[str] = set()
        for performer in performers:
            if has_custom_image(performer):
                continue
            box_id = ""
            for entry in performer.get("stash_ids") or []:
                if str(entry.get("endpoint") or "") == self.endpoint:
                    box_id = str(entry.get("stash_id") or "")
                    break
            performer_id = str(performer.get("id") or "")
            if box_id and performer_id and box_id not in seen:
                seen.add(box_id)
                missing.append((performer_id, box_id))
        return missing

    def run_performers(self) -> Dict[str, Any]:
        """Fetch StashDB photos for performers missing one.

        Only the image URL is handed to Stash (performerUpdate ``image``) -
        Stash downloads and stores the photo itself. The missing set is
        recomputed from the local database on every run, so the pass is
        resumable; StashDB lookups share the configured requests/min budget
        through the stash-box throttle.
        """
        if self.box is None:
            raise ApiError(
                "No StashDB endpoint/API key available. Configure StashDB under "
                "Settings -> Metadata Providers, or set the overrides on the "
                f"SMASH page ({PLUGIN_PAGE})."
            )

        started = time.monotonic()
        missing = self._performers_missing_images()
        total_missing = len(missing)
        self.stats["performers_missing"] = total_missing
        max_fetch = self.options.limit or 0
        if max_fetch:
            missing = missing[:max_fetch]

        if not missing:
            log_info("Performers: every linked performer already has a photo; nothing to do")
            return self._finish_performers(
                fetched=0, failed=0, no_image=0, total_missing=total_missing, started=started
            )

        if self.options.dry_run:
            log_info(f"DRY RUN: would fetch photos for {len(missing)} performer(s)")
            result = self._finish_performers(
                fetched=0, failed=0, no_image=0, total_missing=total_missing, started=started
            )
            result["would_fetch"] = len(missing)
            return result

        log_info(f"Performers: {len(missing)} performer(s) missing a photo, resolving StashDB images ...")
        fetched = failed = no_image = 0
        total = len(missing)
        for position, (performer_id, box_id) in enumerate(missing, start=1):
            image_url = self.box.performer_image_url(box_id)
            if not image_url:
                no_image += 1
            else:
                try:
                    self.stash.update_performer_image({"id": performer_id}, image_url)
                    fetched += 1
                except ApiError as exc:
                    failed += 1
                    log_warning(f"Could not store the photo for performer {performer_id}: {exc}")
            if position % PERFORMERS_PROGRESS_EVERY == 0 or position == total:
                log_info(
                    f"Performers: {position}/{total} processed "
                    f"({fetched} fetched, {no_image} without image, {failed} failed)"
                )
                log_progress(position / total)
        return self._finish_performers(
            fetched=fetched, failed=failed, no_image=no_image, total_missing=total_missing, started=started
        )

    def _finish_performers(
        self, *, fetched: int, failed: int, no_image: int, total_missing: int, started: float
    ) -> Dict[str, Any]:
        """Store the performer photos report setting and build the task result."""
        remaining = max(total_missing - fetched, 0)
        report = {
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "missing": total_missing,
            "fetched": fetched,
            "failed": failed,
            "no_image": no_image,
            "remaining": remaining,
            "duration_s": round(time.monotonic() - started, 1),
        }
        self.stats["performers_missing"] = total_missing
        self.stats["performers_fetched"] = fetched
        self.stats["performers_failed"] = failed
        self.stats["performers_no_image"] = no_image
        if self.options.dry_run:
            log_debug(f"DRY RUN - not storing the performer photos report: {json.dumps(report)}")
        else:
            try:
                self.stash.save_plugin_setting(PERFORMERS_REPORT_SETTING, json.dumps(report))
            except ApiError as exc:
                log_warning(f"Could not store the performer photos report: {exc}")
        result = dict(report)
        result.pop("finished_at")
        return result

    def _selected_targets(self) -> List[Dict[str, Any]]:
        """Enabled targets, narrowed to the picked sync dropdown studio.

        A sub-studio covered by an enabled network is not a regular target;
        picking it in the dropdown (or ``--target``) still selects just that
        one.
        """
        targets = collect_targets(self.state)
        if not self.options.only_target:
            return targets
        wanted = self.options.only_target
        exact = [target for target in targets if target["box_id"] == wanted]
        if exact:
            return exact
        return [
            target
            for target in collect_targets(self.state, include_covered=True)
            if target["box_id"] == wanted
        ]

    def run_sync(self) -> Dict[str, Any]:
        targets = self._selected_targets()
        if self.options.only_target and not targets:
            raise ApiError(
                f"No enabled subscription matches {self.options.only_target}. Pick a studio from the "
                "sync dropdown, or clear it to sync every enabled subscription."
            )
        if not targets:
            raise ApiError(
                "No enabled subscriptions found. Open "
                f"http://<stash-host>:9999{PLUGIN_PAGE} , add a StashDB studio or "
                "network and enable it, then run the sync task again."
            )

        # Watermarks are anchored to the run start (minus the overlap margin).
        self.run_started_at = datetime.now(timezone.utc)

        if self.options.dry_run:
            log_info("DRY RUN: no changes will be written to Stash.")

        # Ensure the studio/tag indexes exist even for the first target.
        self.stash.ensure_studio_index()
        self.stash.ensure_tag_index()

        # Fill in missing sub-studio lists for the UI (server-side).
        self.backfill_child_lists()

        total = len(targets)
        for position, target in enumerate(targets):
            self._target_progress_target = position / total
            self._target_progress_weight = 1.0 / total
            log_info(f"[{position + 1}/{total}] Syncing {target['name']} ({target['kind']}) ...")
            try:
                report = self.run_target(target)
            except ApiError as exc:
                self.stats["errors"] += 1
                report = {
                    "box_id": target["box_id"],
                    "name": target["name"],
                    "kind": target["kind"],
                    "account": target["account_name"],
                    "incremental": False,
                    "error": str(exc),
                }
                log_error(f"{target['name']} failed: {exc}")
            self.target_reports.append(report)

        # Persist the advanced watermarks for targets whose fetch completed.
        if not self.options.dry_run and self.watermarks != self._initial_watermarks:
            try:
                self.stash.save_plugin_setting(WATERMARK_SETTING, json.dumps(self.watermarks))
                log_info(f"Stored sync watermarks for {len(self.watermarks)} target(s)")
            except ApiError as exc:
                log_warning(f"Could not store sync watermarks: {exc}")

        tag_report: Optional[Dict[str, int]] = None
        if self.options.tag_enabled:
            log_info("Reconciling subscription tags ...")
            try:
                tag_report = self.reconcile_tags()
            except ApiError as exc:
                self.stats["errors"] += 1
                log_error(f"Tag reconcile failed: {exc}")

        # Keep the coverage report and the server export files fresh after
        # every sync (new subscriptions and imports show up right away).
        if not self.options.dry_run:
            try:
                self.run_export()
            except ApiError as exc:
                log_warning(f"Coverage refresh after sync failed: {exc}")

        # Chain the covers pass so imported scenes get their covers without a
        # second manual step: queue the "Fetch Cover Images" task on the Stash
        # server (tasks are serialized, so it starts right after this one). If
        # queueing is unavailable, run the pass inline instead.
        if self.options.auto_covers and not self.options.dry_run:
            if self._task_queued(COVERS_TASK_NAME):
                log_info(f"'{COVERS_TASK_NAME}' is already queued or running; not queueing it again")
            else:
                job_id: Optional[str] = None
                try:
                    job_id = self.stash.run_plugin_task(COVERS_TASK_NAME)
                except ApiError as exc:
                    log_warning(
                        f"Could not queue the '{COVERS_TASK_NAME}' task ({exc}); "
                        "running the covers pass inline instead"
                    )
                if job_id:
                    log_info(f"Queued '{COVERS_TASK_NAME}' as job {job_id}; it runs after this task")
                else:
                    log_info("Running the covers pass inline ...")
                    try:
                        covers = self.run_covers()
                    except ApiError as exc:
                        log_warning(f"Cover fetch failed: {exc}")
                    else:
                        log_info(
                            f"Covers: {covers['fetched']} fetched, {covers['no_image']} without an "
                            f"image, {covers['failed']} failed; {covers['remaining']} still missing"
                        )

        # Chain the performer photos pass too: tasks are serialized, so it
        # starts after the covers pass and fills the photos the import left
        # blank. Only the image URL is handed to Stash.
        if self.options.auto_performer_images and not self.options.dry_run:
            if self._task_queued(PERFORMERS_TASK_NAME):
                log_info(f"'{PERFORMERS_TASK_NAME}' is already queued or running; not queueing it again")
            else:
                performers_job: Optional[str] = None
                try:
                    performers_job = self.stash.run_plugin_task(PERFORMERS_TASK_NAME)
                except ApiError as exc:
                    log_warning(
                        f"Could not queue the '{PERFORMERS_TASK_NAME}' task ({exc}); "
                        "run it from Settings -> Tasks when needed"
                    )
                if performers_job:
                    log_info(f"Queued '{PERFORMERS_TASK_NAME}' as job {performers_job}; it runs after this task")

        if not self.options.dry_run:
            scenes = sorted(
                self.missing_removed_scenes.values(),
                key=lambda row: (
                    str(row.get("studio") or "").casefold(),
                    str(row.get("title") or "").casefold(),
                ),
            )
            try:
                self.stash.save_plugin_setting(
                    MISSING_REMOVED_REPORT_SETTING,
                    json.dumps(
                        {
                            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "skip_enabled": bool(self.options.skip_missing_removed),
                            "count": len(scenes),
                            "scenes": scenes,
                        }
                    ),
                )
            except ApiError as exc:
                log_warning(f"Could not store the Missing or Removed report: {exc}")

        log_progress(1.0)
        return {"targets": self.target_reports, "tags": tag_report}

    # -------------------------------------------------- stashdb submissions --

    def run_submit(self) -> Dict[str, Any]:
        """Process the StashDB submission queue.

        The Broken or missing links panel queues the public (non-member) form
        of a validated link; this task submits it to StashDB as a MODIFY edit.
        The browser cannot call StashDB directly (Stash's CSP blocks it), so
        the submission runs here. Nothing in the local library changes.
        """
        settings = self.stash.get_plugin_settings()
        queue = parse_stashdb_queue(settings.get(STASHDB_QUEUE_SETTING))
        results: List[Dict[str, Any]] = []
        remaining: List[Dict[str, Any]] = []
        if not queue:
            log_info("StashDB submission queue is empty; nothing to do")
        elif self.box is None:
            log_warning("No stash-box client available; leaving the queue untouched")
            remaining = queue
        else:
            sites: List[Dict[str, Any]] = []
            try:
                sites = self.box.query_sites()
            except ApiError as exc:
                log_warning(f"Could not load the stash-box site registry: {exc}")
            studio_site_id = ""
            for site in sites:
                if str(site.get("name") or "").strip().lower() == "studio":
                    studio_site_id = str(site.get("id") or "")
                    break
            for index, entry in enumerate(queue, start=1):
                log_info(f"[{index}/{len(queue)}] StashDB update for scene {entry['scene_id']} ...")
                result = self._submit_stashdb_entry(entry, sites, studio_site_id)
                results.append(result)
                if result.get("status") == "error":
                    entry["attempts"] = entry.get("attempts", 0) + 1
                    if entry["attempts"] < STASHDB_MAX_ATTEMPTS:
                        remaining.append(entry)
                    else:
                        log_warning(
                            f"Giving up on scene {entry['scene_id']} after {entry['attempts']} attempts"
                        )
                else:
                    log_info(
                        f"Scene {entry['scene_id']}: {result.get('detail') or result.get('status')}"
                    )
        if not self.options.dry_run:
            payload = {
                "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "results": results,
            }
            try:
                self.stash.save_plugin_setting(STASHDB_QUEUE_SETTING, json.dumps(remaining))
                self.stash.save_plugin_setting(STASHDB_SUBMISSIONS_SETTING, json.dumps(payload))
            except ApiError as exc:
                log_warning(f"Could not store the StashDB submission state: {exc}")
        return {"results": results, "remaining": remaining}

    def _submit_stashdb_entry(
        self,
        entry: Dict[str, Any],
        sites: Sequence[Dict[str, Any]],
        studio_site_id: str,
    ) -> Dict[str, Any]:
        """Submit one queued repair as a StashDB URL edit."""
        scene_id = entry["scene_id"]
        public_url = entry["url"]
        result: Dict[str, Any] = {
            "scene_id": scene_id,
            "url": public_url,
            "status": "error",
            "error": None,
            "applied": False,
        }
        if self.box is None:
            result["error"] = "no stash-box client"
            return result
        local = self.stash.get_scene(scene_id)
        if not local:
            result["error"] = "local scene not found"
            return result
        box_id = ""
        for ref in local.get("stash_ids") or []:
            if str(ref.get("endpoint") or "").strip().lower() == self.endpoint.strip().lower():
                box_id = str(ref.get("stash_id") or "")
                break
        if not box_id:
            result["error"] = "no stash-box id for this scene"
            return result
        try:
            existing = self.box.query_scene_urls(box_id)
        except ApiError as exc:
            result["error"] = f"could not read the StashDB URLs: {exc}"
            return result
        existing_urls = [item["url"] for item in existing]
        lines = [public_url] + [
            url
            for url in existing_urls
            if url != public_url and not _host_matches(_host_of(url), ARCHIVE_URL_HOSTS)
        ]
        if lines == existing_urls:
            result["status"] = "skipped"
            result["detail"] = "already on StashDB"
            return result
        by_url = {item["url"]: item for item in existing}
        url_inputs: List[Dict[str, str]] = []
        for url in lines:
            site_id = (
                (by_url.get(url) or {}).get("site_id")
                or _site_id_for_url(url, sites)
                or studio_site_id
            )
            if not site_id:
                result["error"] = f"no stash-box site for {url}"
                return result
            url_inputs.append({"url": url, "site_id": site_id})
        if self.options.dry_run:
            result["status"] = "would_submit"
            result["detail"] = "DRY RUN - would submit: " + ", ".join(
                f"{item['url']} [{item['site_id']}]" for item in url_inputs
            )
            return result
        try:
            edit = self.box.submit_scene_edit(
                box_id,
                url_inputs,
                "URL updated via [SMASH](https://github.com/goodtimes2/SMASH) (user-validated link repair)",
            )
        except ApiError as exc:
            result["error"] = str(exc)
            return result
        result["status"] = "submitted"
        result["applied"] = bool(edit.get("applied"))
        result["edit_status"] = edit.get("status")
        if result["applied"]:
            result["detail"] = "submitted and applied"
        elif result.get("edit_status"):
            result["detail"] = f"submitted ({result['edit_status']})"
        else:
            result["detail"] = "submitted"
        return result

    def run_reconcile(self) -> Dict[str, Any]:
        if not self.options.tag_enabled:
            log_warning("Tagging is disabled in the plugin settings; nothing to reconcile")
            return {"tags": None}
        self.stash.ensure_studio_index()
        self.stash.ensure_tag_index()
        # Re-resolve studio ids for targets (tag reconcile needs them).
        for target in collect_targets(self.state):
            cache_key = (self.endpoint, target["box_id"])
            if cache_key not in self._studio_id_cache:
                target_studio = {"id": target["box_id"], "name": target["name"]}
                if target.get("parent_box_id"):
                    target_studio["parent"] = {
                        "id": target["parent_box_id"],
                        "name": target.get("parent_name") or target["parent_box_id"],
                    }
                self._studio_id_cache[cache_key] = self.resolve_studio(target_studio)
        log_progress(0.5)
        tags = self.reconcile_tags()
        log_progress(1.0)
        return {"tags": tags}

    def run_cleanup_missing_removed(self) -> Dict[str, Any]:
        """Clean up already-imported scenes carrying StashDB's Missing or Removed tag.

        Fileless scenes are deleted; scenes with a local file are kept and
        reported. No StashDB calls are made - this is the optional cleanup
        step for scenes imported before the import skip existed. The report
        keeps each affected scene's title/studio and StashDB link so the list
        can be reviewed after the fact.
        """
        tag = None
        for name in (MISSING_REMOVED_TAG_NAME, "Missing/Removed"):
            tag = self.stash.find_tag_by_name(name)
            if tag:
                break
        report: Dict[str, Any] = {
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "dry_run": self.options.dry_run,
            "tag": MISSING_REMOVED_TAG_NAME,
            "found": bool(tag),
            "deleted": 0,
            "kept": 0,
            "errors": 0,
            "scenes": [],
        }
        if not tag:
            log_info(f'Tag "{MISSING_REMOVED_TAG_NAME}" was not found locally; nothing to clean up')
            if not self.options.dry_run:
                try:
                    self.stash.save_plugin_setting(
                        MISSING_REMOVED_CLEANUP_REPORT_SETTING, json.dumps(report)
                    )
                except ApiError as exc:
                    log_warning(f"Could not store the Missing or Removed cleanup report: {exc}")
            return report

        tag_id = str(tag["id"])
        scene_filter: Dict[str, Any] = {
            "tags": {"value": [tag_id], "modifier": "INCLUDES", "depth": 0}
        }
        scope = "all studios"
        if self.options.cleanup_studio_id:
            scene_filter["studios"] = {
                "value": [str(self.options.cleanup_studio_id)],
                "modifier": "INCLUDES",
                "depth": -1,
            }
            scope = "studio " + str(self.options.cleanup_studio_id)
        report["scope"] = scope
        scenes: List[Dict[str, Any]] = []
        page = 1
        while page <= 200:
            block = self.stash.scenes_page_missing_removed(scene_filter, page, 500)
            rows = block.get("scenes") or []
            if not rows:
                break
            scenes.extend(rows)
            if page * 500 >= (block.get("count") or 0):
                break
            page += 1

        doomed: List[str] = []
        entries: List[Dict[str, Any]] = []
        endpoint_key = str(self.endpoint or "").strip().lower()
        for scene in scenes:
            local_id = str(scene.get("id") or "").strip()
            if not local_id:
                continue
            has_files = bool(scene.get("files"))
            stash_id = ""
            fallback_stash_id = ""
            for ref in scene.get("stash_ids") or []:
                if not isinstance(ref, dict):
                    continue
                ref_id = str(ref.get("stash_id") or "").strip()
                if not ref_id:
                    continue
                if not fallback_stash_id:
                    fallback_stash_id = ref_id
                if str(ref.get("endpoint") or "").strip().lower() == endpoint_key:
                    stash_id = ref_id
                    break
            stash_id = stash_id or fallback_stash_id
            studio = scene.get("studio") or {}
            if not isinstance(studio, dict):
                studio = {}
            blocked_tags: List[str] = []
            for tag in scene.get("tags") or []:
                if not isinstance(tag, dict):
                    continue
                name = str(tag.get("name") or "").strip()
                if (
                    name
                    and self.blocked_tag_names
                    and name.casefold() in self.blocked_tag_names
                    and name not in blocked_tags
                ):
                    blocked_tags.append(name)
            entries.append(
                {
                    "local_id": local_id,
                    "stash_id": stash_id,
                    "title": str(scene.get("title") or ""),
                    "studio_id": str(studio.get("id") or ""),
                    "studio": str(studio.get("name") or ""),
                    "date": str(scene.get("date") or ""),
                    "stashdb_url": self._stashdb_scene_url(stash_id),
                    "status": "kept" if has_files else "deleted",
                    "blocked": bool(blocked_tags),
                    "blocked_tags": blocked_tags,
                }
            )
            if has_files:
                report["kept"] += 1
            else:
                doomed.append(local_id)

        if self.options.dry_run:
            report["deleted"] = len(doomed)
        else:
            for start in range(0, len(doomed), 100):
                chunk = doomed[start : start + 100]
                try:
                    self.stash.bulk_destroy_scenes(chunk)
                    report["deleted"] += len(chunk)
                except ApiError as exc:
                    report["errors"] += len(chunk)
                    log_warning(f"Could not delete Missing or Removed scenes: {exc}")
        report["scenes"] = entries
        log_info(
            f'Missing or Removed cleanup: {report["deleted"]} fileless scene(s) '
            f'deleted, {report["kept"]} kept (local file)'
            + (f', {report["errors"]} error(s)' if report["errors"] else "")
        )
        if not self.options.dry_run:
            try:
                self.stash.save_plugin_setting(
                    MISSING_REMOVED_CLEANUP_REPORT_SETTING, json.dumps(report)
                )
            except ApiError as exc:
                log_warning(f"Could not store the Missing or Removed cleanup report: {exc}")
        return report

    def run_probe(self) -> Dict[str, Any]:
        """Answer one worth-it stats lookup for the SMASH page.

        The Stash UI cannot query StashDB from the browser (Stash's CSP
        blocks external connections), so the page's "Worth it?" buttons
        queue this task; the result is merged into the stashdb_stats setting
        under "<box id>|<studio|network>|<since or empty>" and the page
        polls the setting for it. Failures are recorded on the entry so the
        page can show what went wrong. Makes no library changes.
        """
        box_id = str(self.options.probe_box_id or "").strip()
        kind = "network" if self.options.probe_kind == "network" else "studio"
        since = self.options.probe_since
        key = probe_cache_key(box_id, kind, since)
        entry: Dict[str, Any] = {
            "request_id": self.options.probe_request_id,
            "at": int(time.time()),
            "version": PROBE_ENTRY_VERSION,
            "missing_removed": 0,
        }
        if not box_id:
            entry["error"] = "the page did not send a studio id"
        elif self.box is None:
            entry["error"] = "no stash-box is configured for SMASH"
        else:
            try:
                # The page cannot tell a studio from a network (its own
                # stash-box search is blocked by Stash's CSP), so when the
                # lookup comes in as a plain studio, the sub-studio count
                # decides: anything with sub-studios counts as a network so
                # the catalog number covers all of it.
                effective_kind = kind
                if kind == "studio" and self.box.sub_studio_count(box_id):
                    effective_kind = "network"
                    log_info(f"Studio {box_id} has sub-studios; counting it as a network")
                input_base: Dict[str, Any] = {
                    "page": 1,
                    "per_page": 1,
                    "direction": "DESC",
                    "sort": "DATE",
                }
                if effective_kind == "network":
                    input_base["parentStudio"] = box_id
                else:
                    input_base["studios"] = {"value": [box_id], "modifier": "EQUALS"}

                # StashDB's Missing or Removed scenes are not available to
                # stream, so leave them out of the catalog value / pace /
                # decade counts and bubble the excluded count up separately.
                missing_removed_tag_id: Optional[str] = None
                try:
                    missing_removed_tag_id = self.box.tag_id_by_name(MISSING_REMOVED_TAG_NAME)
                except ApiError as exc:
                    log_warning(f"Could not resolve StashDB's {MISSING_REMOVED_TAG_NAME} tag: {exc}")

                filtered_base = dict(input_base)
                if missing_removed_tag_id:
                    filtered_base["tags"] = {
                        "value": [missing_removed_tag_id],
                        "modifier": "EXCLUDES",
                    }

                if missing_removed_tag_id:
                    try:
                        include_base = dict(input_base)
                        include_base["tags"] = {
                            "value": [missing_removed_tag_id],
                            "modifier": "INCLUDES",
                        }
                        entry["missing_removed"] = int(
                            self.box.query_scenes(include_base).get("count") or 0
                        )
                    except ApiError as exc:
                        log_debug(f"StashDB Missing or Removed count failed for {box_id}: {exc}")

                # One query answers the catalog size and the latest release.
                newest = self.box.query_scenes(dict(filtered_base))
                entry["total"] = int(newest.get("count") or 0)
                scenes = newest.get("scenes") or []
                if scenes:
                    scene = scenes[0] or {}
                    entry["latest"] = scene.get("release_date") or scene.get("date")

                def count_with(extra: Dict[str, Any]) -> int:
                    input_obj = dict(filtered_base)
                    input_obj.update(extra)
                    return int(self.box.query_scenes(input_obj).get("count") or 0)

                entry["recent30"] = count_with(
                    {"date": {"value": probe_days_ago_iso(PROBE_RECENT_DAYS), "modifier": "GREATER_THAN"}}
                )
                if since:
                    entry["since"] = count_with(
                        {"date": {"value": since, "modifier": "GREATER_THAN"}}
                    )

                # Era buckets from cumulative counts - total, then how many
                # released since each boundary. Isolated so a failing count
                # only drops this line, not the whole lookup.
                try:
                    cumulative = [
                        count_with({"date": {"value": boundary, "modifier": "GREATER_THAN"}})
                        for _key, _label, boundary in ERA_TIERS
                    ]
                except ApiError as exc:
                    log_debug(f"StashDB era counts failed for {box_id}: {exc}")
                else:
                    counts = [entry["total"] - cumulative[0]]
                    for index in range(len(cumulative)):
                        upper = cumulative[index + 1] if index + 1 < len(cumulative) else 0
                        counts.append(cumulative[index] - upper)
                    labels = [("pre2000", "pre-2000")] + [
                        (key, label) for key, label, _boundary in ERA_TIERS
                    ]
                    entry["eras"] = [
                        {"key": key, "label": label, "count": counts[index]}
                        for index, (key, label) in enumerate(labels)
                    ]
                log_info(
                    f"Worth-it stats for {box_id} [{effective_kind}]: {entry['total']} available scene(s)"
                    + (
                        f" ({entry.get('missing_removed', 0)} Missing or Removed excluded)"
                        if entry.get("missing_removed")
                        else ""
                    )
                    + f", {entry['recent30']} released in the last {PROBE_RECENT_DAYS} days"
                    + (f", {entry['since']} since {since}" if since else "")
                    + (f", latest {entry['latest']}" if entry.get("latest") else "")
                )
            except ApiError as exc:
                entry["error"] = str(exc)
                log_warning(f"Worth-it stats lookup for {box_id} failed: {exc}")
        if not self.options.dry_run:
            try:
                current = self.stash.get_plugin_settings().get(PROBE_SETTING)
                self.stash.save_plugin_setting(
                    PROBE_SETTING, json.dumps(merge_probe_cache(current, key, entry))
                )
            except ApiError as exc:
                log_warning(f"Could not store the worth-it stats cache: {exc}")
        return {"key": key, "entry": entry, "box_id": box_id, "kind": kind}

    def run_rewrite(self) -> Dict[str, Any]:
        """Re-apply the stream URL rewrite rules to already-imported scenes.

        A local pass: no StashDB calls. Scenes of the covered studios get
        their stored URL lists re-ranked with the current rules (and the
        via-member routing), so a scene imported before the rules were added
        starts opening the member area. Only scenes whose list changes are
        patched; the original URL stays in the list as an alternate.
        """
        report = {"updated": 0, "unchanged": 0, "errors": 0, "checked": 0, "skipped": None}
        rules = self.options.url_rewrites
        if not rules:
            log_warning("No Stream URL rewrites are set; nothing to re-apply")
            report["skipped"] = "no Stream URL rewrites are set"
            return report

        targets = self._selected_targets()
        if self.options.only_target and not targets:
            log_warning(
                f"No enabled subscription matches {self.options.only_target}; nothing to re-apply"
            )
            report["skipped"] = f"no enabled subscription matches {self.options.only_target}"
            return report

        index = self.stash.ensure_studio_index()
        allowed_all: Set[str] = set()
        member_hosts: Dict[str, str] = {}
        for target in targets:
            local_id, allowed = self._target_local_set(target, index)
            if local_id is None:
                continue
            allowed_all |= allowed
            host = target.get("member_host") if target.get("via_member") else None
            if host:
                for studio_id in allowed:
                    member_hosts.setdefault(studio_id, str(host))
        if not allowed_all:
            log_warning("No enabled subscriptions resolved to local studios; nothing to do")
            report["skipped"] = "no enabled subscriptions resolved to local studios"
            return report

        # Scene rows carry their studio's URLs (ranking keeps official hosts
        # above unrelated ones, same as a sync would).
        rows: List[Dict[str, Any]] = []
        page = 1
        # depth 0: exact allowed set (descendants are included already).
        scene_filter = {"studios": {"value": sorted(allowed_all), "modifier": "INCLUDES", "depth": 0}}
        while page <= 200:
            block = self.stash.scenes_page_studio_urls(scene_filter, page, 500)
            scenes = block.get("scenes") or []
            rows.extend(scenes)
            if not scenes or page * 500 >= (block.get("count") or 0):
                break
            page += 1
        report["checked"] = len(rows)
        log_info(f"Checking {len(rows)} scene(s) for URL rewrites")

        for scene in rows:
            scene_id = str(scene.get("id"))
            current = [u for u in (scene.get("urls") or []) if isinstance(u, str) and u.strip()]
            if not current:
                report["unchanged"] += 1
                continue
            studio = scene.get("studio") or {}
            studio_id = str(studio.get("id") or "")
            studio_urls = [u for u in (studio.get("urls") or []) if isinstance(u, str) and u.strip()]
            ranked = rank_scene_urls(
                current,
                studio_urls,
                rules,
                member_host=member_hosts.get(studio_id),
            )
            if ranked == current:
                report["unchanged"] += 1
                continue
            if self.options.dry_run:
                log_info(f"DRY RUN: would rewrite the URL list of scene {scene_id}")
                report["updated"] += 1
                continue
            try:
                self.stash.update_scene(scene_id, {"urls": ranked})
                report["updated"] += 1
            except ApiError as exc:
                report["errors"] += 1
                log_warning(f"Could not rewrite scene {scene_id}: {exc}")
        # Mirror into the run stats so the page's "Last run" line shows the
        # repair counts (updated = scenes whose URL list was patched).
        self.stats["updated"] += report["updated"]
        self.stats["unchanged"] += report["unchanged"]
        self.stats["errors"] += report["errors"]
        log_info(
            f"Stream URL rewrites: {report['updated']} scene(s) updated, "
            f"{report['unchanged']} unchanged"
            + (f", {report['errors']} error(s)" if report["errors"] else "")
        )
        return report

    # ---------------------------------------------------- link liveness --

    def run_link_check(self) -> Dict[str, Any]:
        """Validate a small, cache-aware batch of stream links.

        Manual only (the page queues it). The batch is picked least-recently
        checked first and round-robin per host, so a batch never sends a
        burst of requests to one studio. The candidate is the scene's actual
        watch link - normally the rewritten member-area URL - so member links
        are what get validated. Archive snapshots and metadata hosts are
        skipped; login walls stay unverified.
        """
        batch = max(1, min(self.options.link_batch or LINK_CHECK_DEFAULT_BATCH, LINK_CHECK_MAX_BATCH))
        subscribed = self.stash.find_tag_by_name(self.options.subscribed_tag_name)
        if not subscribed:
            raise ApiError(
                f'The "{self.options.subscribed_tag_name}" tag does not exist yet - '
                "run the sync or the tag task first."
            )

        scene_filter: Dict[str, Any] = {
            "tags": {"value": [str(subscribed["id"])], "modifier": "INCLUDES_ALL", "depth": 0},
            "file_count": {"value": 0, "modifier": "EQUALS"},
        }
        if self.options.link_studio_id:
            scene_filter["studios"] = {
                "value": [str(self.options.link_studio_id)],
                "modifier": "INCLUDES",
                "depth": self.options.link_depth,
            }

        scenes: List[Dict[str, Any]] = []
        page = 1
        while page <= 200:
            block = self.stash.scenes_page_links(scene_filter, page, 500)
            rows = block.get("scenes") or []
            if not rows:
                break
            scenes.extend(rows)
            if page * 500 >= (block.get("count") or 0):
                break
            page += 1
        log_info(f"Link check: {len(scenes)} stream-only subscribed scene(s) in scope")

        settings = self.stash.get_plugin_settings(refresh=True)
        raw_cache = settings.get(LINK_CHECK_CACHE_SETTING)
        cache = parse_link_check_cache(raw_cache)
        host_cooldowns = parse_link_check_hosts(raw_cache)
        now = time.time()
        host_cooldowns = {
            host: entry for host, entry in host_cooldowns.items() if float(entry.get("until") or 0) > now
        }

        # Member/rewrite hosts: these are the watch links the user cares
        # about, so include them instead of protecting them from the check.
        # The checker still uses no cookies/credentials and keeps its strict
        # pacing and cooldowns.
        member_hosts: Set[str] = set()
        for rule in self.options.url_rewrites:
            set_host = link_check_member_host(rule.get("set_host"))
            if set_host:
                member_hosts.add(set_host)
            target_host = link_check_member_host(rule.get("target"))
            if target_host:
                member_hosts.add(target_host)
        for account in self.state.get("accounts") or []:
            if not isinstance(account, dict):
                continue
            account_host = link_check_member_host(account.get("member_host"))
            if account_host:
                member_hosts.add(account_host)
        for target in collect_targets(self.state):
            if target.get("member_host"):
                host = link_check_member_host(target["member_host"])
                if host:
                    member_hosts.add(host)

        # One candidate per unique URL; collect every scene that uses it.
        by_url: Dict[str, Dict[str, Any]] = {}
        fresh = 0
        no_url = 0
        for scene in scenes:
            studio = scene.get("studio") or {}
            url = link_check_candidate_url(scene.get("urls") or [], member_hosts)
            if not url:
                no_url += 1
                continue
            host = _link_check_host(url)
            is_member = link_check_url_is_member(url, member_hosts)
            key = link_check_cache_key(url)
            entry = cache.get(key)
            if not self.options.link_force and link_check_is_fresh(entry, now):
                fresh += 1
                continue
            record = by_url.get(key)
            if record is None:
                record = {
                    "key": key,
                    "url": url,
                    "host": host,
                    "member": is_member,
                    "checked_ts": float((entry or {}).get("checked_ts") or 0),
                    "scene_ids": [],
                    "scene_id": str(scene.get("id")),
                    "title": str(scene.get("title") or ""),
                    "studio_name": str(studio.get("name") or ""),
                    "studio_id": str(studio.get("id") or ""),
                }
                by_url[key] = record
            if str(scene.get("id")) not in record["scene_ids"]:
                record["scene_ids"].append(str(scene.get("id")))

        cooldown_skipped = 0
        candidates: List[Dict[str, Any]] = []
        for candidate in by_url.values():
            cooldown = host_cooldowns.get(candidate["host"])
            if cooldown and float(cooldown.get("until") or 0) > now:
                cooldown_skipped += 1
                continue
            candidates.append(candidate)
        candidates.sort(key=lambda row: (row["checked_ts"], row["url"]))
        # Round-robin across hosts so one batch spreads across studios.
        buckets: Dict[str, List[Dict[str, Any]]] = {}
        for candidate in candidates:
            buckets.setdefault(candidate["host"] or "", []).append(candidate)
        picked: List[Dict[str, Any]] = []
        host_order = sorted(buckets.keys(), key=lambda host: buckets[host][0]["checked_ts"])
        while len(picked) < batch and any(buckets[host] for host in host_order):
            for host in host_order:
                if buckets[host] and len(picked) < batch:
                    picked.append(buckets[host].pop(0))

        report: Dict[str, Any] = {
            "ran_at": datetime.now(timezone.utc).isoformat(),
            "scope": (
                "studio " + str(self.options.link_studio_id)
                if self.options.link_studio_id
                else "all stream-only subscribed scenes"
            ),
            "batch": batch,
            "checked": 0,
            "alive": 0,
            "dead": 0,
            "restricted": 0,
            "unknown": 0,
            "fresh_skipped": fresh,
            "cooldown_skipped": cooldown_skipped,
            "member_checked": 0,
            "member_dead": 0,
            "member_alive": 0,
            "no_url": no_url,
            "remaining": 0,
            "cached_urls": len(cache),
            "results": [],
        }

        dead_scene_ids: Set[str] = set()
        alive_scene_ids: Set[str] = set()
        rate_limited_hosts: Set[str] = set()
        # Fresh session: no cookies, no auth headers, no plugin credentials.
        session = requests.Session()
        last_request_at = 0.0
        last_host_at: Dict[str, float] = {}

        for candidate in picked:
            host = candidate["host"] or ""
            if host in rate_limited_hosts:
                continue
            wait_global = LINK_CHECK_GLOBAL_INTERVAL - (time.monotonic() - last_request_at)
            wait_host = LINK_CHECK_HOST_INTERVAL - (time.monotonic() - last_host_at.get(host, 0.0))
            wait = max(wait_global, wait_host, 0.0)
            if wait > 0:
                time.sleep(wait)
            result = check_http_link(session, candidate["url"])
            # Never carry server-set cookies between links.
            session.cookies.clear()
            last_request_at = time.monotonic()
            last_host_at[host] = last_request_at
            checked_wall = time.time()
            checked_iso = datetime.now(timezone.utc).isoformat()
            status = str(result.get("status") or LINK_STATUS_UNKNOWN)
            cache[candidate["key"]] = {
                "url": candidate["url"],
                "host": host,
                "status": status,
                "http": result.get("http"),
                "final_url": result.get("final_url") or "",
                "detail": result.get("detail") or "",
                "checked_at": checked_iso,
                "checked_ts": checked_wall,
            }
            if result.get("rate_limited"):
                rate_limited_hosts.add(host)
                cooldown = LINK_CHECK_COOLDOWN_SECONDS
                retry_after = result.get("retry_after")
                if retry_after is not None:
                    cooldown = max(cooldown, min(float(retry_after), float(LINK_CHECK_MAX_COOLDOWN_SECONDS)))
                cooldown = min(float(cooldown), float(LINK_CHECK_MAX_COOLDOWN_SECONDS))
                host_cooldowns[host] = {
                    "until": checked_wall + cooldown,
                    "reason": "HTTP " + str(result.get("http") or "rate limit"),
                }
            if status == LINK_STATUS_DEAD:
                report["dead"] += 1
                dead_scene_ids.update(candidate["scene_ids"])
                if candidate.get("member"):
                    report["member_dead"] += 1
                log_info(
                    f"Link check: DEAD {candidate['url']} (HTTP {result.get('http')}) - "
                    f"{candidate['studio_name'] or 'unknown studio'}"
                )
            elif status == LINK_STATUS_ALIVE:
                report["alive"] += 1
                alive_scene_ids.update(candidate["scene_ids"])
                if candidate.get("member"):
                    report["member_alive"] += 1
            elif status == LINK_STATUS_RESTRICTED:
                report["restricted"] += 1
            else:
                report["unknown"] += 1
            if candidate.get("member"):
                report["member_checked"] += 1
            report["checked"] += 1
            report["results"].append(
                {
                    "scene_id": candidate["scene_id"],
                    "scene_ids": candidate["scene_ids"],
                    "title": candidate["title"],
                    "studio_id": candidate["studio_id"],
                    "studio": candidate["studio_name"],
                    "url": candidate["url"],
                    "host": host,
                    "member": bool(candidate.get("member")),
                    "status": status,
                    "http": result.get("http"),
                    "detail": result.get("detail") or "",
                    "checked_at": checked_iso,
                }
            )
        session.close()

        # Anything selected but stopped by a 429/503, plus every candidate
        # outside this batch, stays due for a later run.
        report["remaining"] = max(0, len(candidates) - report["checked"]) + cooldown_skipped
        report["rate_limited_hosts"] = sorted(rate_limited_hosts)
        report["cached_urls"] = len(cache)

        # The Dead link tag follows the checks: confirmed 404/410 scenes get
        # it, scenes checked alive lose it. Restricted/unknown left alone.
        dead_tag_id: Optional[str] = None
        if self.options.dead_link_tag_name:
            existing = self.stash.find_tag_by_name(self.options.dead_link_tag_name)
            if existing:
                dead_tag_id = str(existing["id"])
            if dead_scene_ids and not self.options.dry_run:
                dead_tag = self.stash.ensure_tag(self.options.dead_link_tag_name)
                dead_tag_id = str(dead_tag["id"]) if dead_tag else None
            if dead_tag_id and alive_scene_ids and not self.options.dry_run:
                self.stash.bulk_scene_tags(sorted(alive_scene_ids), dead_tag_id, "REMOVE")
        if dead_tag_id and dead_scene_ids and not self.options.dry_run:
            self.stash.bulk_scene_tags(sorted(dead_scene_ids), dead_tag_id, "ADD")
        report["dead_tagged"] = len(dead_scene_ids) if dead_tag_id else 0
        report["alive_untagged"] = len(alive_scene_ids) if dead_tag_id else 0

        if len(cache) > LINK_CHECK_CACHE_MAX:
            kept = sorted(cache.items(), key=lambda item: item[1].get("checked_ts") or 0, reverse=True)
            cache = dict(kept[:LINK_CHECK_CACHE_MAX])
        if not self.options.dry_run:
            save_hosts = {
                host: entry
                for host, entry in host_cooldowns.items()
                if float(entry.get("until") or 0) > time.time()
            }
            self.stash.save_plugin_setting(
                LINK_CHECK_CACHE_SETTING, json.dumps({"entries": cache, "hosts": save_hosts})
            )
            self.stash.save_plugin_setting(
                LINK_CHECK_REPORT_SETTING, json.dumps(report)
            )
        return report

    def run_status(self) -> Dict[str, Any]:
        """Resolve every configured subscription against the local database."""
        index = self.stash.ensure_studio_index()
        targets = collect_targets(self.state)
        report: List[Dict[str, Any]] = []

        accounts_out: List[Dict[str, Any]] = []
        for account in self.state.get("accounts") or []:
            if not isinstance(account, dict) or account.get("enabled") is False:
                continue
            status = account_status(account)
            accounts_out.append(
                {
                    "name": (account.get("name") or "").strip() or "Subscription",
                    "status": status["status"],
                    "expires_at": status["expires_at"],
                    "days_left": status["days_left"],
                }
            )

        for target in targets:
            local = index.find_by_stash_id(self.endpoint, target["box_id"]) or index.find_by_name(target["name"])
            local_id = str(local["id"]) if local else None
            allowed = ({local_id} | index.descendants_of(local_id)) if local_id else set()
            for excluded_box_id in target.get("excluded_box_ids") or []:
                excluded_local = index.find_by_stash_id(self.endpoint, excluded_box_id)
                if excluded_local is None:
                    continue
                excluded_id = str(excluded_local["id"])
                allowed -= {excluded_id} | index.descendants_of(excluded_id)
            local_scene_count = 0
            if local_id:
                block = self.stash.scenes_page(
                    {"studios": {"value": sorted(allowed), "modifier": "INCLUDES", "depth": 0}}, 1, 1
                )
                local_scene_count = block.get("count") or 0
            box_scene_count: Optional[int] = None
            if self.box is not None:
                try:
                    input_obj: Dict[str, Any] = {
                        "page": 1,
                        "per_page": 1,
                        "direction": "DESC",
                        "sort": "DATE",
                    }
                    if target["kind"] == "network":
                        input_obj["parentStudio"] = target["box_id"]
                    else:
                        input_obj["studios"] = {"value": [target["box_id"]], "modifier": "EQUALS"}
                    box_scene_count = (self.box.query_scenes(input_obj).get("count")) or 0
                except ApiError as exc:
                    log_debug(f"StashDB count lookup failed for {target['name']}: {exc}")
            report.append(
                {
                    "name": target["name"],
                    "kind": target["kind"],
                    "account": target["account_name"],
                    "box_id": target["box_id"],
                    "local_studio_id": local_id,
                    "local_scene_count": local_scene_count,
                    "box_scene_count": box_scene_count,
                    "resolved": local_id is not None,
                }
            )
            log_info(
                f"{target['name']} [{target['kind']}] -> local id {local_id or 'not imported yet'}, "
                f"{local_scene_count} local scene(s)"
                + (f", {box_scene_count} on StashDB" if box_scene_count is not None else "")
            )
        return {"targets": report, "accounts": accounts_out}


# --------------------------------------------------------------------------
# Entrypoint
# --------------------------------------------------------------------------


def read_task_input() -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Read the raw plugin interface JSON from stdin (if piped)."""
    try:
        stdin = sys.stdin
        if stdin is None or stdin.isatty():
            return {}, {}
        raw = stdin.read()
        if not raw or not raw.strip():
            return {}, {}
        payload = json.loads(raw)
        if isinstance(payload, dict):
            connection = payload.get("server_connection") or {}
            args = payload.get("args") or {}
            if isinstance(connection, dict) and isinstance(args, dict):
                log_debug(
                    "Received task input from stdin: "
                    f"args={list(args.keys())}, connection={'yes' if connection else 'no'}"
                )
                return connection, args
    except Exception as exc:  # pragma: no cover - defensive
        log_debug(f"Could not parse stdin task input: {exc}")
    return {}, {}


def build_stash_client(connection: Dict[str, Any], cli: argparse.Namespace) -> StashClient:
    url = cli.stash_url or DEFAULT_STASH_URL
    cookie: Optional[str] = cli.stash_cookie

    if connection and not cli.stash_url:
        scheme = connection.get("Scheme") or "http"
        port = connection.get("Port") or 9999
        url = f"{scheme}://localhost:{port}/graphql"

    if connection and not cookie:
        session_cookie = connection.get("SessionCookie") or {}
        if isinstance(session_cookie, dict):
            name = session_cookie.get("Name")
            value = session_cookie.get("Value")
            if name and value:
                cookie = f"{name}={value}"

    return StashClient(url, cookie=cookie)


def resolve_stash_box(
    configuration: Dict[str, Any], settings: Dict[str, Any], cli: argparse.Namespace
) -> Tuple[str, Optional[str], int]:
    """Pick the StashDB endpoint + API key (CLI > plugin settings > Stash config)."""
    boxes = ((configuration.get("general") or {}).get("stashBoxes")) or []

    default_box: Optional[Dict[str, Any]] = None
    for box in boxes:
        if not isinstance(box, dict) or not box.get("endpoint"):
            continue
        name = str(box.get("name") or "").lower()
        endpoint = str(box.get("endpoint") or "").lower()
        if "stashdb" in name or "stashdb" in endpoint:
            default_box = box
            break
        if default_box is None:
            default_box = box

    endpoint = (
        cli.endpoint
        or str(settings.get("stash_box_endpoint") or "").strip()
        or (str(default_box.get("endpoint")) if default_box else "")
        or DEFAULT_STASHDB_ENDPOINT
    )
    api_key = (
        cli.api_key
        or str(settings.get("stash_box_api_key") or "").strip()
        or (str(default_box.get("api_key")) if default_box else "")
        or None
    )
    max_rpm = 60
    if default_box:
        try:
            max_rpm = int(default_box.get("max_requests_per_minute") or 60)
        except (TypeError, ValueError):
            max_rpm = 60
    if max_rpm <= 0:
        max_rpm = 60
    return endpoint, api_key, max_rpm


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="smash.py",
        description="SMASH (Subscription Manager And Stream Handler) - Stash plugin task",
    )
    parser.add_argument("--mode", choices=["sync", "covers", "reconcile", "rewrite", "export", "status", "submit", "probe", "links", "cleanup_missing"], default=None,
                        help="Task mode (default: sync, or the 'mode' task argument).")
    parser.add_argument("--dry-run", action="store_true", help="Log actions without changing anything.")
    parser.add_argument("--full", action="store_true",
                        help="Ignore stored sync watermarks and walk the whole StashDB catalog for "
                             "every target (watermarks still advance afterwards).")
    parser.add_argument("--target", default=None,
                        help="Sync only the subscription with this StashDB studio id (box id).")
    parser.add_argument("--studio-id", dest="link_studio_id", default=None,
                        help="Links mode: only this local Stash studio id (with --depth for its descendants).")
    parser.add_argument("--cleanup-studio-id", dest="cleanup_studio_id", default=None,
                        help="cleanup_missing mode: only this local Stash studio id (and its descendants).")
    parser.add_argument("--force", action="store_true",
                        help="Links mode: re-check URLs even when a cached result is still fresh.")
    parser.add_argument("--limit", type=int, default=None,
                        help="Max scenes per studio per run (in covers mode: max covers fetched per run; "
                             "0 = no limit). Defaults to the plugin setting.")
    parser.add_argument("--after", default=None, help="Only scenes released after YYYY-MM-DD.")
    parser.add_argument("--tag-name", dest="tag_name", default=None,
                        help="Name of the 'Subscribed' tag. Defaults to the plugin setting.")
    parser.add_argument("--missing-tag-name", dest="missing_tag_name", default=None,
                        help="Name of the 'Missing' (no local file) tag. Defaults to the plugin setting.")
    parser.add_argument("--locked-tag-name", dest="locked_tag_name", default=None,
                        help="Name of the 'Locked' (expired subscription) tag. Defaults to the plugin setting.")
    parser.add_argument("--offsite-tag-name", dest="offsite_tag_name", default=None,
                        help="Name of the 'Off-site link' (watch link not on the studio's site) tag. "
                             "Defaults to the plugin setting.")
    parser.add_argument("--nolink-tag-name", dest="nolink_tag_name", default=None,
                        help="Name of the 'No link' (no usable stream link) tag. Defaults to the plugin setting.")
    parser.add_argument("--dead-link-tag-name", dest="dead_link_tag_name", default=None,
                        help="Name of the 'Dead link' tag applied by the link check. An empty value disables tagging.")
    parser.add_argument("--blocked-tag-name", dest="blocked_tag_name", default=None,
                        help="Name of the 'Blocked' (kept blocked scenes) tag. Defaults to the plugin setting.")
    parser.add_argument("--export-path", dest="export_path", default=None,
                        help="Directory for smash_missing.{json,csv,txt} and smash_known_missing_links.{json,csv,txt}. Defaults to the plugin setting.")
    parser.add_argument("--stash-url", dest="stash_url", default=None,
                        help="Stash GraphQL URL. Defaults to the server connection from stdin, "
                             f"otherwise {DEFAULT_STASH_URL}.")
    parser.add_argument("--stash-cookie", dest="stash_cookie", default=None,
                        help="Session cookie (name=value) used when Stash authentication is enabled.")
    parser.add_argument("--endpoint", default=None, help="StashDB GraphQL endpoint override.")
    parser.add_argument("--api-key", dest="api_key", default=None, help="StashDB API key override.")
    parser.add_argument("--max-pages", dest="max_pages", type=int, default=None,
                        help="Safety cap on StashDB result pages per studio (default 50).")
    parser.add_argument("--verbose", action="store_true", help="Enable debug logging.")
    return parser


def format_summary(mode: str, options: SyncOptions, engine: Optional[SyncEngine], result: Dict[str, Any]) -> str:
    lines: List[str] = []
    prefix = "DRY RUN - " if options.dry_run else ""
    if mode == "links":
        lines.append(
            f"{prefix}Link check ({result.get('scope')}): checked {result.get('checked', 0)} of "
            f"{result.get('batch', 0)} in this batch - {result.get('alive', 0)} alive, "
            f"{result.get('dead', 0)} dead, {result.get('restricted', 0)} login-walled, "
            f"{result.get('unknown', 0)} unverified"
        )
        lines.append(
            f"  {result.get('fresh_skipped', 0)} fresh cached link(s) skipped, "
            f"{result.get('remaining', 0)} due for a later batch, "
            f"{result.get('cached_urls', 0)} URL(s) cached"
        )
        for row in result.get("results") or []:
            if row.get("status") == LINK_STATUS_DEAD:
                lines.append(
                    f"  - DEAD {row.get('url')} (HTTP {row.get('http')}) "
                    f"- {row.get('studio') or 'unknown studio'}: {row.get('title') or 'Untitled scene'}"
                )
        if result.get("dead_tagged"):
            lines.append(f"  Dead link tag: +{result['dead_tagged']} scene(s)")
        return "\n".join(lines)
    if mode == "status":
        lines.append(f"{prefix}Subscription status:")
        for account in result.get("accounts") or []:
            detail = ""
            if account.get("status") == "expired":
                detail = f" (expired {account.get('expires_at')})"
            elif account.get("status") == "expiring":
                detail = f" (expires {account.get('expires_at')}, {account.get('days_left')} day(s) left)"
            elif account.get("status") == "active":
                detail = f" (expires {account.get('expires_at')})"
            else:
                detail = " (lifetime)"
            lines.append(f"  - account '{account['name']}': {account.get('status')}{detail}")
        for target in result.get("targets") or []:
            lines.append(
                f"  - {target['name']} [{target['kind']}] account='{target['account']}': "
                + (f"local studio {target['local_studio_id']}, {target['local_scene_count']} local scene(s)"
                   if target.get("resolved")
                   else "NOT imported yet (run the sync task)")
                + (f", {target['box_scene_count']} on StashDB" if target.get("box_scene_count") is not None else "")
            )
        if not result.get("targets"):
            lines.append("  (no enabled subscriptions configured)")
        return "\n".join(lines)

    if mode == "export":
        summary = result.get("summary") or {}
        totals = summary.get("totals") or {}
        lines.append(
            f"{prefix}Coverage: {totals.get('subscribed', 0)} subscribed, "
            f"{totals.get('local', 0)} local, {totals.get('missing', 0)} missing"
        )
        lines.append(
            f"{prefix}Link check: {totals.get('offsite', 0)} off-site watch link(s) "
            f"({totals.get('offsite_archived', 0)} archived, {totals.get('offsite_external', 0)} external), "
            f"{totals.get('no_link', 0)} scene(s) without a usable link"
        )
        for account in summary.get("accounts") or []:
            subscribed = account.get("subscribed") or 0
            local = account.get("local") or 0
            percent = f"{round(100 * local / subscribed)}%" if subscribed else "n/a"
            expiry = ""
            if account.get("status") == "expired":
                expiry = f", expired {account.get('expires_at')}"
            elif account.get("status") == "expiring":
                expiry = f", expires in {account.get('days_left')} day(s)"
            lines.append(
                f"  - {account['name']} [{account.get('status')}]: {local}/{subscribed} local "
                f"({percent}), {account.get('missing', 0)} missing{expiry}"
            )
        if not summary.get("accounts"):
            lines.append("  (no enabled subscriptions resolved to local studios)")
        for studio in summary.get("studios") or []:
            box_count = studio.get("box_scene_count")
            imported = studio.get("imported_total")
            if imported is None:
                imported = studio.get("subscribed") or 0
            if box_count is not None and imported < box_count:
                lines.append(
                    f"  - {studio['name']}: {imported} imported of "
                    f"{box_count} on StashDB (import limit or release-date filter may apply)"
                )
        written = result.get("written") or []
        if written:
            lines.append("Files: " + ", ".join(written))
        elif options.export_path:
            if options.dry_run:
                lines.append(f"Files: dry run - would write to {options.export_path}")
            else:
                lines.append("Files: nothing written - check the task log")
        else:
            lines.append("Files: export_path is not set (server-side files skipped)")
        return "\n".join(lines)

    if mode == "submit":
        results = result.get("results") or []
        if not results:
            lines.append(f"{prefix}StashDB submissions: nothing queued")
        else:
            for entry in results:
                detail = entry.get("detail") or entry.get("error") or entry.get("status")
                lines.append(f"  - scene {entry['scene_id']}: {entry.get('status')} - {detail}")
        remaining = result.get("remaining") or []
        if remaining:
            lines.append(
                f"  {len(remaining)} entr{'y' if len(remaining) == 1 else 'ies'} left in the queue (will retry)"
            )
        return "\n".join(lines)

    if mode == "cleanup_missing":
        if not result.get("found"):
            lines.append(f'{prefix}Missing or Removed cleanup: no local "{MISSING_REMOVED_TAG_NAME}" tag; nothing to clean up.')
        else:
            scope = result.get("scope")
            lines.append(
                f"{prefix}Missing or Removed cleanup"
                + (f" ({scope})" if scope else "")
                + f": {result.get('deleted', 0)} fileless scene(s) "
                f"deleted, {result.get('kept', 0)} kept (local file)"
                + (f", {result.get('errors', 0)} error(s)" if result.get("errors") else "")
                + "."
            )
        return "\n".join(lines)

    if mode == "probe":
        entry = result.get("entry") or {}
        label = f"{result.get('box_id') or '?'} [{result.get('kind') or 'studio'}]"
        if entry.get("error"):
            return f"{prefix}Worth-it stats for {label} failed: {entry['error']}"
        lines.append(
            f"{prefix}Worth-it stats for {label}: "
            f"{entry.get('total', '?')} scene(s) on StashDB, "
            f"{entry.get('recent30', '?')} released in the last {PROBE_RECENT_DAYS} days"
            + (f", latest {entry['latest']}" if entry.get("latest") else "")
        )
        if entry.get("since") is not None:
            lines.append(f"  {entry['since']} scene(s) released since {options.probe_since}")
        return "\n".join(lines)

    if mode == "rewrite":
        skip = result.get("skipped")
        if skip:
            lines.append(f"{prefix}Stream URL rewrites: skipped - {skip}.")
            return "\n".join(lines)
        updated = result.get("updated", 0)
        unchanged = result.get("unchanged", 0)
        if updated:
            lines.append(
                f"{prefix}Stream URL rewrites: {updated} of {result.get('checked', updated + unchanged)} "
                f"checked scene(s) updated, {unchanged} already matched"
                + (f", {result.get('errors', 0)} error(s)" if result.get("errors") else "")
                + "."
            )
        else:
            lines.append(
                f"{prefix}Stream URL rewrites: {unchanged} checked scene(s) already match the "
                "rules; nothing to repair."
            )
        return "\n".join(lines)

    if mode == "covers":
        missing = result.get("missing", 0)
        if not missing:
            lines.append(f"{prefix}Covers: every imported scene already has a cover; nothing to do.")
        elif options.dry_run:
            lines.append(
                f"{prefix}Covers: {missing} scene(s) missing a cover; would fetch "
                f"{result.get('would_fetch', 0)}, {result.get('no_image', 0)} have no StashDB image."
            )
        else:
            lines.append(
                f"{prefix}Covers: {missing} scene(s) were missing a cover; "
                f"{result.get('fetched', 0)} fetched, {result.get('no_image', 0)} without a "
                f"StashDB image, {result.get('failed', 0)} failed."
            )
            remaining = result.get("remaining", 0)
            if remaining:
                lines.append(
                    f"  {remaining} still missing - re-run this task (or let the next sync continue)."
                )
        return "\n".join(lines)

    if mode == "performers":
        missing = result.get("missing", 0)
        if not missing:
            lines.append(f"{prefix}Performers: every linked performer already has a photo; nothing to do.")
        elif options.dry_run:
            lines.append(
                f"{prefix}Performers: {missing} performer(s) missing a photo; would fetch "
                f"{result.get('would_fetch', 0)}."
            )
        else:
            lines.append(
                f"{prefix}Performers: {missing} performer(s) were missing a photo; "
                f"{result.get('fetched', 0)} fetched, {result.get('no_image', 0)} without a "
                f"StashDB image, {result.get('failed', 0)} failed."
            )
            remaining = result.get("remaining", 0)
            if remaining:
                lines.append(
                    f"  {remaining} still missing - re-run this task (or let the next sync continue)."
                )
        return "\n".join(lines)

    if mode == "studio_images":
        if not result.get("covered"):
            lines.append(f"{prefix}Studio images: no covered studios resolved; nothing to do.")
        else:
            lines.append(
                f"{prefix}Studio images: {result.get('covered', 0)} covered studio(s), "
                f"{result.get('filled', 0)} missing logo(s) filled."
            )
        return "\n".join(lines)

    if engine is not None:
        stats = engine.stats
        lines.append(
            f"{prefix}Sync summary: {stats['created']} created, {stats['updated']} updated, "
            f"{stats['unchanged']} unchanged, {stats['errors']} error(s)."
        )
        lines.append(
            f"New entities: {stats['studios_created']} studio(s), "
            f"{stats['performers_created']} performer(s), {stats['tags_created']} tag(s)."
        )
        tag_report = result.get("tags")
        if tag_report:
            lines.append(
                "Tag reconcile: "
                f"+{tag_report['tagged_scenes']}/-{tag_report['untagged_scenes']} scene(s), "
                f"+{tag_report['tagged_studios']}/-{tag_report['untagged_studios']} studio(s)."
            )
        if stats.get("blocked_scenes"):
            lines.append(
                f"{prefix}Blocked tags: {stats['blocked_scenes']} scene(s) skipped at import."
            )
        if stats.get("missing_removed_skipped"):
            lines.append(
                f"{prefix}Missing or Removed: {stats['missing_removed_skipped']} scene(s) skipped at import."
            )
        blocked_parts = []
        if stats.get("blocked_deleted"):
            blocked_parts.append(f"{stats['blocked_deleted']} scene(s) deleted")
        if stats.get("blocked_kept"):
            blocked_parts.append(f"{stats['blocked_kept']} kept (local file)")
        if stats.get("blocked_untagged"):
            blocked_parts.append(f"{stats['blocked_untagged']} marker tag(s) removed")
        if blocked_parts:
            lines.append(f"{prefix}Blocked cleanup: " + ", ".join(blocked_parts) + ".")
        if stats.get("covers_missing"):
            lines.append(
                f"Covers (ran inline): {stats['covers_fetched']} fetched, "
                f"{stats['covers_no_image']} without a StashDB image, {stats['covers_failed']} failed."
            )
        for target in result.get("targets") or []:
            if target.get("error"):
                lines.append(f"  - {target['name']}: ERROR - {target['error']}")
            else:
                lines.append(
                    f"  - {target['name']}: {target.get('created', 0)} created, "
                    f"{target.get('updated', 0)} updated, {target.get('unchanged', 0)} unchanged "
                    f"(StashDB has {target.get('box_scene_count', '?')})"
                    + (f", {target['blocked']} blocked" if target.get("blocked") else "")
                )
    return "\n".join(lines)


def main(argv: Sequence[str]) -> int:
    parser = build_parser()
    cli = parser.parse_args(list(argv))
    if cli.verbose:
        set_log_level("d")

    connection, task_args = read_task_input()
    stash = build_stash_client(connection, cli)

    try:
        configuration = stash.get_configuration()
    except ApiError as exc:
        log_error(f"Could not reach Stash at {stash.url}: {exc}")
        print(json.dumps({"error": f"Could not reach Stash at {stash.url}: {exc}"}))
        return 1

    settings = stash.get_plugin_settings()
    options = SyncOptions.from_sources(cli, task_args, settings)

    mode = options.mode
    log_info(f"SMASH starting (mode={mode}{', dry-run' if options.dry_run else ''})")

    # StashDB client is required for sync/status/export (catalog sizes) and
    # submit (URL edits) but not for reconcile.
    box: Optional[StashBoxClient] = None
    if mode in ("sync", "covers", "performers", "studio_images", "status", "export", "submit", "probe"):
        endpoint, api_key, max_rpm = resolve_stash_box(configuration, settings, cli)
        if not api_key and mode == "sync":
            log_warning(
                "No StashDB API key configured. Set one under Settings -> Metadata "
                "Providers -> Stash-boxes, or in the override fields on the "
                f"SMASH page ({PLUGIN_PAGE})."
            )
        elif not api_key and mode == "covers":
            log_warning(
                "No StashDB API key configured; cover images cannot be resolved. "
                "Set one under Settings -> Metadata Providers -> Stash-boxes."
            )
        elif not api_key and mode == "performers":
            log_warning(
                "No StashDB API key configured; performer photos cannot be resolved. "
                "Set one under Settings -> Metadata Providers -> Stash-boxes."
            )
        elif not api_key and mode == "studio_images":
            log_warning(
                "No StashDB API key configured; studio logos cannot be resolved. "
                "Set one under Settings -> Metadata Providers -> Stash-boxes."
            )
        elif not api_key and mode == "export":
            log_warning(
                "No StashDB API key configured; catalog sizes will be skipped in the "
                "coverage report."
            )
        elif not api_key and mode == "submit":
            log_warning(
                "No StashDB API key configured; URL edits cannot be submitted."
            )
        elif not api_key and mode == "probe":
            log_warning(
                "No StashDB API key configured; worth-it stats cannot be resolved "
                "(the page will show what went wrong)."
            )
        box = StashBoxClient(endpoint, api_key, max_rpm)
        log_info(
            f"Using StashDB endpoint {endpoint}"
            + ("" if api_key else " (no API key)")
            + f" (limit {max_rpm} requests/min)"
        )

    try:
        state = parse_state(settings.get("state"))
    except ApiError as exc:
        log_error(str(exc))
        print(json.dumps({"error": str(exc)}))
        return 1

    engine = SyncEngine(
        stash,
        box,
        options,
        state,
        watermarks=parse_sync_watermarks(settings.get("sync_watermarks")),
        last_report=parse_last_report(settings.get("last_sync_report")),
    )

    error_text: Optional[str] = None
    summary = ""
    try:
        if mode == "sync":
            result = engine.run_sync()
            summary = format_summary(mode, options, engine, result)
        elif mode == "covers":
            result = engine.run_covers()
            summary = format_summary(mode, options, engine, result)
        elif mode == "performers":
            result = engine.run_performers()
            summary = format_summary(mode, options, engine, result)
        elif mode == "studio_images":
            result = engine.run_studio_images()
            summary = format_summary(mode, options, engine, result)
        elif mode == "reconcile":
            result = engine.run_reconcile()
            summary = format_summary(mode, options, engine, result)
        elif mode == "rewrite":
            result = engine.run_rewrite()
            summary = format_summary(mode, options, engine, result)
        elif mode == "export":
            result = engine.run_export()
            summary = format_summary(mode, options, engine, result)
        elif mode == "submit":
            result = engine.run_submit()
            summary = format_summary(mode, options, engine, result)
        elif mode == "probe":
            result = engine.run_probe()
            summary = format_summary(mode, options, engine, result)
        elif mode == "links":
            result = engine.run_link_check()
            summary = format_summary(mode, options, engine, result)
        elif mode == "cleanup_missing":
            result = engine.run_cleanup_missing_removed()
            summary = format_summary(mode, options, engine, result)
        else:
            result = engine.run_status()
            summary = format_summary(mode, options, None, result)

        report = {
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "mode": mode,
            "dry_run": options.dry_run,
            "stats": engine.stats,
            "targets": engine.target_reports,
        }
        if mode == "status":
            report["status"] = result.get("targets")
            report["status_accounts"] = result.get("accounts")
        # The probe's result goes to stashdb_stats (written by run_probe) and
        # the link check keeps its own report/cache - neither must overwrite
        # the sync report the page renders.
        if mode not in ("probe", "links", "cleanup_missing") and not options.dry_run:
            try:
                stash.save_plugin_setting("last_sync_report", json.dumps(report))
            except ApiError as exc:
                log_warning(f"Could not store the sync report: {exc}")
    except ApiError as exc:
        error_text = str(exc)
        log_error(error_text)
        summary = f"Failed: {error_text}"

    output: Dict[str, Any] = {"output": summary}
    if error_text:
        output["error"] = error_text
    print(json.dumps(output))
    return 0 if not error_text else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        raise SystemExit(130)
