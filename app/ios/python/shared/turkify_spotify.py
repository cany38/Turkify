"""Spotify without the Web API: the web player's anonymous session and queries.

Since March 2026 the Web API answers every call from an app whose owner has no
Premium with 403, so Turkify keeps no Spotify keys at all. The open.spotify.com
web player needs none: an embed page hands out an anonymous token, and each
GraphQL ("pathfinder") query is named by a hash that sits in the player's own
JS files. The desktop does the same in `src/lib/spotify-web.ts`.

Search, the smart mix's similar tracks and playlist import all go through
here. A rejected hash (412) is looked up again once and an expired anonymous
token (401) renewed once; anything else raises `SpotifyWebError` with a
readable message. Nothing falls back to another source.
"""

import json
import re
import threading
import time
import unicodedata
import urllib.error
import urllib.request
from typing import Any, Callable

Fetch = Callable[[str, dict[str, str], bytes | None], tuple[int, str]]

# The home page lists the web player bundles only to a desktop browser.
DESKTOP_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36"
)
HOME_URL = "https://open.spotify.com/"
CHUNK_BASE_URL = "https://open.spotifycdn.com/cdn/build/web-player/"
PATHFINDER_URL = "https://api-partner.spotify.com/pathfinder/v2/query"
# Any public embed page carries the anonymous token; a long-lived classic keeps it stable.
TOKEN_EMBED_URL = "https://open.spotify.com/embed/track/4u7EnebtmKWzUH433cf5Qv"
REQUEST_TIMEOUT_SECONDS = 20
DEFAULT_COVER = "/covers/demo-01.svg"
# Spotify's 640 px album cover id; used when the sizes are not given.
LARGE_COVER_MARK = "ab67616d0000b273"

NEXT_DATA_RE = re.compile(r'<script id="__NEXT_DATA__" type="application/json">(.+?)</script>', re.S)
MAIN_BUNDLE_RE = re.compile(r"https://open\.spotifycdn\.com/cdn/build/web-player/web-player\.[0-9a-f]+\.js")
OPERATION_RE = re.compile(r'"(\w+)","(?:query|mutation)","([0-9a-f]{64})"')
CHUNK_MAP_RE = re.compile(r'\{\d+:"[^"]+"(?:,\d+:"[^"]+")*\}')
CHUNK_ENTRY_RE = re.compile(r'(\d+):"([^"]+)"')
CHUNK_HASH_RE = re.compile(r"[0-9a-f]{6,16}")

# Operations the web player loads lazily, with the route chunk defining them.
# Everything else (queryArtistOverview, fetchPlaylist...) is in the main file.
OPERATION_CHUNKS = {
    "searchTracks": "xpui-routes-search",
    "searchArtists": "xpui-routes-search",
}
SEARCH_FLAGS = {
    "numberOfTopResults": 5,
    "includeAudiobooks": False,
    "includePreReleases": False,
    "includeLocalConcertsField": False,
    "includeArtistHasConcertsField": False,
}
# Related artists whose top tracks follow the seed artist's own.
SIMILAR_RELATED_ARTISTS = 5
SIMILAR_MAX_TRACKS = 30
SIMILAR_TTL_SECONDS = 60 * 60
# An empty answer (artist unknown to Spotify) is asked again soon; failures are never cached.
SIMILAR_EMPTY_TTL_SECONDS = 5 * 60
# Artist fields that name nobody; they never seed suggestions.
PLACEHOLDER_ARTISTS = {"bilinmeyen sanatci", "unknown artist", "youtube", "various artists", "cesitli sanatcilar"}


class SpotifyWebError(Exception):
    def __init__(self, message: str, status: int = 502) -> None:
        super().__init__(message)
        self.status = status


# Search and similar run on separate bridge threads; one lock keeps them from
# pulling the 4 MB player file twice or racing over the caches.
_lock = threading.Lock()
_token: dict[str, Any] = {"value": "", "expires": 0.0}
_hashes: dict[str, str] = {}
_similar_cache: dict[str, tuple[float, list[dict[str, Any]], list[str]]] = {}


def reset_caches() -> None:
    with _lock:
        _token.update(value="", expires=0.0)
        _hashes.clear()
        _similar_cache.clear()


def _http(url: str, headers: dict[str, str], data: bytes | None) -> tuple[int, str]:
    request = urllib.request.Request(url, data=data, headers={"User-Agent": DESKTOP_USER_AGENT, **headers})
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            return response.status, response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode("utf-8", errors="replace")
    except Exception as error:
        raise SpotifyWebError(f"Spotify'a ulaşılamadı ({str(error)[:120]}).") from error


def parse_embed_session(html: str) -> tuple[str, float | None] | None:
    """(anonymous token, expiry in epoch ms) from an embed page, or None."""
    match = NEXT_DATA_RE.search(html or "")
    if not match:
        return None
    try:
        session = json.loads(match.group(1))["props"]["pageProps"]["state"]["settings"]["session"]
    except (ValueError, KeyError, TypeError):
        return None
    token = session.get("accessToken") if isinstance(session, dict) else None
    if not isinstance(token, str) or not token:
        return None
    expires = session.get("accessTokenExpirationTimestampMs")
    return token, float(expires) if isinstance(expires, (int, float)) else None


def anonymous_token(fetch: Fetch, fresh: bool = False) -> str:
    with _lock:
        # The token lives about ten minutes; renew a little before it runs out.
        if not fresh and _token["value"] and time.time() * 1000 < _token["expires"] - 30_000:
            return _token["value"]
        status, html = fetch(TOKEN_EMBED_URL, {}, None)
        if status != 200:
            raise SpotifyWebError(f"Spotify oturumu açılamadı (embed {status}).")
        session = parse_embed_session(html)
        if session is None:
            raise SpotifyWebError("Spotify embed sayfasında oturum anahtarı yok.")
        token, expires = session
        _token.update(value=token, expires=expires or time.time() * 1000 + 5 * 60_000)
        return token


def find_chunk_url(main_script: str, chunk: str) -> str | None:
    """Address of a lazily loaded route chunk, from the two id maps in the
    main file: one maps chunk ids to names, the other to content hashes."""
    maps = [dict(CHUNK_ENTRY_RE.findall(literal)) for literal in CHUNK_MAP_RE.findall(main_script or "")]
    for names in maps:
        chunk_id = next((key for key, name in names.items() if name == chunk), None)
        if chunk_id is None:
            continue
        for hashes in maps:
            if hashes is not names and CHUNK_HASH_RE.fullmatch(hashes.get(chunk_id, "")):
                return f"{CHUNK_BASE_URL}{chunk}.{hashes[chunk_id]}.js"
    return None


def _collect(script: str) -> None:
    for name, value in OPERATION_RE.findall(script or ""):
        _hashes[name] = value


def _look_up_hashes(fetch: Fetch) -> None:
    headers = {"User-Agent": DESKTOP_USER_AGENT}
    status, home = fetch(HOME_URL, headers, None)
    if status != 200:
        raise SpotifyWebError(f"Spotify ana sayfası açılamadı ({status}).")
    match = MAIN_BUNDLE_RE.search(home)
    if not match:
        raise SpotifyWebError("Spotify web oynatıcı dosyası bulunamadı.")
    status, main = fetch(match.group(0), headers, None)
    if status != 200:
        raise SpotifyWebError(f"Spotify web oynatıcı dosyası açılamadı ({status}).")
    _collect(main)
    for chunk in dict.fromkeys(OPERATION_CHUNKS.values()):
        url = find_chunk_url(main, chunk)
        if not url:
            continue
        status, script = fetch(url, headers, None)
        if status == 200:
            _collect(script)


def operation_hash(fetch: Fetch, operation: str, fresh: bool = False) -> str:
    with _lock:
        if fresh:
            _hashes.clear()
        if operation not in _hashes:
            _look_up_hashes(fetch)
        value = _hashes.get(operation)
    if not value:
        raise SpotifyWebError(f"Spotify web oynatıcısında {operation} sorgusu bulunamadı.")
    return value


def query(fetch: Fetch, operation: str, variables: dict[str, Any], token: str | None = None) -> dict[str, Any]:
    """One web player query; the `data` object of its answer.

    Without `token` the anonymous one is used and renewed once on 401; a
    caller's own token (a playlist's embed page) is used as is.
    """
    anonymous = token is None
    current = anonymous_token(fetch) if anonymous else token
    value = operation_hash(fetch, operation)
    renewed_token = False
    renewed_hash = False
    while True:
        body = json.dumps(
            {
                "operationName": operation,
                "variables": variables,
                "extensions": {"persistedQuery": {"version": 1, "sha256Hash": value}},
            }
        ).encode("utf-8")
        status, text = fetch(
            PATHFINDER_URL,
            {
                "User-Agent": DESKTOP_USER_AGENT,
                "Authorization": f"Bearer {current}",
                "Content-Type": "application/json;charset=UTF-8",
                "App-Platform": "WebPlayer",
            },
            body,
        )
        if status == 401 and anonymous and not renewed_token:
            renewed_token = True
            current = anonymous_token(fetch, fresh=True)
            continue
        if status == 412 and not renewed_hash:
            renewed_hash = True
            value = operation_hash(fetch, operation, fresh=True)
            continue
        if status != 200:
            raise SpotifyWebError(f"Spotify sorguyu reddetti ({status}) {text[:120]}".strip())
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        data = parsed.get("data") if isinstance(parsed, dict) else None
        if not isinstance(data, dict):
            detail = json.dumps(parsed.get("errors")) if isinstance(parsed, dict) and parsed.get("errors") else text
            raise SpotifyWebError(f"Spotify yanıtı beklenmedik biçimde: {detail[:160]}")
        return data


def _best_cover(sources: Any) -> str:
    usable = [s for s in sources if isinstance(s, dict) and isinstance(s.get("url"), str) and s["url"]] if isinstance(sources, list) else []
    if not usable:
        return DEFAULT_COVER
    sized = [s for s in usable if isinstance(s.get("width"), (int, float))]
    if sized:
        return str(max(sized, key=lambda s: s["width"])["url"])
    return str(next((s for s in usable if LARGE_COVER_MARK in s["url"]), usable[0])["url"])


def map_track(track: Any) -> dict[str, Any] | None:
    """A web player track to the search result shape; None for anything unusable."""
    if not isinstance(track, dict):
        return None
    uri = track.get("uri") if isinstance(track.get("uri"), str) else ""
    track_id = track.get("id") if isinstance(track.get("id"), str) and track.get("id") else ""
    if not track_id and uri.startswith("spotify:track:"):
        track_id = uri.removeprefix("spotify:track:")
    title = track.get("name").strip() if isinstance(track.get("name"), str) else ""
    if not track_id or not title:
        return None
    artists = (track.get("artists") or {}).get("items") if isinstance(track.get("artists"), dict) else None
    names = [
        str((entry.get("profile") or {}).get("name") or "").strip()
        for entry in (artists if isinstance(artists, list) else [])
        if isinstance(entry, dict)
    ]
    album = track.get("albumOfTrack") if isinstance(track.get("albumOfTrack"), dict) else {}
    album_name = album.get("name")
    duration = track.get("duration") if isinstance(track.get("duration"), dict) else track.get("trackDuration")
    milliseconds = duration.get("totalMilliseconds") if isinstance(duration, dict) else None
    return {
        "id": f"spotify-{track_id}",
        "title": title,
        "artist": ", ".join(name for name in names if name) or "Bilinmeyen sanatçı",
        "album": album_name.strip() if isinstance(album_name, str) and album_name.strip() else "Spotify",
        "duration": round(milliseconds / 1000) if isinstance(milliseconds, (int, float)) and milliseconds > 0 else 0,
        "cover": _best_cover((album.get("coverArt") or {}).get("sources") if isinstance(album.get("coverArt"), dict) else None),
        "source": "spotify",
        "externalUrl": f"https://open.spotify.com/track/{track_id}",
        "previewUrl": None,
    }


def search_tracks(text: str, offset: int, limit: int, fetch: Fetch | None = None) -> dict[str, Any]:
    """One page of Spotify's track search, ranked as the Spotify app ranks it.

    Pages overlap a little (Spotify re-ranks per page) and may hold fewer
    tracks than asked; `nextOffset` is Spotify's own cursor, None at the end.
    """
    fetch = fetch or _http
    data = query(fetch, "searchTracks", {"searchTerm": text, "offset": offset, "limit": limit, **SEARCH_FLAGS})
    page = ((data.get("searchV2") or {}).get("tracksV2") or {}) if isinstance(data.get("searchV2"), dict) else {}
    tracks = [
        track
        for track in (map_track(((entry or {}).get("item") or {}).get("data")) for entry in page.get("items") or [])
        if track
    ]
    cursor = (page.get("pagingInfo") or {}).get("nextOffset")
    following = cursor if isinstance(cursor, int) and cursor > offset else offset + limit
    total = page.get("totalCount") if isinstance(page.get("totalCount"), int) else 0
    return {"tracks": tracks, "nextOffset": following if tracks and following < total else None}


def _normalize(value: Any) -> str:
    return " ".join(value.casefold().split()) if isinstance(value, str) else ""


def _fold(value: str) -> str:
    folded = unicodedata.normalize("NFKD", value.casefold().replace("ı", "i"))
    return " ".join("".join(char for char in folded if not unicodedata.combining(char)).split())


def _compact(value: Any) -> str:
    """Name without spaces and punctuation: "SezenAksu" and "Sezen Aksu" compare equal."""
    return "".join(char for char in _fold(value) if char.isalnum()) if isinstance(value, str) else ""


VERSION_ARTIST_RE = re.compile(
    r"^(?:slowed|super\s+slowed|sped\s+up|speed\s*up|reverb|nightcore|phonk|remix|remaster(?:ed)?|cover|live|official|audio|video|lyrics?|instrumental|acoustic|piano|8d)\b",
    re.I,
)


def clean_title_artist(title: str) -> str:
    """The artist a YouTube upload names in its title:
    "playboi carti - cathedral (prod. yngcloud) (Reversed intro + slowed)"
    gives "playboi carti". Channels are often only reuploaders, so the title
    is the better seed. Version words or a placeholder give no name."""
    match = re.match(r"^(.{1,80}?)\s+[-\u2013\u2014]\s+(\S.*)$", (title or "").strip(), re.S)
    if not match:
        return ""
    # "Yesterday - Remastered 2009" is one song, not artist "Yesterday".
    if VERSION_ARTIST_RE.match(match.group(2).strip()):
        return ""
    candidate = re.sub(r"\s*[\(\[] .*$", "", match.group(1), flags=re.S).strip()
    candidate = re.sub(r"\s+(?:feat\.?|ft\.?|featuring)\s+.*$", "", candidate, flags=re.I).strip()
    if len(candidate) < 2 or len(candidate) > 60:
        return ""
    if VERSION_ARTIST_RE.match(candidate):
        return ""
    if re.search(r"\b(?:slowed|reverb|sped\s+up|phonk|remix|remaster(?:ed)?|cover|lyrics?)\b", candidate, re.I):
        return ""
    return "" if _fold(candidate) in PLACEHOLDER_ARTISTS else candidate


def similar_seed_names(artist: str, title: str = "") -> list[str]:
    """Names to look a seed artist up by, most specific first. A YouTube
    channel loses its " - Topic" / "VEVO" / "Official" dress; a track's
    "A, B" artist list is tried whole first ("Tyler, The Creator" is one
    artist), then its first two parts, then its lead artist. A title that
    names the real artist after a channel upload is the last candidate.
    Placeholders give no names."""
    cleaned = re.sub(r"\s*-\s*topic$", "", (artist or "").strip(), flags=re.I)
    cleaned = re.sub(r"\s*vevo$", "", cleaned, flags=re.I)
    cleaned = re.sub(r"\s+(?:official|resmi)(?:\s+(?:channel|kanal[ıi]?))?$", "", cleaned, flags=re.I).strip()
    names: list[str] = []
    if cleaned and _fold(cleaned) not in PLACEHOLDER_ARTISTS:
        parts = [part.strip() for part in cleaned.split(",")]
        for name in (cleaned, ", ".join(parts[:2]), parts[0]):
            if name and _fold(name) not in PLACEHOLDER_ARTISTS and name not in names:
                names.append(name)
    from_title = clean_title_artist(title)
    if from_title:
        # "JohnnysEgo / playboi carti" names both the channel and the artist.
        for name in [from_title, *re.split(r"\s*[/&]\s*", from_title)]:
            if name and _fold(name) not in PLACEHOLDER_ARTISTS and name not in names:
                names.append(name)
    return names


def _artist_overview(fetch: Fetch, uri: str) -> tuple[list[dict[str, Any]], list[tuple[str, str]]]:
    data = query(fetch, "queryArtistOverview", {"uri": uri, "locale": "", "includePrerelease": False})
    artist = data.get("artistUnion") if isinstance(data.get("artistUnion"), dict) else {}
    top = ((artist.get("discography") or {}).get("topTracks") or {}).get("items") or []
    related = ((artist.get("relatedContent") or {}).get("relatedArtists") or {}).get("items") or []
    tracks = [track for track in (map_track((entry or {}).get("track")) for entry in top) if track]
    artists: list[tuple[str, str]] = []
    for entry in related:
        if not isinstance(entry, dict):
            continue
        related_uri = entry.get("uri")
        if not isinstance(related_uri, str) or not related_uri:
            continue
        profile = entry.get("profile") if isinstance(entry.get("profile"), dict) else {}
        name = profile.get("name") if isinstance(profile.get("name"), str) else ""
        artists.append((related_uri, name.strip()))
    return tracks, artists


def artist_city_stats(artist: str, fetch: Fetch | None = None) -> dict[str, Any] | None:
    """Real Spotify `stats.topCities`; None when no exact artist matches."""
    fetch = fetch or _http
    wanted = _compact(artist)
    found = query(fetch, "searchArtists", {"searchTerm": artist, "offset": 0, "limit": 5, **SEARCH_FLAGS})
    items = ((found.get("searchV2") or {}).get("artists") or {}).get("items") or []
    uri = None
    for entry in items:
        if not isinstance(entry, dict):
            continue
        data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
        profile = data.get("profile") if isinstance(data.get("profile"), dict) else {}
        if _compact(profile.get("name")) == wanted and isinstance(data.get("uri"), str) and data["uri"]:
            uri = data["uri"]
            break
    if not uri:
        return None
    data = query(fetch, "queryArtistOverview", {"uri": uri, "locale": "", "includePrerelease": False})
    artist_data = data.get("artistUnion") if isinstance(data.get("artistUnion"), dict) else {}
    stats = artist_data.get("stats")
    return stats if isinstance(stats, dict) else None


def _similar_selection(fetch: Fetch, artist: str, title: str = "") -> tuple[list[dict[str, Any]], list[str]]:
    """Tracks and related artist names for one seed, from the Spotify web player."""
    names = similar_seed_names(artist, title)
    if not names:
        return [], []
    wanted = {_compact(name) for name in names}
    uri = None
    for name in names:
        found = query(fetch, "searchArtists", {"searchTerm": name, "offset": 0, "limit": 5, **SEARCH_FLAGS})
        items = ((found.get("searchV2") or {}).get("artists") or {}).get("items") or []
        candidates = [entry.get("data") for entry in items if isinstance(entry, dict) and isinstance(entry.get("data"), dict)]
        match = next((c for c in candidates if _compact((c.get("profile") or {}).get("name")) in wanted), None)
        if match and isinstance(match.get("uri"), str) and match["uri"]:
            uri = match["uri"]
            break
    if not uri:
        return [], []

    own, related = _artist_overview(fetch, uri)
    closest = related[:SIMILAR_RELATED_ARTISTS]
    pages: list[list[dict[str, Any]]] = []
    for related_uri, _name in closest:
        try:
            pages.append(_artist_overview(fetch, related_uri)[0])
        except SpotifyWebError:
            # One related artist failing leaves the others.
            pages.append([])
    ordered = list(own)
    for index in range(max((len(page) for page in pages), default=0)):
        ordered.extend(page[index] for page in pages if index < len(page))
    merged: list[dict[str, Any]] = []
    seen: set[str] = set()
    for track in ordered:
        if track["id"] in seen:
            continue
        seen.add(track["id"])
        merged.append(track)
        if len(merged) >= SIMILAR_MAX_TRACKS:
            break
    related_names: list[str] = []
    for _uri, name in closest:
        if name and name not in related_names:
            related_names.append(name)
    return merged, related_names


def similar_tracks(artist: str, fetch: Fetch | None = None, title: str = "") -> list[dict[str, Any]]:
    """Smart mix candidates: the seed artist's top tracks first, then the top
    tracks of its five closest related artists in turns. At most 30, each once.

    Only an artist whose name matches the seed counts: Spotify's first hit for
    a channel name like "Netd Müzik" is somebody else, whose songs would be
    suggested as if they were related. No match answers no tracks."""
    fetch = fetch or _http
    return _similar_selection(fetch, artist, title)[0]


def search_tracks_json(text: str, offset: int = 0, limit: int = 10) -> str:
    """Bridge entry for search: {"ok", "tracks", "nextOffset"} or {"ok": false, "error"}."""
    try:
        page = search_tracks(text, int(offset), int(limit))
        return json.dumps({"ok": True, **page}, ensure_ascii=False)
    except Exception as error:
        return json.dumps({"ok": False, "error": f"Spotify araması başarısız: {str(error)[:200]}"}, ensure_ascii=False)


def similar_json(artist: str, title: str = "", limit: int = 12) -> str:
    """Bridge entry for the smart mix: {"results", "relatedArtists"} or, on
    failure, {"results": [], "relatedArtists": [], "error"} with the real
    reason, which the player shows. Candidates are cached an hour per artist,
    an empty answer a few minutes, a failure never."""
    key = _normalize(artist)
    try:
        with _lock:
            cached = _similar_cache.get(key)
        if cached and cached[0] > time.time():
            tracks, related_artists = cached[1], cached[2]
        else:
            tracks, related_artists = _similar_selection(_http, artist, title)
            ttl = SIMILAR_TTL_SECONDS if tracks else SIMILAR_EMPTY_TTL_SECONDS
            with _lock:
                _similar_cache[key] = (time.time() + ttl, tracks, related_artists)
    except Exception as error:
        return json.dumps(
            {"results": [], "relatedArtists": [], "error": str(error)[:200] or type(error).__name__},
            ensure_ascii=False,
        )
    seed_title = _normalize(title)
    results = [track for track in tracks if _normalize(track["title"]) != seed_title][: max(1, min(int(limit), 30))]
    return json.dumps({"results": results, "relatedArtists": related_artists}, ensure_ascii=False)
