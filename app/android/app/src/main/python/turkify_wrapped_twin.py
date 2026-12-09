"""Serverless Audio Twin for mobile.

The only real sources are MusicBrainz, ListenBrainz and Spotify's public
artist overview. When they do not intersect, the wrapped slide stays hidden;
nothing is invented and no ListenBrainz username leaves this module.
"""

import json
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

import turkify_spotify

USER_AGENT = "Turkify/1.6.5 (https://github.com/cany38/Turkify)"
MB_WAIT_SECONDS = 1.1
FetchJson = Callable[[str], tuple[int, Any]]


def _get_json(url: str) -> tuple[int, Any]:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in {"musicbrainz.org", "api.listenbrainz.org"}:
        raise ValueError("Audio Twin host is not allowlisted")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            if response.status == 204:
                return 204, {"listeners": [], "artists": [], "recordings": [], "daily_activity": {}}
            return response.status, json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as error:
        if error.code == 204:
            return 204, {"listeners": [], "artists": [], "recordings": [], "daily_activity": {}}
        raise


def _normalize(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    folded = unicodedata.normalize("NFKD", value.casefold())
    return "".join(character for character in folded if character.isalnum())


def _number(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value < 0 or value > 1_000_000_000_000:
        return None
    return int(round(value))


def _records(value: Any) -> list[dict[str, Any]]:
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def _owned_key(track_name: str, artist_name: str) -> str:
    return f"{_normalize(track_name)}|{_normalize(artist_name)}"


def _select_artists(artists: list[dict[str, Any]]) -> list[dict[str, Any]]:
    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for artist in artists[:2]:
        key = _normalize(artist["name"])
        if key not in seen:
            seen.add(key)
            selected.append(artist)
    niche = sorted(artists[2:], key=lambda artist: (artist["play_count"], artist["total_seconds"]))
    for artist in niche:
        if len(selected) >= 4:
            break
        key = _normalize(artist["name"])
        if key not in seen:
            seen.add(key)
            selected.append(artist)
    return selected


def _listeners(payload: Any) -> list[dict[str, Any]]:
    rows = payload.get("listeners") if isinstance(payload, dict) else None
    result = []
    for entry in _records(rows):
        user_name = entry.get("user_name")
        listen_count = _number(entry.get("listen_count"))
        if not isinstance(user_name, str) or not user_name.strip() or len(user_name.strip()) > 80:
            continue
        if listen_count is None or listen_count <= 0 or listen_count > 50_000:
            continue
        result.append({"user_name": user_name.strip(), "listen_count": listen_count})
    return result


def _shared_artists(wrapped: list[dict[str, Any]], payload: Any) -> list[str]:
    rows = payload.get("artists") if isinstance(payload, dict) else None
    twin = {_normalize(entry.get("artist_name")) for entry in _records(rows)}
    return [artist["name"] for artist in wrapped if _normalize(artist["name"]) in twin]


def _better(candidate: dict[str, Any], current: dict[str, Any]) -> bool:
    if len(candidate["shared"]) != len(current["shared"]):
        return len(candidate["shared"]) > len(current["shared"])
    if candidate["direct_matches"] != current["direct_matches"]:
        return candidate["direct_matches"] > current["direct_matches"]
    return candidate["listen_count"] < current["listen_count"]


def _peak_window(payload: Any) -> dict[str, int] | None:
    activity = payload.get("daily_activity") if isinstance(payload, dict) else None
    if not isinstance(activity, dict):
        return None
    hours = [0] * 24
    found = False
    for entries in activity.values():
        for entry in _records(entries):
            hour = _number(entry.get("hour"))
            count = _number(entry.get("listen_count")) or 0
            if hour is None or hour >= 24:
                continue
            hours[hour] += count
            found = found or count > 0
    if not found:
        return None
    start = max(range(24), key=lambda index: hours[index] + hours[(index + 1) % 24] + hours[(index + 2) % 24])
    return {"start": start, "end": (start + 3) % 24}


def _choose_gift(payload: Any, owned: set[str]) -> dict[str, Any] | None:
    rows = payload.get("recordings") if isinstance(payload, dict) else None
    seen: set[str] = set()
    for entry in _records(rows):
        track_name = entry.get("track_name")
        artist_name = entry.get("artist_name")
        if not isinstance(track_name, str) or not track_name.strip():
            continue
        if not isinstance(artist_name, str) or not artist_name.strip():
            continue
        key = _owned_key(track_name, artist_name)
        if key in owned or key in seen:
            continue
        seen.add(key)
        gift = {
            "track_name": track_name.strip(),
            "artist_name": artist_name.strip(),
            "release_name": entry.get("release_name") if isinstance(entry.get("release_name"), str) else "",
        }
        mbid = entry.get("caa_release_mbid")
        if isinstance(mbid, str) and mbid.strip():
            gift["caa_release_mbid"] = mbid.strip()
        return gift
    return None


def _choose_city(stats_by_artist: list[dict[str, Any]]) -> dict[str, Any] | None:
    cities: dict[str, dict[str, Any]] = {}
    for stats in stats_by_artist:
        monthly = _number(stats.get("monthlyListeners"))
        if not monthly:
            continue
        top = stats.get("topCities") if isinstance(stats.get("topCities"), dict) else {}
        for item in _records(top.get("items")):
            city = item.get("city")
            country = item.get("country")
            if not isinstance(city, str) or not city.strip() or not isinstance(country, str) or not country.strip():
                continue
            key = f"{_normalize(city)}|{_normalize(country)}"
            listeners = _number(item.get("numberOfListeners")) or 0
            density = listeners / monthly
            current = cities.get(key)
            if current is None:
                cities[key] = {
                    "city": city.strip(),
                    "country": country.strip(),
                    "region": item.get("region") if isinstance(item.get("region"), str) else "",
                    "artistCount": 1,
                    "density": density,
                }
            else:
                current["density"] += density
                current["artistCount"] += 1
    if not cities:
        return None
    best = max(cities.values(), key=lambda city: city["density"] * (1 + 0.25 * (city["artistCount"] - 1)))
    return {
        "city": best["city"],
        "country": best["country"],
        "region": best["region"],
        "artistCount": best["artistCount"],
    }


def _musicbrainz_id(artist: str, fetch_json: FetchJson) -> str | None:
    wanted = _normalize(artist)
    for attempt in range(2):
        if attempt:
            time.sleep(MB_WAIT_SECONDS)
        query = urllib.parse.urlencode({
            "query": f'artist:"{artist}"',
            "fmt": "json",
            "limit": "3",
        })
        try:
            status, payload = fetch_json(f"https://musicbrainz.org/ws/2/artist/?{query}")
        except Exception:
            return None
        if status == 503 and attempt == 0:
            continue
        if status != 200 or not isinstance(payload, dict):
            return None
        for entry in _records(payload.get("artists")):
            if _normalize(entry.get("name")) != wanted:
                continue
            mbid = entry.get("id")
            if isinstance(mbid, str) and len(mbid) == 36:
                return mbid
        return None
    return None


def _listenbrainz(path: str, fetch_json: FetchJson) -> Any:
    try:
        _status, payload = fetch_json(f"https://api.listenbrainz.org/1/{path}")
        return payload
    except Exception:
        return None


def audio_twin(
    raw_input: Any,
    fetch_json: FetchJson | None = None,
    city_stats: Callable[[str], dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    unavailable = {"available": False}
    if not isinstance(raw_input, dict):
        return unavailable
    year = _number(raw_input.get("year"))
    records = raw_input.get("topArtists")
    if year is None or not 2000 <= year <= 2100 or not isinstance(records, list) or not 1 <= len(records) <= 15:
        return {"available": False, "error": "invalid_request"}
    artists: list[dict[str, Any]] = []
    for entry in records:
        if not isinstance(entry, dict):
            return {"available": False, "error": "invalid_request"}
        name = entry.get("name")
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 160:
            return {"available": False, "error": "invalid_request"}
        artists.append({
            "name": name.strip(),
            "play_count": _number(entry.get("playCount")) or 0,
            "total_seconds": _number(entry.get("totalSeconds")) or 0,
        })
    owned: set[str] = set()
    for key in raw_input.get("ownedTrackKeys") if isinstance(raw_input.get("ownedTrackKeys"), list) else []:
        if isinstance(key, str) and key.strip() and len(key.strip()) <= 400:
            owned.add(key.strip())
            owned.add(_normalize(key))
    user_peak = _number(raw_input.get("userPeakHour"))
    if user_peak is not None and user_peak >= 24:
        user_peak = None

    fetch_json = fetch_json or _get_json
    selected = _select_artists(artists)
    resolved: list[tuple[dict[str, Any], str]] = []
    for index, artist in enumerate(selected):
        if index:
            time.sleep(MB_WAIT_SECONDS)
        mbid = _musicbrainz_id(artist["name"], fetch_json)
        if mbid:
            resolved.append((artist, mbid))
    if not resolved:
        return unavailable

    candidates: dict[str, dict[str, Any]] = {}
    for _artist, mbid in resolved:
        payload = _listenbrainz(f"stats/artist/{mbid}/listeners?range=year", fetch_json)
        if not _listeners(payload):
            payload = _listenbrainz(f"stats/artist/{mbid}/listeners?range=all_time", fetch_json)
        for listener in _listeners(payload):
            key = listener["user_name"].casefold()
            current = candidates.get(key)
            candidates[key] = {
                "user_name": current["user_name"] if current else listener["user_name"],
                "direct_matches": (current["direct_matches"] if current else 0) + 1,
                "listen_count": max(current["listen_count"] if current else 0, listener["listen_count"]),
            }
    ordered = sorted(candidates.values(), key=lambda item: (-item["direct_matches"], item["listen_count"]))
    direct = [item for item in ordered if item["direct_matches"] >= 2]
    pool = (direct or ordered)[:8]

    best: dict[str, Any] | None = None
    for candidate in pool:
        user = urllib.parse.quote(candidate["user_name"], safe="")
        shared = _shared_artists(artists, _listenbrainz(f"stats/user/{user}/artists?range=year&count=50", fetch_json))
        if not shared:
            continue
        score = {**candidate, "shared": shared}
        if best is None or _better(score, best):
            best = score
    if best is None:
        return unavailable

    user = urllib.parse.quote(best["user_name"], safe="")
    peak = _peak_window(_listenbrainz(f"stats/user/{user}/daily-activity?range=year", fetch_json))
    gift = _choose_gift(_listenbrainz(f"stats/user/{user}/recordings?range=year&count=25", fetch_json), owned)
    stats_reader = city_stats or turkify_spotify.artist_city_stats
    city_stats_rows = []
    for artist_name in best["shared"]:
        try:
            stats = stats_reader(artist_name)
        except Exception:
            stats = None
        if isinstance(stats, dict):
            city_stats_rows.append(stats)
    return {
        "available": True,
        "year": year,
        "sharedArtists": best["shared"],
        "city": _choose_city(city_stats_rows),
        "peakHours": peak,
        "userPeakHour": user_peak,
        "gift": gift,
    }


def audio_twin_json(raw_input: Any) -> str:
    return json.dumps(audio_twin(raw_input), ensure_ascii=False)
