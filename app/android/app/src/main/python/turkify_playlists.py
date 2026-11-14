"""Playlist import on the phone: the desktop `/api/*/playlist` routes without a server.

Every entry point returns the route contract as `{"status": int, "body": {...}}`,
so the Java bridge resolves it as is and never has to interpret Python errors.

Spotify: the desktop reads lists through SpotAPI, whose native dependencies
(curl_cffi/cffi) have no Android build. The phone makes the same web player
`fetchPlaylist` query with plain urllib instead (`turkify_spotify`): the
anonymous token comes from the list's own embed page, the query hash from the
web player's JS bundle. The whole list arrives with album and cover per track.
Any failure is returned as an error; there is no fallback source.

YouTube: same yt-dlp flat extraction as `scripts/youtube-playlist.py`.
"""

import json
import re
import time
import urllib.error
import urllib.request
from typing import Any, Callable

import turkify_spotify

DEFAULT_COVER = "/covers/demo-01.svg"
USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/139.0 Mobile Safari/537.36"
)

SPOTIFY_ID_RE = re.compile(r"(?:playlist[/:])([A-Za-z0-9]+)(?:[/?&#]|$)")
YOUTUBE_LIST_RE = re.compile(r"[?&]list=([A-Za-z0-9_-]+)")
YOUTUBE_BARE_ID_RE = re.compile(r"(?:PL|RD|OL|UU|LL|FL)[A-Za-z0-9_-]{8,}")
NEXT_DATA_RE = re.compile(r'<script id="__NEXT_DATA__" type="application/json">(.+?)</script>', re.S)

# SpotAPI's page size; a 10000-track list is 30 requests.
SPOTIFY_PAGE_SIZE = 343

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


def _dim(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _best_image(images: Any) -> str:
    if not isinstance(images, list):
        return ""
    candidates = [image for image in images if isinstance(image, dict) and image.get("url")]
    if not candidates:
        return ""
    best = max(candidates, key=lambda image: _dim(image.get("width")) * _dim(image.get("height")))
    return str(best["url"])


# --- Spotify -----------------------------------------------------------------


def extract_spotify_playlist_id(value: str) -> str | None:
    match = SPOTIFY_ID_RE.search((value or "").strip())
    return match.group(1) if match else None


def parse_spotify_embed(html: str) -> tuple[str | None, bool]:
    """(anonymous web token, whether the list exists) from the embed page.

    A missing list still answers 200, with `pageProps.status` 404 and no state.
    """
    match = NEXT_DATA_RE.search(html or "")
    if not match:
        return None, True
    try:
        page = json.loads(match.group(1))["props"]["pageProps"]
    except (ValueError, KeyError, TypeError):
        return None, True
    if not isinstance(page, dict):
        return None, True
    if page.get("status") == 404:
        return None, False
    try:
        token = page["state"]["settings"]["session"]["accessToken"]
    except (KeyError, TypeError):
        return None, True
    return (token if isinstance(token, str) and token else None), True


class SpotifyImportError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def _playlist_page(fetch: Fetch, token: str, playlist_id: str, offset: int) -> dict[str, Any]:
    """One `playlistV2` page through the web player's `fetchPlaylist` query."""
    variables = {
        "uri": f"spotify:playlist:{playlist_id}",
        "offset": offset,
        "limit": SPOTIFY_PAGE_SIZE,
        "enableWatchFeedEntrypoint": False,
    }
    try:
        data = turkify_spotify.query(fetch, "fetchPlaylist", variables, token=token)
    except turkify_spotify.SpotifyWebError as error:
        raise SpotifyImportError(error.status, f"Liste okunamadı: {error}") from error
    playlist = data.get("playlistV2")
    if not isinstance(playlist, dict) or playlist.get("__typename") == "NotFound":
        raise SpotifyImportError(404, SPOTIFY_NOT_FOUND)
    if playlist.get("__typename") != "Playlist":
        raise SpotifyImportError(502, f"Liste okunamadı: Spotify beklenmeyen yanıt verdi ({playlist.get('__typename')}).")
    return playlist


def map_spotify_item(entry: Any, playlist_cover: str) -> dict[str, Any] | None:
    """A `fetchPlaylist` item to the UI's imported track; None for non-tracks."""
    wrapper = entry.get("itemV2") if isinstance(entry, dict) else None
    track = wrapper.get("data") if isinstance(wrapper, dict) else None
    if not isinstance(track, dict) or track.get("mediaType") != "AUDIO":
        return None
    uri = track.get("uri")
    title = track.get("name")
    if not isinstance(uri, str) or not uri.startswith("spotify:track:"):
        return None
    if not isinstance(title, str) or not title.strip():
        return None
    track_id = uri.removeprefix("spotify:track:")
    artists = (track.get("artists") or {}).get("items")
    names = [
        str((artist.get("profile") or {}).get("name") or "").strip()
        for artist in (artists if isinstance(artists, list) else [])
        if isinstance(artist, dict)
    ]
    album = track.get("albumOfTrack") if isinstance(track.get("albumOfTrack"), dict) else {}
    album_name = album.get("name")
    cover = _best_image((album.get("coverArt") or {}).get("sources"))
    duration_ms = (track.get("trackDuration") or {}).get("totalMilliseconds")
    return {
        "id": f"spotify-{track_id}",
        "source": "spotify",
        "spotifyId": track_id,
        "spotifyUrl": f"https://open.spotify.com/track/{track_id}",
        "title": title.strip(),
        "artist": ", ".join(name for name in names if name) or "Bilinmeyen sanatçı",
        "album": album_name.strip() if isinstance(album_name, str) and album_name.strip() else "Spotify",
        "duration": round(duration_ms / 1000) if isinstance(duration_ms, (int, float)) else 0,
        "cover": cover or playlist_cover or DEFAULT_COVER,
    }


def spotify_playlist(url: str, fetch: Fetch | None = None) -> dict[str, Any]:
    """The whole list through the web player's `fetchPlaylist`; failures return as errors.

    The web player's anonymous token needs no user key.
    """
    fetch = fetch or _http
    playlist_id = extract_spotify_playlist_id(url)
    if not playlist_id:
        return _error(400, "Geçerli bir Spotify playlist bağlantısı yapıştır.")
    try:
        status, html = fetch(f"https://open.spotify.com/embed/playlist/{playlist_id}", {}, None)
        if status in (400, 404):
            return _error(404, SPOTIFY_NOT_FOUND)
        if status != 200:
            return _error(502, f"Liste okunamadı: Spotify embed sayfası {status} döndü.")
        token, exists = parse_spotify_embed(html)
        if not exists:
            return _error(404, SPOTIFY_NOT_FOUND)
        if not token:
            return _error(502, "Liste okunamadı: Spotify embed sayfasında oturum anahtarı yok.")

        first = _playlist_page(fetch, token, playlist_id, 0)
        content = first.get("content") or {}
        items = list(content.get("items") or [])
        raw_total = content.get("totalCount")
        total = raw_total if isinstance(raw_total, int) and raw_total >= 0 else None
        while (total is None and len(items) > 0 and len(items) % SPOTIFY_PAGE_SIZE == 0) or (total is not None and len(items) < total):
            if len(items) >= 20_000:
                break
            page = (_playlist_page(fetch, token, playlist_id, len(items)).get("content") or {}).get("items") or []
            if not page:
                break
            items.extend(page)
    except SpotifyImportError as error:
        return _error(error.status, str(error))
    except Exception as error:
        return _error(502, f"Liste okunamadı: {_short(error)}")

    if total is not None and len(items) < total:
        return _error(502, f"Liste okunamadı: {total} şarkıdan yalnızca {len(items)} tanesi geldi.")
    image_items = (first.get("images") or {}).get("items") or []
    cover = _best_image(image_items[0].get("sources")) if image_items and isinstance(image_items[0], dict) else ""
    tracks = [track for track in (map_spotify_item(entry, cover) for entry in items) if track]
    name = first.get("name")
    body: dict[str, Any] = {
        "id": playlist_id,
        "name": name if isinstance(name, str) and name else "Spotify playlist",
        "tracks": tracks,
        "skipped": len(items) - len(tracks),
    }
    if cover:
        body["cover"] = cover
    return _result(200, body)


def spotify_playlist_json(url: str) -> str:
    return json.dumps(spotify_playlist(url), ensure_ascii=False)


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


def map_youtube_entry(entry: Any, playlist_cover: str, podcast: bool = False) -> dict[str, Any] | None:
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
    track: dict[str, Any] = {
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
    # A podcast list keeps its videos out of the music lists.
    if podcast:
        track["podcast"] = True
    return track


def youtube_playlist(url: str, ydl_factory: Callable[[dict[str, Any]], Any] | None = None, podcast: bool = False) -> dict[str, Any]:
    playlist_id = extract_youtube_playlist_id(url)
    if not playlist_id:
        return _error(400, "Geçerli bir YouTube playlist bağlantısı yapıştır.")
    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL
    options = {
        "extract_flat": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 30,
        "extractor_args": {"youtube": {"player_client": ["android", "mweb"]}},
    }
    started = time.monotonic()
    try:
        with ydl_factory(options) as client:
            info = client.extract_info(f"https://www.youtube.com/playlist?list={playlist_id}", download=False)
            # Entries arrive lazily, one page request per hundred videos.
            if isinstance(info, dict) and info.get("entries") is not None:
                info["entries"] = list(info["entries"])
        info = info if isinstance(info, dict) else {}
        entries = info.get("entries")
        entries = list(entries) if entries is not None else []
        print(f"[turkify-playlist] {len(entries)} entries in {time.monotonic() - started:.1f} s")
        cover = _best_image(info.get("thumbnails"))
        tracks = [track for track in (map_youtube_entry(entry, cover, podcast) for entry in entries) if track]
    except Exception as error:
        message = _short(error)
        if YOUTUBE_NOT_FOUND_RE.search(message):
            return _error(404, YOUTUBE_NOT_FOUND)
        return _error(502, f"Liste okunamadı: {message}")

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


def youtube_playlist_json(url: str, podcast: bool = False) -> str:
    return json.dumps(youtube_playlist(url, podcast=podcast), ensure_ascii=False)
