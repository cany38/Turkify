import json
import re
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse
from uuid import uuid4


MAX_AUDIO_BYTES = 80 * 1024 * 1024
M4A_SELECTOR = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]"
# YouTube serves Opus inside a WebM container. The phone has no ffmpeg, so
# only native streams are downloadable and nothing is transcoded here.
OPUS_SELECTOR = "bestaudio[ext=webm]/bestaudio[acodec^=opus]"

FORMAT_SELECTORS = {"aac": M4A_SELECTOR, "opus": OPUS_SELECTOR}
FORMAT_SUFFIXES = {"aac": (".m4a",), "opus": (".webm", ".opus")}


DURATION_TOLERANCE_SECONDS = 3
MATCH_CANDIDATES = 5
VIDEO_ID_RE = re.compile(r"[A-Za-z0-9_-]{11}")

# Telefonda JS çalıştırıcısı yok; yt-dlp bu durumda JS istemeyen varsayılan
# istemciyi (visionos) seçiyor. android+mweb zorlamak artık hiç ses akışı
# döndürmüyor ("Requested format is not available"), o yüzden seçimi yt-dlp'ye bırak.
# User-Agent de zorlanmıyor: mobil Chrome UA'sı YouTube'dan mobil sayfa getiriyor
# ve arama sıfır sonuç dönüyor; yt-dlp her istemciye uygun başlığı kendisi koyuyor.
YT_PLAYER_CLIENTS = ["default"]

BOT_BLOCK_MESSAGE = (
    "YouTube bu ağı geçici blokladı. Uçak modunu aç-kapat ya da WiFi değiştirip "
    "1-2 dakika sonra tekrar dene."
)


def _yt_base_options() -> dict[str, Any]:
    return {
        "quiet": True,
        "no_warnings": True,
        "extractor_args": {"youtube": {"player_client": list(YT_PLAYER_CLIENTS)}},
    }


def _friendly_yt_error(error: Exception) -> Exception:
    text = str(error)
    lowered = text.lower()
    if "sign in to confirm" in lowered or "not a bot" in lowered:
        return ValueError(f"Parça çalınamadı: {BOT_BLOCK_MESSAGE}")
    if "http error 429" in lowered or "too many requests" in lowered:
        return ValueError("Parça çalınamadı: YouTube hız limiti koydu, 1-2 dakika sonra tekrar dene.")
    if "http error 403" in lowered or "forbidden" in lowered:
        return ValueError("Parça çalınamadı: YouTube erişimi reddetti, ağı değiştirip tekrar dene.")
    short = text.strip().splitlines()[0][:200] if text.strip() else error.__class__.__name__
    return ValueError(f"Parça çalınamadı: {short}")


# Extra attempts after a refused stream (403) before the download fails and
# the bridge pauses the queue.
STREAM_REFUSED_RETRIES = 2


def _is_stream_refused(error: Exception) -> bool:
    lowered = str(error).lower()
    return "http error 403" in lowered or "forbidden" in lowered


def pick_by_duration(candidates: list[tuple[str, int | None]], expected: int) -> str | None:
    """The desktop's pickBestCandidate rule: the first candidate within 3 s of
    the Spotify length, else the closest timed one, else the first."""
    if not candidates:
        return None
    timed = [(video_id, seconds) for video_id, seconds in candidates if seconds]
    if expected <= 0 or not timed:
        return candidates[0][0]
    for video_id, seconds in timed:
        if abs(seconds - expected) <= DURATION_TOLERANCE_SECONDS:
            return video_id
    return min(timed, key=lambda candidate: abs(candidate[1] - expected))[0]


def match_by_duration(
    query: str, expected: int, ydl_factory: Callable[[dict[str, Any]], Any]
) -> str | None:
    """Video id of the search hit whose length fits the Spotify track.

    The top hit for a song is often its music video (long intro/outro) or a
    live cut. A flat search lists five candidates with durations in ~1.5 s
    without opening each video. None when the search itself fails.
    """
    options = {
        **_yt_base_options(),
        "extract_flat": "in_playlist",
        "skip_download": True,
        "socket_timeout": 15,
    }
    try:
        with ydl_factory(options) as downloader:
            info = downloader.extract_info(_search_target(MATCH_CANDIDATES, query), download=False)
    except Exception:
        return None
    candidates: list[tuple[str, int | None]] = []
    for entry in (info or {}).get("entries") or []:
        video_id = str((entry or {}).get("id") or "")
        if not VIDEO_ID_RE.fullmatch(video_id):
            continue
        seconds = entry.get("duration")
        candidates.append((video_id, round(seconds) if isinstance(seconds, (int, float)) and seconds > 0 else None))
    return pick_by_duration(candidates, expected)


def _search_target(count: int, query: str) -> str:
    """An explicit YouTube search. Relying on default_search alone fails for
    titles with a colon: "Mozart: Requiem" reads as a URL with the scheme
    "mozart" and yt-dlp never searches it."""
    return f"ytsearch{count}:{query}"


def _is_youtube_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    return parsed.scheme == "https" and (host == "youtu.be" or host.endswith(".youtube.com") or host == "youtube.com")


def _cancel_requested(progress: Any) -> bool:
    checker = getattr(progress, "isCancelled", None)
    try:
        return bool(checker()) if callable(checker) else False
    except Exception:
        return False


def _progress_hook(progress: Any):
    def report(event: dict[str, Any]) -> None:
        if progress is None:
            return
        # The app's cancel button: stop at the next chunk instead of finishing
        # a download nobody wants any more.
        if _cancel_requested(progress):
            from yt_dlp.utils import DownloadCancelled

            raise DownloadCancelled("Download cancelled")
        if event.get("status") != "downloading":
            return
        total = event.get("total_bytes") or event.get("total_bytes_estimate") or 0
        downloaded = event.get("downloaded_bytes") or 0
        if total > 0:
            progress.onProgress(max(0, min(99, round(downloaded * 100 / total))))

    return report


TOO_LARGE_MESSAGE = (
    f"Parça telefon için çok büyük ({MAX_AUDIO_BYTES // (1024 * 1024)} MB üstü). "
    "Saatlik derleme videoları yerine tek şarkıyı seç."
)


def _expected_size(info: dict[str, Any]) -> int:
    """Size yt-dlp announced for the chosen stream, 0 when unknown."""
    for candidate in (*(info.get("requested_downloads") or []), *(info.get("requested_formats") or []), info):
        size = candidate.get("filesize") or candidate.get("filesize_approx") if isinstance(candidate, dict) else None
        if isinstance(size, (int, float)) and size > 0:
            return int(size)
    return 0


def _first_entry(info: Any) -> dict[str, Any] | None:
    """The video itself: a search/playlist result's first entry, else the info."""
    if not isinstance(info, dict):
        return None
    entries = info.get("entries")
    if entries is None:
        return info
    for entry in entries:
        if entry:
            return entry
    return None


def _downloaded_path(info: dict[str, Any], root: Path) -> Path:
    requested = info.get("requested_downloads") or []
    first = requested[0] if requested else {}
    value = first.get("filepath") or info.get("_filename")
    if value:
        candidate = Path(value).resolve()
    else:
        candidate = (root / f"{info.get('id', '')}.{info.get('ext', '')}").resolve()
    if not candidate.is_relative_to(root):
        raise ValueError("Downloader output escaped the music directory")
    return candidate


def _download(
    target: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    default_search: str | None = None,
    audio_format: str = "aac",
) -> dict[str, Any]:
    root = Path(music_directory).resolve()
    root.mkdir(parents=True, exist_ok=True)
    file_id = uuid4().hex
    output_template = str(root / f"{file_id}.%(ext)s")

    selector = FORMAT_SELECTORS.get(audio_format)
    if selector is None:
        raise ValueError("Unsupported download format")

    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL

    options = {
        **_yt_base_options(),
        "format": selector,
        "outtmpl": output_template,
        "noplaylist": True,
        "max_filesize": MAX_AUDIO_BYTES,
        "retries": 3,
        "fragment_retries": 3,
        "socket_timeout": 20,
        "progress_hooks": [_progress_hook(progress)],
    }
    if default_search is not None:
        options["default_search"] = default_search

    try:
        attempt = 0
        while True:
            try:
                with ydl_factory(options) as downloader:
                    info = downloader.extract_info(target, download=True)
                break
            except Exception as error:
                # YouTube now and then refuses one signed stream URL with a
                # 403; a fresh extraction gets a new URL that usually works.
                if attempt >= STREAM_REFUSED_RETRIES or not _is_stream_refused(error):
                    raise
                attempt += 1
                for leftover in root.glob(f"{file_id}.*"):
                    leftover.unlink(missing_ok=True)

        # A search ("ytsearch1") answers a playlist; the downloaded file is
        # described on its entry, not on the wrapper.
        info = _first_entry(info) or {}
        path = _downloaded_path(info, root)
        if path.suffix.lower() not in FORMAT_SUFFIXES[audio_format] or not path.is_file():
            # yt-dlp skips a file over max_filesize without raising; say so
            # instead of blaming the stream.
            if _expected_size(info) > MAX_AUDIO_BYTES:
                raise ValueError(TOO_LARGE_MESSAGE)
            raise ValueError("A compatible audio stream was not available")
        size = path.stat().st_size
        if size < 1024 or size > MAX_AUDIO_BYTES:
            raise ValueError("Downloaded audio file size is invalid")
    except BaseException as error:
        # However a download ends badly (no match, 403, dropped connection,
        # cancel), nothing of it stays in Musics: an audio file without a
        # record would list as a nameless track, a .part file just takes space.
        for leftover in root.glob(f"{file_id}.*"):
            leftover.unlink(missing_ok=True)
        if isinstance(error, (ValueError, KeyboardInterrupt, SystemExit)):
            raise
        if type(error).__name__ == "DownloadCancelled":
            raise
        raise _friendly_yt_error(error) from error

    if progress is not None:
        progress.onProgress(100)
    return {
        "path": str(path),
        "fileName": path.name,
        "extension": path.suffix.lower().lstrip("."),
        "size": size,
        "title": (title or "Downloaded track")[:80],
    }


def download_audio(
    url: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
) -> dict[str, Any]:
    if not _is_youtube_url(url):
        raise ValueError("Only HTTPS YouTube URLs are supported")
    return _download(url, title, music_directory, progress, ydl_factory, audio_format=audio_format)


def download_audio_json(
    url: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
) -> str:
    return json.dumps(
        download_audio(url, title, music_directory, progress, ydl_factory, audio_format),
        ensure_ascii=False,
    )


def download_search(
    query: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
    expected_duration: int = 0,
) -> dict[str, Any]:
    cleaned = " ".join((query or "").split())[:200]
    if len(cleaned) < 2:
        raise ValueError("Search query is too short")
    target = _search_target(1, cleaned)
    if expected_duration > 0:
        factory = ydl_factory
        if factory is None:
            from yt_dlp import YoutubeDL

            factory = YoutubeDL
        matched = match_by_duration(cleaned, expected_duration, factory)
        if matched:
            target = f"https://www.youtube.com/watch?v={matched}"
    return _download(target, title, music_directory, progress, ydl_factory, "ytsearch1", audio_format)


def download_search_json(
    query: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
    expected_duration: int = 0,
) -> str:
    return json.dumps(
        download_search(query, title, music_directory, progress, ydl_factory, audio_format, expected_duration),
        ensure_ascii=False,
    )


def search_youtube(
    query: str,
    limit: int = 10,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    cleaned = " ".join((query or "").split())[:200]
    if len(cleaned) < 2:
        return {"source": "mixed", "query": cleaned, "results": []}
    count = max(1, min(20, int(limit)))
    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL
    options = {
        **_yt_base_options(),
        "default_search": f"ytsearch{count}",
        "extract_flat": "in_playlist",
        "skip_download": True,
        "socket_timeout": 15,
    }
    try:
        with ydl_factory(options) as downloader:
            info = downloader.extract_info(_search_target(count, cleaned), download=False)
    except Exception as error:
        raise _friendly_yt_error(error) from error
    results = []
    for entry in (info or {}).get("entries") or []:
        video_id = str(entry.get("id") or "")
        if not video_id:
            continue
        results.append(
            {
                "id": f"youtube-{video_id}",
                "title": str(entry.get("title") or "Unknown")[:200],
                "artist": str(entry.get("uploader") or entry.get("channel") or "YouTube")[:200],
                "album": "YouTube",
                "duration": int(entry.get("duration") or 0),
                "cover": str(entry.get("thumbnail") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"),
                "source": "youtube",
                "videoId": video_id,
                "externalUrl": f"https://www.youtube.com/watch?v={video_id}",
            }
        )
    return {"source": "mixed", "query": cleaned, "results": results}


def search_youtube_json(query: str, limit: int = 10) -> str:
    return json.dumps(search_youtube(query, limit), ensure_ascii=False)


STREAM_MIME_TYPES = {"m4a": "audio/mp4", "mp4": "audio/mp4", "webm": "audio/webm", "opus": "audio/ogg"}


def resolve_stream(
    source: str,
    value: str,
    audio_format: str = "aac",
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    expected_duration: int = 0,
) -> dict[str, Any]:
    """Direct audio address for playing a hit without writing anything to Musics."""
    selector = FORMAT_SELECTORS.get(audio_format)
    if selector is None:
        raise ValueError("Unsupported stream format")
    default_search = None
    if source == "youtube":
        target = f"https://www.youtube.com/watch?v={value}"
        if not _is_youtube_url(target):
            raise ValueError("Only HTTPS YouTube URLs are supported")
    else:
        # Same matching as download_search, so a later download picks the same record.
        query = " ".join((value or "").split())[:200]
        if len(query) < 2:
            raise ValueError("Search query is too short")
        target = _search_target(1, query)
        default_search = "ytsearch1"

    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL

    if source != "youtube" and expected_duration > 0:
        # Same pick as download_search, so a later download gets this video.
        matched = match_by_duration(query, expected_duration, ydl_factory)
        if matched:
            target = f"https://www.youtube.com/watch?v={matched}"

    options = {
        **_yt_base_options(),
        "format": selector,
        "noplaylist": True,
        "skip_download": True,
        "socket_timeout": 20,
    }
    if default_search is not None:
        options["default_search"] = default_search

    try:
        with ydl_factory(options) as downloader:
            info = downloader.extract_info(target, download=False)
    except Exception as error:
        raise _friendly_yt_error(error) from error

    info = _first_entry(info)
    if not info:
        raise ValueError("No matching audio was found")

    requested = info.get("requested_formats") or []
    chosen = requested[0] if requested else info
    url = chosen.get("url") or info.get("url")
    if not isinstance(url, str) or not url.startswith("https://"):
        raise ValueError("A compatible audio stream was not available")
    ext = str(chosen.get("ext") or info.get("ext") or "").lower()
    headers = chosen.get("http_headers") or info.get("http_headers") or {}
    return {
        "url": url,
        "ext": ext,
        "mimeType": STREAM_MIME_TYPES.get(ext, "audio/mp4"),
        "headers": {str(key): str(item) for key, item in headers.items()},
        "videoId": str(info.get("id") or ""),
        "duration": int(info.get("duration") or 0),
        "acodec": str(chosen.get("acodec") or info.get("acodec") or ""),
        "abr": chosen.get("abr") or info.get("abr"),
        "asr": chosen.get("asr") or info.get("asr"),
    }


def resolve_stream_json(source: str, value: str, audio_format: str = "aac", expected_duration: int = 0) -> str:
    return json.dumps(resolve_stream(source, value, audio_format, None, expected_duration), ensure_ascii=False)


def probe_format(
    source: str,
    value: str,
    audio_format: str = "aac",
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any] | None:
    """Codec badge: what the chosen format really arrives as (desktop `/api/format` contract).

    Same yt-dlp match as playback and download, so the badge shows what the
    user gets. None when nothing matching the requested format is available.
    """
    stream = resolve_stream(source, value, audio_format, ydl_factory)
    codec = stream["acodec"].lower()
    ext = stream["ext"]
    wanted_opus = audio_format == "opus"
    if not codec or codec == "none":
        return None
    if wanted_opus and (codec != "opus" or ext not in ("webm", "opus", "ogg", "oga")):
        return None
    if not wanted_opus and (not codec.startswith("mp4a") or ext not in ("m4a", "mp4", "aac")):
        return None
    abr = stream.get("abr")
    asr = stream.get("asr")
    return {
        "codec": stream["acodec"],
        "bitrate": round(abr) if isinstance(abr, (int, float)) else None,
        "ext": ext,
        "sampleRate": int(asr) if isinstance(asr, (int, float)) else None,
    }


def probe_format_json(source: str, value: str, audio_format: str = "aac") -> str:
    return json.dumps(probe_format(source, value, audio_format), ensure_ascii=False)
