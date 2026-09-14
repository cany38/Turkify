"""Playlist import on the phone: the desktop `/api/*/playlist` routes without a server.

Every entry point returns the route contract as `{"status": int, "body": {...}}`,
so the Java bridge resolves it as is and never has to interpret Python errors.

Spotify: the desktop reads lists through spotDL/SpotAPI, which need native
libraries the phone does not have, and the official Web API refuses playlist
tracks to app keys. The public embed page carries the list (name, cover and at
most the first 100 tracks) without a key; album and per-track cover are then
filled from `/v1/tracks/{id}` with the user's keys when present.

YouTube: same yt-dlp flat extraction as `scripts/youtube-playlist.py`.
"""

import base64
import json
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

DEFAULT_COVER = "/covers/demo-01.svg"
USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/139.0 Mobile Safari/537.36"
)

SPOTIFY_ID_RE = re.compile(r"(?:playlist[/:])([A-Za-z0-9]+)(?:[?&#]|$)")
YOUTUBE_LIST_RE = re.compile(r"[?&]list=([A-Za-z0-9_-]+)")
YOUTUBE_BARE_ID_RE = re.compile(r"(?:PL|RD|OL|UU|LL|FL)[A-Za-z0-9_-]{8,}")
NEXT_DATA_RE = re.compile(r'<script id="__NEXT_DATA__" type="application/json">(.+?)</script>', re.S)

# The embed page never lists more tracks than this.
SPOTIFY_EMBED_LIMIT = 100
# Cover enrichment: a few parallel requests, bounded in time, so a long list
# does not eat the shared key's rate limit or keep the user waiting.
DETAIL_WORKERS = 4
DETAIL_DEADLINE_SECONDS = 30

SPOTIFY_NOT_FOUND = "Liste bulunamadı ya da gizli. Public olduğundan emin ol."
YOUTUBE_NOT_FOUND = "Liste bulunamadı ya da gizli. Herkese açık olduğundan emin ol."
YOUTUBE_NOT_FOUND_RE = re.compile(
    r"bulunamad[ıi]|not found|404|gizli|private|unavailable|does not exist", re.I
)

Fetch = Callable[[str, dict[str, str], bytes | None], tuple[int, str]]


def _http(url: str, headers: dict[str, str], data: bytes | None) -> tuple[int, str]:
    request = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **headers})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode("utf-8", errors="replace")


def _result(status: int, body: dict[str, Any]) -> dict[str, Any]:
    return {"status": status, "body": body}


def _error(status: int, message: str) -> dict[str, Any]:
    return _result(status, {"error": message})


def _short(error: Exception) -> str:
    text = str(error).strip().splitlines()
    return (text[0] if text else error.__class__.__name__)[:200]


def _best_image(images: Any) -> str:
    if not isinstance(images, list):
        return ""
    candidates = [image for image in images if isinstance(image, dict) and image.get("url")]
    if not candidates:
        return ""
    best = max(candidates, key=lambda image: (image.get("width") or 0) * (image.get("height") or 0))
    return str(best["url"])


# --- Spotify -----------------------------------------------------------------


def extract_spotify_playlist_id(value: str) -> str | None:
    match = SPOTIFY_ID_RE.search((value or "").strip())
    return match.group(1) if match else None


def parse_spotify_embed(html: str) -> dict[str, Any] | None:
    """The playlist entity inside the embed page's Next.js data, or None."""
    match = NEXT_DATA_RE.search(html or "")
    if not match:
        return None
    try:
        entity = json.loads(match.group(1))["props"]["pageProps"]["state"]["data"]["entity"]
    except (ValueError, KeyError, TypeError):
        return None
    return entity if isinstance(entity, dict) and isinstance(entity.get("trackList"), list) else None


def map_spotify_tracks(track_list: list[Any], playlist_cover: str) -> tuple[list[dict[str, Any]], int]:
    """Embed entries to the UI's imported track; returns (tracks, skipped)."""
    fallback_cover = playlist_cover or DEFAULT_COVER
    tracks = []
    for entry in track_list:
        if not isinstance(entry, dict) or entry.get("entityType", "track") != "track":
            continue
        uri = entry.get("uri")
        title = entry.get("title")
        if not isinstance(uri, str) or not uri.startswith("spotify:track:"):
            continue
        if not isinstance(title, str) or not title.strip():
            continue
        track_id = uri.removeprefix("spotify:track:")
        # Multiple artists arrive as "A,\xa0B".
        artist = " ".join(str(entry.get("subtitle") or "").replace("\xa0", " ").split())
        duration_ms = entry.get("duration")
        tracks.append(
            {
                "id": f"spotify-{track_id}",
                "source": "spotify",
                "spotifyId": track_id,
                "spotifyUrl": f"https://open.spotify.com/track/{track_id}",
                "title": title.strip(),
                "artist": artist or "Bilinmeyen sanatçı",
                "album": "Spotify",
                "duration": round(duration_ms / 1000) if isinstance(duration_ms, (int, float)) else 0,
                "cover": fallback_cover,
            }
        )
    return tracks, len(track_list) - len(tracks)


def _spotify_token(client_id: str, client_secret: str, fetch: Fetch) -> str | None:
    basic = base64.b64encode(f"{client_id}:{client_secret}".encode("utf-8")).decode("ascii")
    try:
        status, text = fetch(
            "https://accounts.spotify.com/api/token",
            {"Authorization": f"Basic {basic}", "Content-Type": "application/x-www-form-urlencoded"},
            b"grant_type=client_credentials",
        )
        if status != 200:
            return None
        token = json.loads(text).get("access_token")
        return token if isinstance(token, str) and token else None
    except Exception:
        return None


def spotify_track_details(
    ids: list[str], client_id: str, client_secret: str, fetch: Fetch
) -> dict[str, dict[str, str]]:
    """Album name and cover per track id; never raises, returns what it got.

    Missing keys or token give nothing. A rate limit or refusal stops the rest;
    those tracks keep the playlist cover.
    """
    details: dict[str, dict[str, str]] = {}
    if not client_id or not client_secret or not ids:
        return details
    token = _spotify_token(client_id, client_secret, fetch)
    if not token:
        return details
    stop = threading.Event()
    deadline = time.monotonic() + DETAIL_DEADLINE_SECONDS

    def one(track_id: str) -> tuple[str, dict[str, str]] | None:
        if stop.is_set() or time.monotonic() > deadline:
            return None
        try:
            status, text = fetch(
                f"https://api.spotify.com/v1/tracks/{track_id}", {"Authorization": f"Bearer {token}"}, None
            )
            if status in (401, 403, 429):
                stop.set()
                return None
            if status != 200:
                return None
            album = json.loads(text).get("album") or {}
            name = album.get("name")
            cover = _best_image(album.get("images"))
            if isinstance(name, str) and name and cover:
                return track_id, {"album": name, "cover": cover}
        except Exception:
            return None
        return None

    with ThreadPoolExecutor(max_workers=DETAIL_WORKERS) as pool:
        for found in pool.map(one, ids):
            if found:
                details[found[0]] = found[1]
    return details


def spotify_playlist(
    url: str, client_id: str = "", client_secret: str = "", fetch: Fetch | None = None
) -> dict[str, Any]:
    fetch = fetch or _http
    playlist_id = extract_spotify_playlist_id(url)
    if not playlist_id:
        return _error(400, "Geçerli bir Spotify playlist bağlantısı yapıştır.")
    try:
        status, html = fetch(f"https://open.spotify.com/embed/playlist/{playlist_id}", {}, None)
    except Exception as error:
        return _error(502, f"Liste okunamadı: {_short(error)}")
    if status in (400, 404):
        return _error(404, SPOTIFY_NOT_FOUND)
    if status != 200:
        return _error(502, f"Liste okunamadı: Spotify yanıtı {status}.")
    entity = parse_spotify_embed(html)
    if entity is None:
        return _error(404, SPOTIFY_NOT_FOUND)

    cover = _best_image((entity.get("coverArt") or {}).get("sources"))
    track_list = entity["trackList"]
    tracks, skipped = map_spotify_tracks(track_list, cover)
    details = spotify_track_details([track["spotifyId"] for track in tracks], client_id, client_secret, fetch)
    for track in tracks:
        detail = details.get(track["spotifyId"])
        if detail:
            track["album"] = detail["album"]
            track["cover"] = detail["cover"]

    name = entity.get("name")
    body: dict[str, Any] = {
        "id": playlist_id,
        "name": name if isinstance(name, str) and name else "Spotify playlist",
        "tracks": tracks,
        "skipped": skipped,
    }
    if cover:
        body["cover"] = cover
    if len(track_list) >= SPOTIFY_EMBED_LIMIT:
        body["truncated"] = True
    return _result(200, body)


def spotify_playlist_json(url: str, client_id: str = "", client_secret: str = "") -> str:
    return json.dumps(spotify_playlist(url, client_id, client_secret), ensure_ascii=False)


# --- YouTube -----------------------------------------------------------------


def extract_youtube_playlist_id(value: str) -> str | None:
    text = (value or "").strip()
    match = YOUTUBE_LIST_RE.search(text)
    if match:
        return match.group(1)
    return text if YOUTUBE_BARE_ID_RE.fullmatch(text) else None


def _split_artist_title(title: str, uploader: str) -> tuple[str, str]:
    """"Artist - Title" when the video title has it, else the channel ("- Topic" trimmed)."""
    text = title.strip()
    if " - " in text:
        artist, _, rest = text.partition(" - ")
        if artist.strip() and rest.strip():
            return artist.strip(), rest.strip()
    artist = uploader.strip()
    if artist.endswith(" - Topic"):
        artist = artist[: -len(" - Topic")].strip()
    return artist, text


def map_youtube_entry(entry: Any, playlist_cover: str) -> dict[str, Any] | None:
    if not isinstance(entry, dict):
        return None
    video_id = entry.get("id")
    title = entry.get("title")
    if not isinstance(video_id, str) or not video_id:
        return None
    if not isinstance(title, str) or not title.strip() or title in ("[Private video]", "[Deleted video]"):
        return None
    if entry.get("live_status") == "is_live":
        return None
    uploader = entry.get("uploader") or entry.get("channel") or ""
    artist, clean_title = _split_artist_title(title, uploader if isinstance(uploader, str) else "")
    duration = entry.get("duration")
    return {
        "id": f"youtube-{video_id}",
        "source": "youtube",
        "youtubeId": video_id,
        "youtubeUrl": f"https://www.youtube.com/watch?v={video_id}",
        "title": clean_title,
        "artist": artist or "Bilinmeyen sanatçı",
        "album": "YouTube",
        "duration": round(duration) if isinstance(duration, (int, float)) else 0,
        "cover": _best_image(entry.get("thumbnails")) or playlist_cover or DEFAULT_COVER,
    }


def youtube_playlist(url: str, ydl_factory: Callable[[dict[str, Any]], Any] | None = None) -> dict[str, Any]:
    playlist_id = extract_youtube_playlist_id(url)
    if not playlist_id:
        return _error(400, "Geçerli bir YouTube playlist bağlantısı yapıştır.")
    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL
    options = {"extract_flat": True, "quiet": True, "no_warnings": True, "socket_timeout": 30}
    try:
        with ydl_factory(options) as client:
            info = client.extract_info(f"https://www.youtube.com/playlist?list={playlist_id}", download=False)
    except Exception as error:
        message = _short(error)
        if YOUTUBE_NOT_FOUND_RE.search(message):
            return _error(404, YOUTUBE_NOT_FOUND)
        return _error(502, f"Liste okunamadı: {message}")

    info = info if isinstance(info, dict) else {}
    entries = info.get("entries")
    entries = list(entries) if entries is not None else []
    cover = _best_image(info.get("thumbnails"))
    tracks = [track for track in (map_youtube_entry(entry, cover) for entry in entries) if track]
    name = info.get("title")
    body: dict[str, Any] = {
        "id": playlist_id,
        "name": name if isinstance(name, str) and name else "YouTube playlist",
        "tracks": tracks,
        "skipped": len(entries) - len(tracks),
    }
    if cover:
        body["cover"] = cover
    return _result(200, body)


def youtube_playlist_json(url: str) -> str:
    return json.dumps(youtube_playlist(url), ensure_ascii=False)
