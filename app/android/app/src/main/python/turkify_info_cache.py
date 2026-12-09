"""Shared, expiry-aware yt-dlp info and session cache for Android/iOS.

Only anonymous public media metadata is kept in memory. A cached info dict is
never edited by yt-dlp: callers get a deep copy for process_ie_result.
"""

import copy
import os
import threading
import time
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse


INFO_CACHE: dict[str, dict[str, Any]] = {}
_SESSIONS: dict[tuple[Any, ...], Any] = {}
_SESSION_LOCKS: dict[tuple[Any, ...], threading.RLock] = {}
_LOCK = threading.RLock()
MAX_ENTRIES = 50
MAX_AGE_SECONDS = 30 * 60
EXPIRY_MARGIN_SECONDS = 30


def reset_cache() -> None:
    with _LOCK:
        INFO_CACHE.clear()
        sessions = list(_SESSIONS.values())
        _SESSIONS.clear()
        _SESSION_LOCKS.clear()
    for session in sessions:
        close = getattr(session, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


def _key(target: str, options: dict[str, Any]) -> str:
    extractor = options.get("extractor_args") or {}
    clients = tuple((extractor.get("youtube") or {}).get("player_client") or [])
    return f"{target}|{options.get('format') or ''}|{clients!r}"


def _urls(value: Any):
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "url" and isinstance(item, str):
                yield item
            else:
                yield from _urls(item)
    elif isinstance(value, list):
        for item in value:
            yield from _urls(item)


def _expiry(info: dict[str, Any], now: float) -> float:
    expiry = now + MAX_AGE_SECONDS
    for url in _urls(info):
        try:
            value = parse_qs(urlparse(url).query).get("expire", [None])[0]
            if value is not None:
                expiry = min(expiry, int(value) - EXPIRY_MARGIN_SECONDS)
        except (TypeError, ValueError):
            continue
    return expiry


def _get(key: str) -> dict[str, Any] | None:
    now = time.time()
    with _LOCK:
        entry = INFO_CACHE.get(key)
        if entry is None:
            return None
        if entry["expires_at"] <= now:
            INFO_CACHE.pop(key, None)
            return None
        return copy.deepcopy(entry["info"])


def _put(key: str, info: dict[str, Any]) -> None:
    now = time.time()
    with _LOCK:
        if len(INFO_CACHE) >= MAX_ENTRIES and key not in INFO_CACHE:
            oldest = min(INFO_CACHE, key=lambda name: INFO_CACHE[name]["expires_at"])
            INFO_CACHE.pop(oldest, None)
        INFO_CACHE[key] = {"info": copy.deepcopy(info), "expires_at": _expiry(info, now)}


def peek(target: str, options: dict[str, Any]) -> bool:
    return _get(_key(target, options)) is not None


def invalidate(target: str, options: dict[str, Any]) -> None:
    with _LOCK:
        INFO_CACHE.pop(_key(target, options), None)


def _session(options: dict[str, Any], ydl_factory: Callable[[dict[str, Any]], Any]):
    cookiefile = options.get("cookiefile")
    stamp = os.path.getmtime(cookiefile) if cookiefile and os.path.isfile(cookiefile) else 0
    extractor = options.get("extractor_args") or {}
    clients = tuple((extractor.get("youtube") or {}).get("player_client") or [])
    key = (cookiefile, stamp, clients, options.get("format"), options.get("default_search"))
    with _LOCK:
        session = _SESSIONS.get(key)
        if session is None:
            session = ydl_factory(options)
            _SESSIONS[key] = session
            _SESSION_LOCKS[key] = threading.RLock()
        lock = _SESSION_LOCKS[key]
    return session, lock


def extract_info(
    target: str,
    options: dict[str, Any],
    ydl_factory: Callable[[dict[str, Any]], Any],
    refresh: bool = False,
) -> dict[str, Any]:
    key = _key(target, options)
    if not refresh:
        cached = _get(key)
        if cached is not None:
            return cached
    session, lock = _session(options, ydl_factory)
    with lock:
        info = session.extract_info(target, download=False)
    if info:
        _put(key, info)
    return info


def process_info(downloader: Any, info: dict[str, Any], target: str, download: bool) -> dict[str, Any]:
    process = getattr(downloader, "process_ie_result", None)
    if callable(process):
        clean = {
            key: value
            for key, value in info.items()
            if key not in ("requested_formats", "requested_downloads", "_filename", "filename", "filepath")
        }
        return process(copy.deepcopy(clean), download=download)
    # Test doubles and older yt-dlp builds may only expose extract_info.
    return downloader.extract_info(target, download=download)


def extract_and_process(
    target: str,
    options: dict[str, Any],
    ydl_factory: Callable[[dict[str, Any]], Any],
    refresh: bool = False,
) -> dict[str, Any]:
    probe = ydl_factory(options)
    if not callable(getattr(probe, "process_ie_result", None)):
        with probe as downloader:
            return downloader.extract_info(target, download=True)
    info = extract_info(target, options, ydl_factory, refresh=refresh)
    with ydl_factory(options) as downloader:
        return process_info(downloader, info, target, True)
