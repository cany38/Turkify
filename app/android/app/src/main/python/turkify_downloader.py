import json
import os
import re
import struct
import time
from concurrent.futures import ThreadPoolExecutor
import ipaddress
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse
from uuid import uuid4

import turkify_mp4
import turkify_info_cache as info_cache


MAX_AUDIO_BYTES = 80 * 1024 * 1024
# A video podcast runs far larger than a song; the cap only stops runaway files.
MAX_VIDEO_BYTES = 4096 * 1024 * 1024
M4A_SELECTOR = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]"
# YouTube serves Opus inside a WebM container. The phone has no ffmpeg, so
# only native streams are downloadable and nothing is transcoded here.
OPUS_SELECTOR = "bestaudio[ext=webm]/bestaudio[acodec^=opus]"

FORMAT_SELECTORS = {"aac": M4A_SELECTOR, "opus": OPUS_SELECTOR}
FORMAT_SUFFIXES = {"aac": (".m4a",), "opus": (".webm", ".opus")}

INSTAGRAM_PAGE_HOSTS = frozenset(
    {"instagram.com", "www.instagram.com", "m.instagram.com", "instagr.am", "www.instagr.am"}
)
INSTAGRAM_MEDIA_HOST_SUFFIXES = (
    "cdninstagram.com",
    "fbcdn.net",
    "instagram.com",
    "facebook.com",
    "fb.com",
)
INSTAGRAM_SHORTCODE_RE = re.compile(r"[A-Za-z0-9_-]{5,64}")
INSTAGRAM_CANONICAL_PATH_RE = re.compile(r"^/(?:reel|p|tv)/([A-Za-z0-9_-]{5,64})/?$")


DURATION_TOLERANCE_SECONDS = 3
MATCH_CANDIDATES = 5
ALTERNATE_CANDIDATES = 5
VIDEO_ID_RE = re.compile(r"[A-Za-z0-9_-]{11}")

# Telefonda JS çalıştırıcısı yok; yt-dlp bu durumda JS istemeyen varsayılan
# istemciyi (visionos) seçiyor. android+mweb zorlamak artık hiç ses akışı
# döndürmüyor ("Requested format is not available"), o yüzden seçimi yt-dlp'ye bırak.
# User-Agent de zorlanmıyor: mobil Chrome UA'sı YouTube'dan mobil sayfa getiriyor
# ve arama sıfır sonuç dönüyor; yt-dlp her istemciye uygun başlığı kendisi koyuyor.
YT_PLAYER_CLIENTS = ["default"]

# YouTube'un oturum duvarına karşı iki cevap.
#
# 2026'dan beri YouTube anonim isteklerin artan bir kısmına "Please sign in"
# (bot koruması) ya da "Sign in to confirm your age" (yaş kısıtlı video)
# diyor. İkisi de extractor bozukmuş gibi görünüyor, değil: birincisi gömülü
# oynatıcıdan sorunca geçiyor, ikincisi gerçek bir oturum istiyor.
#
# Gömülü istemci yalnızca yedek: her istekte zorlanırsa videoların önemli bir
# kısmında yerel Opus akışı kayboluyor ("Requested format is not available"),
# o yüzden varsayılan istemci ilk hakkı koruyor.
FALLBACK_PLAYER_CLIENTS = ["web_embedded"]

# Kullanıcının bir kez dışa aktardığı Netscape biçimli cookie dosyası.
COOKIES_ENV = "TURKIFY_COOKIES"
COOKIES_FILE_NAME = "cookies.txt"

SIGN_IN_RE = re.compile(r"please sign in|sign in to confirm|not a bot|confirm your age", re.I)
AGE_GATE_RE = re.compile(r"confirm your age|age.?restricted", re.I)


def cookies_path(music_directory: str | None = None) -> str | None:
    """yt-dlp'ye verilecek cookie dosyası, yoksa None.

    Sırayla: `TURKIFY_COOKIES`, sonra verilen müzik klasörü, sonra uygulamanın
    bildirdiği varsayılan klasör. Dosyanın olmaması hata değil - videoların
    çoğu cookiesiz çalıyor.
    """
    override = os.environ.get(COOKIES_ENV, "").strip()
    if override and Path(override).is_file():
        return override
    for directory in (music_directory, _MUSIC_DIRECTORY):
        if not directory:
            continue
        candidate = Path(directory) / COOKIES_FILE_NAME
        if candidate.is_file():
            return str(candidate)
    return None


# Uygulamanın müzik klasörü. Bir indirme her seferinde tazeler; ayrıca
# uygulama açılışta bir kez bildirir, böylece indirmeden önce akış isteyen
# bir çağrı da cookie dosyasını bulur.
_MUSIC_DIRECTORY: str | None = None


def set_music_directory(directory: str) -> None:
    """cookie.txt'nin aranacağı klasörü bildirir (uygulamanın müzik klasörü)."""
    global _MUSIC_DIRECTORY
    _MUSIC_DIRECTORY = directory or None


def _is_sign_in_required(error: Exception) -> bool:
    return bool(SIGN_IN_RE.search(str(error)))


def _is_age_gated(error: Exception) -> bool:
    return bool(AGE_GATE_RE.search(str(error)))


def _alternate_entry(
    query: str,
    selector: str,
    music_directory: str | None,
    ydl_factory: Callable[[dict[str, Any]], Any],
) -> dict[str, Any] | None:
    """Aynı şarkının bir sonraki yüklemesi, yoksa None.

    Bazı yüklemeler yaş kısıtlı, bazıları değil; kilit oturum olmadan
    açılmıyor. Aynı şarkı genelde birkaç kez var: beş sonuç istenir,
    açılamayanlar `ignoreerrors` ile atlanır ve ilk açılan döndürülür.
    """
    cleaned = " ".join((query or "").split())[:200]
    if len(cleaned) < 2:
        return None
    options = {
        **_yt_base_options(music_directory),
        "format": selector,
        "skip_download": True,
        "ignoreerrors": True,
        "socket_timeout": 20,
    }
    try:
        with ydl_factory(options) as downloader:
            info = downloader.extract_info(
                _search_target(ALTERNATE_CANDIDATES, cleaned), download=False
            )
    except Exception:
        return None
    for entry in (info or {}).get("entries") or []:
        if entry and entry.get("url"):
            return entry
    return None


BOT_BLOCK_MESSAGE = (
    "YouTube bu bağlantıyı geçici olarak engelledi. Uçak modunu aç-kapat ya da "
    "WiFi değiştirip 1-2 dakika sonra tekrar dene."
)

AGE_GATE_MESSAGE = (
    "Bu parça YouTube'da yaş kısıtına takıldı ve başka bir yüklemesi bulunamadı."
)


def _yt_base_options(
    music_directory: str | None = None, fallback: bool = False
) -> dict[str, Any]:
    options: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        # `quiet` alone still prints a progress line per block into the log.
        "noprogress": True,
        "extractor_args": {
            "youtube": {
                "player_client": list(
                    FALLBACK_PLAYER_CLIENTS if fallback else YT_PLAYER_CLIENTS
                )
            }
        },
    }
    cookies = cookies_path(music_directory)
    if cookies:
        options["cookiefile"] = cookies
    return options


def _friendly_yt_error(error: Exception) -> Exception:
    text = str(error)
    lowered = text.lower()
    # Yaş kapısı bot kontrolünden önce: ikisi de "sign in to confirm" ile
    # başlıyor, ama çaresi farklı ve kullanıcıya yanlış olanı söylemek
    # "ağı değiştir" dedirtiyor.
    if AGE_GATE_RE.search(lowered):
        return ValueError(AGE_GATE_MESSAGE)
    if "sign in to confirm" in lowered or "not a bot" in lowered or "please sign in" in lowered:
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
    query: str,
    expected: int,
    ydl_factory: Callable[[dict[str, Any]], Any],
    music_directory: str | None = None,
) -> str | None:
    """Video id of the search hit whose length fits the Spotify track.

    The top hit for a song is often its music video (long intro/outro) or a
    live cut. A flat search lists five candidates with durations in ~1.5 s
    without opening each video. None when the search itself fails.
    """
    options = {
        **_yt_base_options(music_directory),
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


def _search_queries(value: str, title: str, artist: str) -> list[str]:
    """The full row query first, then the title-only fallback.

    The desktop resolver tries "title artist" and then the bare title. Android
    receives that same full query as `value`; keeping it first preserves the
    v1.5.6 match, while the extra variants rescue long/feat./remaster titles
    whose full search returns nothing.
    """
    queries: list[str] = []
    for candidate in (value, f"{title} {artist}".strip(), title):
        cleaned = " ".join((candidate or "").split())[:200]
        if len(cleaned) >= 2 and cleaned not in queries:
            queries.append(cleaned)
    return queries


def _is_youtube_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    return parsed.scheme == "https" and (host == "youtu.be" or host.endswith(".youtube.com") or host == "youtube.com")


def is_private_or_local_host(hostname: str) -> bool:
    """Literal loopback/private/link-local/reserved addresses; hostnames are not resolved."""
    host = (hostname or "").strip().strip("[]").lower()
    if not host or host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return not address.is_global


def is_allowed_instagram_media_url(value: str) -> bool:
    """HTTPS Instagram/Facebook CDN media only; redirects must re-pass this."""
    try:
        parsed = urlparse(value or "")
        if parsed.scheme.lower() != "https" or parsed.username or parsed.password:
            return False
        if parsed.port not in (None, 443):
            return False
        host = (parsed.hostname or "").lower()
    except ValueError:
        return False
    if not host or is_private_or_local_host(host):
        return False
    return any(host == suffix or host.endswith("." + suffix) for suffix in INSTAGRAM_MEDIA_HOST_SUFFIXES)


def is_instagram_url(value: str) -> bool:
    """The canonical public page URL the Java parser hands to yt-dlp."""
    if not value or len(value) > 2048:
        return False
    try:
        parsed = urlparse(value)
        if parsed.scheme.lower() != "https" or parsed.username or parsed.password:
            return False
        if parsed.port not in (None, 443):
            return False
        host = (parsed.hostname or "").lower()
    except ValueError:
        return False
    return host in INSTAGRAM_PAGE_HOSTS and INSTAGRAM_CANONICAL_PATH_RE.fullmatch(parsed.path) is not None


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

VIDEO_TOO_LARGE_MESSAGE = (
    f"Video telefon için çok büyük ({MAX_VIDEO_BYTES // (1024 * 1024)} MB üstü). "
    "Daha düşük bir kalite seç."
)


def _expected_size(info: dict[str, Any]) -> int:
    """Size yt-dlp announced for the chosen stream, 0 when unknown."""
    for candidate in (*(info.get("requested_downloads") or []), *(info.get("requested_formats") or []), info):
        size = candidate.get("filesize") or candidate.get("filesize_approx") if isinstance(candidate, dict) else None
        if isinstance(size, (int, float)) and size > 0:
            return int(size)
    return 0


def _missing_stream(info: dict[str, Any], label: str) -> ValueError:
    """yt-dlp stops at max_filesize without raising, so the file is just absent."""
    if _expected_size(info) > MAX_VIDEO_BYTES:
        return ValueError(VIDEO_TOO_LARGE_MESSAGE)
    return ValueError(f"{label} akışı indirilemedi.")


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


def video_track_selector(height: int) -> str:
    """Video stream selector (H.264/HEVC mp4 strictly required for hardware decoding and MP4 muxing)."""
    cap = max(144, height)
    return "/".join(
        (
            f"bv*[height<={cap}][ext=mp4][vcodec^=avc1]",
            f"bv*[height<={cap}][vcodec^=avc1]",
            f"bv*[height<={cap}][vcodec^=h264]",
            f"bv*[height<={cap}][vcodec^=hev1]",
            f"bv*[height<={cap}][vcodec^=hvc1]",
            f"bv*[ext=mp4][vcodec^=avc1]",
            f"bv*[vcodec^=avc1]",
            f"b[height<={cap}][ext=mp4][vcodec^=avc1]",
            f"b[ext=mp4][vcodec^=avc1]",
        )
    )


def audio_track_selector() -> str:
    """Audio stream selector (AAC/M4A strictly required for MP4 container muxing)."""
    return "/".join(
        (
            "ba[ext=m4a][acodec^=mp4a]",
            "ba[ext=m4a]",
            "ba[acodec^=mp4a]",
            "ba[acodec^=aac]",
        )
    )


# iOS has no Java muxer: its bridge turns this on and Swift joins the two files
# with AVFoundation once the download call has returned.
DEFER_VIDEO_MERGE = False


def _merge_streams(video: Path, audio: Path, output: Path, progress: Any = None) -> None:
    """Joins picture and sound with the phone's own muxer, without re-encoding."""
    from com.cany38.turkify import TurkifyMediaMuxer

    try:
        TurkifyMediaMuxer.mux(str(video), str(audio), str(output), progress)
    except Exception as error:
        reason = str(error).strip().splitlines()[0] if str(error).strip() else type(error).__name__
        raise ValueError(f"Video ve ses birleştirilemedi: {reason}") from error


def _join_fragmented(video: Path, audio: Path, output: Path, progress: Any = None) -> None:
    """Joins the two DASH files by copying; the bar runs 70..99 and a cancel lands."""

    def report(done: float) -> None:
        if progress is None:
            return
        if _cancel_requested(progress):
            raise ValueError("İndirme iptal edildi.")
        try:
            progress.onProgress(70 + round(max(0.0, min(1.0, done)) * 29))
        except Exception:
            pass

    try:
        turkify_mp4.merge(video, audio, output, report)
    except turkify_mp4.Mp4Error as error:
        raise ValueError(f"Video ve ses birleştirilemedi: {error}") from error
    except (OSError, struct.error) as error:
        raise ValueError(f"Video ve ses birleştirilemedi: {type(error).__name__}") from error


def _download_video(
    target: str,
    title: str,
    root: Path,
    file_id: str,
    video_height: int,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    default_search: str | None = None,
    search_query: str | None = None,
    allow_alternate: bool = True,
) -> dict[str, Any]:
    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL

    v_selector = video_track_selector(video_height)
    a_selector = audio_track_selector()

    def v_progress(event: dict[str, Any]) -> None:
        if progress is None:
            return
        if _cancel_requested(progress):
            from yt_dlp.utils import DownloadCancelled

            raise DownloadCancelled("Download cancelled")
        if event.get("status") != "downloading":
            return
        total = event.get("total_bytes") or event.get("total_bytes_estimate") or 0
        downloaded = event.get("downloaded_bytes") or 0
        if total > 0:
            pct = max(0, min(55, round((downloaded * 55) / total)))
            try:
                progress.onProgress(pct)
            except Exception:
                pass

    def a_progress(event: dict[str, Any]) -> None:
        if progress is None:
            return
        if _cancel_requested(progress):
            from yt_dlp.utils import DownloadCancelled

            raise DownloadCancelled("Download cancelled")
        if event.get("status") != "downloading":
            return
        total = event.get("total_bytes") or event.get("total_bytes_estimate") or 0
        downloaded = event.get("downloaded_bytes") or 0
        if total > 0:
            pct = max(55, min(70, 55 + round((downloaded * 15) / total)))
            try:
                progress.onProgress(pct)
            except Exception:
                pass

    v_template = str(root / f"{file_id}_v.%(ext)s")
    v_options = {
        **_yt_base_options(music_directory),
        "format": v_selector,
        "outtmpl": v_template,
        "noplaylist": True,
        "max_filesize": MAX_VIDEO_BYTES,
        "retries": 5,
        "fragment_retries": 5,
        "socket_timeout": 30,
        "progress_hooks": [v_progress],
    }
    if default_search is not None:
        v_options["default_search"] = default_search

    final_path = root / f"{file_id}.mp4"
    stage_started = time.monotonic()

    def stage(label: str, path: Path | None = None) -> None:
        nonlocal stage_started
        now = time.monotonic()
        size = f", {path.stat().st_size / 1e6:.1f} MB" if path is not None and path.is_file() else ""
        print(f"[turkify-video] {label}: {now - stage_started:.1f} s{size}")
        stage_started = now

    def process(options: dict[str, Any], info: dict[str, Any], target_value: str) -> dict[str, Any]:
        with ydl_factory(options) as downloader:
            return info_cache.process_info(downloader, info, target_value, True)

    try:
        attempt = 0
        used_fallback = False
        used_alternate = False
        alternate_query = search_query if search_query is not None else title
        a_info = None
        while True:
            try:
                # One extraction feeds both process_ie_result calls below.
                info = info_cache.extract_info(
                    target, v_options, ydl_factory, refresh=attempt > 0
                )
                real_video_id = str(info.get("id") or "")
                a_target = f"https://www.youtube.com/watch?v={real_video_id}" if real_video_id else target
                a_template = str(root / f"{file_id}_a.%(ext)s")
                a_options = {
                    **_yt_base_options(music_directory, used_fallback),
                    "format": a_selector,
                    "outtmpl": a_template,
                    "noplaylist": True,
                    "max_filesize": MAX_VIDEO_BYTES,
                    "retries": 5,
                    "fragment_retries": 5,
                    "socket_timeout": 30,
                    "progress_hooks": [a_progress],
                }
                if (info.get("acodec") or "") and info.get("acodec") != "none":
                    info = process(v_options, info, a_target)
                else:
                    # Each format has one connection; the two different streams
                    # are fetched concurrently, never two ranges of one URL.
                    with ThreadPoolExecutor(max_workers=2) as pool:
                        video_future = pool.submit(process, v_options, info, a_target)
                        audio_future = pool.submit(process, a_options, info, a_target)
                        info = video_future.result()
                        a_info = audio_future.result()
                break
            except Exception as error:
                if _is_stream_refused(error) and attempt < STREAM_REFUSED_RETRIES:
                    attempt += 1
                    info_cache.invalidate(target, v_options)
                    for leftover in root.glob(f"{file_id}_v*"):
                        leftover.unlink(missing_ok=True)
                    for leftover in root.glob(f"{file_id}_a*"):
                        leftover.unlink(missing_ok=True)
                    continue
                if not used_fallback and _is_sign_in_required(error):
                    used_fallback = True
                    attempt = 0
                    v_options = {**v_options, **_yt_base_options(music_directory, True)}
                    for leftover in root.glob(f"{file_id}_v*"):
                        leftover.unlink(missing_ok=True)
                    continue
                if not used_alternate and allow_alternate and _is_age_gated(error):
                    used_alternate = True
                    entry = _alternate_entry(
                        alternate_query, v_selector, music_directory, ydl_factory
                    )
                    video_id = str((entry or {}).get("id") or "")
                    if entry is None or not VIDEO_ID_RE.fullmatch(video_id):
                        raise
                    target = f"https://www.youtube.com/watch?v={video_id}"
                    attempt = 0
                    v_options.pop("default_search", None)
                    for leftover in root.glob(f"{file_id}_v*"):
                        leftover.unlink(missing_ok=True)
                    continue
                raise

        info = _first_entry(info) or {}
        v_path = _downloaded_path(info, root)
        if not v_path.is_file():
            candidates = [
                c for c in root.glob(f"{file_id}_v.*")
                if c.is_file() and not c.name.endswith(".part") and not c.name.endswith(".ytdl")
            ]
            if candidates:
                v_path = candidates[0]
            else:
                raise _missing_stream(info, "Video")

        stage("picture", v_path)
        a_codec = info.get("acodec") or ""

        if a_codec and a_codec != "none":
            v_path.replace(final_path)
        else:
            a_info = _first_entry(a_info) or {}
            a_path = _downloaded_path(a_info, root)
            if not a_path.is_file():
                candidates = [
                    c for c in root.glob(f"{file_id}_a.*")
                    if c.is_file() and not c.name.endswith(".part") and not c.name.endswith(".ytdl")
                ]
                if candidates:
                    a_path = candidates[0]
                else:
                    v_path.unlink(missing_ok=True)
                    raise _missing_stream(a_info, "Ses")

            stage("sound", a_path)
            if progress is not None:
                try:
                    progress.onProgress(70)
                except Exception:
                    pass

            if turkify_mp4 is not None and turkify_mp4.is_fragmented(v_path) and turkify_mp4.is_fragmented(a_path):
                _join_fragmented(v_path, a_path, final_path, progress)
                v_path.unlink(missing_ok=True)
                a_path.unlink(missing_ok=True)
            elif DEFER_VIDEO_MERGE:
                return {
                    "path": str(final_path),
                    "fileName": final_path.name,
                    "extension": "mp4",
                    "size": v_path.stat().st_size + a_path.stat().st_size,
                    "title": (title or "Downloaded track")[:80],
                    "mergeVideo": str(v_path),
                    "mergeAudio": str(a_path),
                }
            else:
                _merge_streams(v_path, a_path, final_path, progress)
                v_path.unlink(missing_ok=True)
                a_path.unlink(missing_ok=True)

            if not final_path.is_file() or final_path.stat().st_size < 1024:
                final_path.unlink(missing_ok=True)
                raise ValueError("Video ve ses birleştirilemedi.")
            stage("join", final_path)

        size = final_path.stat().st_size
    except BaseException as error:
        for leftover in root.glob(f"{file_id}*"):
            leftover.unlink(missing_ok=True)
        if isinstance(error, (ValueError, KeyboardInterrupt, SystemExit)):
            raise
        if type(error).__name__ == "DownloadCancelled":
            raise
        raise _friendly_yt_error(error) from error

    if progress is not None:
        try:
            progress.onProgress(100)
        except Exception:
            pass

    return {
        "path": str(final_path),
        "fileName": final_path.name,
        "extension": "mp4",
        "size": size,
        "title": (title or "Downloaded track")[:80],
    }


def _download(
    target: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    default_search: str | None = None,
    audio_format: str = "aac",
    video_height: int = 0,
    search_query: str | None = None,
    allow_alternate: bool = True,
) -> dict[str, Any]:
    root = Path(music_directory).resolve()
    root.mkdir(parents=True, exist_ok=True)
    set_music_directory(str(root))
    file_id = uuid4().hex

    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL

    if video_height > 0:
        return _download_video(
            target=target,
            title=title,
            root=root,
            file_id=file_id,
            video_height=video_height,
            music_directory=music_directory,
            progress=progress,
            ydl_factory=ydl_factory,
            default_search=default_search,
            search_query=search_query,
            allow_alternate=allow_alternate,
        )

    output_template = str(root / f"{file_id}.%(ext)s")
    selector = FORMAT_SELECTORS.get(audio_format)
    if selector is None:
        raise ValueError("Unsupported download format")
    allowed_suffixes = FORMAT_SUFFIXES[audio_format]
    size_limit = MAX_AUDIO_BYTES

    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL

    options = {
        **_yt_base_options(music_directory),
        "format": selector,
        "outtmpl": output_template,
        "noplaylist": True,
        "max_filesize": size_limit,
        "retries": 3,
        "fragment_retries": 3,
        "socket_timeout": 20,
        "progress_hooks": [_progress_hook(progress)],
    }
    if default_search is not None:
        options["default_search"] = default_search

    try:
        attempt = 0
        used_fallback = False
        used_alternate = False
        # What to search with when the video itself is walled: the plain query
        # for a search download, otherwise the track title the caller passed.
        # Never `target`: in a search download it is already "ytsearch1:<query>"
        # and wrapping it again asks yt-dlp to search for that literal string.
        alternate_query = search_query if search_query is not None else title
        while True:
            try:
                info = info_cache.extract_and_process(
                    target, options, ydl_factory, refresh=attempt > 0
                )
                break
            except Exception as error:
                # YouTube now and then refuses one signed stream URL with a
                # 403; a fresh extraction gets a new URL that usually works.
                if _is_stream_refused(error) and attempt < STREAM_REFUSED_RETRIES:
                    info_cache.invalidate(target, options)
                    attempt += 1
                    for leftover in root.glob(f"{file_id}.*"):
                        leftover.unlink(missing_ok=True)
                    continue
                # The sign-in wall: the embedded player answers it, and a
                # download is far too expensive to give up on the first try.
                if not used_fallback and _is_sign_in_required(error):
                    used_fallback = True
                    attempt = 0
                    options = {**options, **_yt_base_options(music_directory, True)}
                    for leftover in root.glob(f"{file_id}.*"):
                        leftover.unlink(missing_ok=True)
                    continue
                # The age gate is answered by nothing but a session, so the
                # next road is the next upload of the same song.
                if not used_alternate and allow_alternate and _is_age_gated(error):
                    used_alternate = True
                    entry = _alternate_entry(
                        alternate_query, selector, music_directory, ydl_factory
                    )
                    video_id = str((entry or {}).get("id") or "")
                    if entry is None or not VIDEO_ID_RE.fullmatch(video_id):
                        raise
                    target = f"https://www.youtube.com/watch?v={video_id}"
                    attempt = 0
                    options.pop("default_search", None)
                    for leftover in root.glob(f"{file_id}.*"):
                        leftover.unlink(missing_ok=True)
                    continue
                raise

        # A search ("ytsearch1") answers a playlist; the downloaded file is
        # described on its entry, not on the wrapper.
        info = _first_entry(info) or {}
        path = _downloaded_path(info, root)
        if path.suffix.lower() not in allowed_suffixes or not path.is_file():
            # yt-dlp skips a file over max_filesize without raising; say so
            # instead of blaming the stream.
            if _expected_size(info) > size_limit:
                raise ValueError(TOO_LARGE_MESSAGE)
            raise ValueError("A compatible audio stream was not available")
        size = path.stat().st_size
        if size < 1024 or size > size_limit:
            raise ValueError("Downloaded file size is invalid")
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
    video_height: int = 0,
) -> dict[str, Any]:
    if not _is_youtube_url(url):
        raise ValueError("Only HTTPS YouTube URLs are supported")
    return _download(url, title, music_directory, progress, ydl_factory, audio_format=audio_format, video_height=video_height)


def download_from_cache_json(
    url: str,
    audio_format: str = "aac",
    music_directory: str = "",
) -> str:
    selector = FORMAT_SELECTORS.get(audio_format)
    if selector is None:
        return "false"
    options = {
        **_yt_base_options(music_directory),
        "format": selector,
        "noplaylist": True,
    }
    return "true" if info_cache.peek(url, options) else "false"


def download_audio_json(
    url: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
    video_height: int = 0,
) -> str:
    return json.dumps(
        download_audio(url, title, music_directory, progress, ydl_factory, audio_format, video_height),
        ensure_ascii=False,
    )


def download_instagram(
    url: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
    video_height: int = 0,
) -> dict[str, Any]:
    """Downloads a public Instagram post/reel. No YouTube-search fallback."""
    if not is_instagram_url(url):
        raise ValueError("Geçersiz Instagram bağlantısı.")
    return _download(
        url,
        title,
        music_directory,
        progress,
        ydl_factory,
        audio_format=audio_format,
        video_height=video_height,
        allow_alternate=False,
    )


def download_instagram_json(
    url: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
    video_height: int = 0,
) -> str:
    return json.dumps(
        download_instagram(url, title, music_directory, progress, ydl_factory, audio_format, video_height),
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
    video_height: int = 0,
) -> dict[str, Any]:
    cleaned = " ".join((query or "").split())[:200]
    if len(cleaned) < 2:
        raise ValueError("Search query is too short")
    target = _search_target(1, cleaned)
    search_fallback = "ytsearch1"
    if expected_duration > 0:
        factory = ydl_factory
        if factory is None:
            from yt_dlp import YoutubeDL

            factory = YoutubeDL
        matched = match_by_duration(cleaned, expected_duration, factory, music_directory)
        if matched:
            target = f"https://www.youtube.com/watch?v={matched}"
            # A duration match already names the video, so the search
            # fallback has nothing to add - and would turn that URL into a
            # "search query" the moment an age gate asks for another upload.
            search_fallback = None
    return _download(target, title, music_directory, progress, ydl_factory, search_fallback, audio_format, video_height, search_query=cleaned)


def download_search_json(
    query: str,
    title: str,
    music_directory: str,
    progress: Any = None,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    audio_format: str = "aac",
    expected_duration: int = 0,
    video_height: int = 0,
) -> str:
    return json.dumps(
        download_search(query, title, music_directory, progress, ydl_factory, audio_format, expected_duration, video_height),
        ensure_ascii=False,
    )


def search_youtube(
    query: str,
    limit: int = 10,
    podcast: bool = False,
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
        # A flat search lists unavailable videos as None; skipping them keeps
        # one dead row from taking the whole search down.
        if not isinstance(entry, dict):
            continue
        video_id = str(entry.get("id") or "")
        if not video_id:
            continue
        seconds = entry.get("duration")
        results.append(
            {
                "id": f"youtube-{video_id}",
                "title": str(entry.get("title") or "Unknown")[:200],
                "artist": str(entry.get("uploader") or entry.get("channel") or "YouTube")[:200],
                "album": "YouTube",
                "duration": int(seconds) if isinstance(seconds, (int, float)) and seconds > 0 else 0,
                "cover": str(entry.get("thumbnail") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"),
                "source": "youtube",
                "videoId": video_id,
                "externalUrl": f"https://www.youtube.com/watch?v={video_id}",
                # A podcast row keeps its videos out of the music lists.
                **({"podcast": True} if podcast else {}),
            }
        )
    return {"source": "mixed", "query": cleaned, "results": results}


def search_youtube_json(query: str, limit: int = 10, podcast: bool = False) -> str:
    return json.dumps(search_youtube(query, limit, podcast), ensure_ascii=False)


def instagram_link_json(
    url: str,
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
) -> str:
    """Metadata for one public Instagram post/reel, in the web route's shape."""
    if not is_instagram_url(url):
        return json.dumps({"error": "Geçersiz Instagram bağlantısı."}, ensure_ascii=False)
    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL
    options = {
        **_yt_base_options(),
        "noplaylist": True,
        "skip_download": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 15,
    }
    try:
        raw = info_cache.extract_info(url, options, ydl_factory)
        info = _first_entry(raw)
        if not info:
            return json.dumps({"error": "Instagram içeriği okunamadı."}, ensure_ascii=False)
        fields = {
            key: info.get(key)
            for key in (
                "id",
                "title",
                "track",
                "artist",
                "creator",
                "uploader",
                "channel",
                "duration",
                "thumbnail",
                "ext",
                "webpage_url",
            )
        }
        return json.dumps({"info": fields}, ensure_ascii=False)
    except Exception as error:
        return json.dumps({"error": str(error)[:500]}, ensure_ascii=False)


STREAM_MIME_TYPES = {"m4a": "audio/mp4", "mp4": "audio/mp4", "webm": "audio/webm", "opus": "audio/ogg"}
VIDEO_MIME_TYPES = {"mp4": "video/mp4", "webm": "video/webm"}


def video_stream_selector(height: int) -> str:
    """The picture of a video podcast, H.264 first: every phone decodes it.

    Plain https only. An HLS playlist cannot pass through the app's byte proxy.
    """
    cap = max(144, height)
    https = "[protocol=https]"
    return "/".join(
        (
            f"bv*[height<={cap}][vcodec^=avc1]{https}",
            f"b[height<={cap}][vcodec^=avc1]{https}",
            f"bv*[height<={cap}]{https}",
            f"b[height<={cap}]{https}",
            f"wv*{https}",
            f"w{https}",
        )
    )


def resolve_stream(
    source: str,
    value: str,
    audio_format: str = "aac",
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    expected_duration: int = 0,
    music_directory: str = "",
    video_height: int = 0,
    title: str = "",
    artist: str = "",
) -> dict[str, Any]:
    """Direct address for playing a hit without writing anything to Musics.

    A `video_height` above zero asks for the picture instead of the sound.
    `title`/`artist` are the row's own metadata: when the full query misses,
    the same title-only fallback the desktop resolver uses gets a turn.
    """
    selector = video_stream_selector(video_height) if video_height > 0 else FORMAT_SELECTORS.get(audio_format)
    if selector is None:
        raise ValueError("Unsupported stream format")
    default_search = None
    query = ""
    queries: list[str] = []
    if source == "youtube":
        target = f"https://www.youtube.com/watch?v={value}"
        if not _is_youtube_url(target):
            raise ValueError("Only HTTPS YouTube URLs are supported")
    elif source == "instagram":
        if not is_instagram_url(value):
            raise ValueError("Geçersiz Instagram bağlantısı.")
        target = value
    else:
        # Same matching as download_search, so a later download picks the same record.
        queries = _search_queries(value, title, artist)
        if not queries:
            raise ValueError("Search query is too short")
        query = queries[0]
        target = _search_target(1, query)
        default_search = "ytsearch1"

    if ydl_factory is None:
        from yt_dlp import YoutubeDL

        ydl_factory = YoutubeDL

    def open_info(target_value: str, query_value: str) -> Any:
        try:
            return info_cache.extract_info(target_value, options, ydl_factory)
        except Exception as error:
            # The sign-in wall: the very same video plays through the embedded
            # player, and the user is waiting for sound, not for an error.
            if not _is_sign_in_required(error):
                raise _friendly_yt_error(error) from error
            fallback_options = {**options, **_yt_base_options(music_directory, True)}
            try:
                return info_cache.extract_info(target_value, fallback_options, ydl_factory)
            except Exception as retry_error:
                # The age gate is answered by nothing but a session, so the next
                # road is the next upload of the same song. Instagram has no
                # such search road: private/deleted content stays an error.
                if source == "instagram":
                    raise _friendly_yt_error(retry_error) from retry_error
                alternate = _alternate_entry(query_value, selector, music_directory, ydl_factory)
                if alternate is None:
                    raise _friendly_yt_error(retry_error) from retry_error
                return alternate

    options = {
        **_yt_base_options(music_directory),
        "format": selector,
        "noplaylist": True,
        "skip_download": True,
        "socket_timeout": 20,
    }
    if default_search is not None:
        options["default_search"] = default_search

    info = None
    last_error: Exception | None = None
    if source in ("youtube", "instagram"):
        info = open_info(target, query)
    else:
        for candidate in queries:
            query = candidate
            target = _search_target(1, candidate)
            if expected_duration > 0:
                # Same pick as download_search, so a later download gets this video.
                matched = match_by_duration(candidate, expected_duration, ydl_factory, music_directory)
                if matched:
                    target = f"https://www.youtube.com/watch?v={matched}"
            try:
                candidate_info = open_info(target, candidate)
            except Exception as error:
                last_error = error
                continue
            if _first_entry(candidate_info):
                info = candidate_info
                break
        if info is None:
            if last_error is not None:
                raise last_error
            raise ValueError("No matching audio was found")

    info = _first_entry(info)
    if not info:
        raise ValueError("No matching audio was found")

    requested = info.get("requested_formats") or []
    chosen = requested[0] if requested else info
    url = chosen.get("url") or info.get("url")
    if not isinstance(url, str) or not url.startswith("https://"):
        raise ValueError("A compatible audio stream was not available")
    if source == "instagram" and not is_allowed_instagram_media_url(url):
        raise ValueError("Güvenli olmayan medya adresi.")
    ext = str(chosen.get("ext") or info.get("ext") or "").lower()
    headers = chosen.get("http_headers") or info.get("http_headers") or {}
    return {
        "url": url,
        "ext": ext,
        "mimeType": VIDEO_MIME_TYPES.get(ext, "video/mp4") if video_height > 0 else STREAM_MIME_TYPES.get(ext, "audio/mp4"),
        "headers": {str(key): str(item) for key, item in headers.items()},
        "videoId": str(info.get("id") or ""),
        "duration": int(info.get("duration") or 0),
        "acodec": str(chosen.get("acodec") or info.get("acodec") or ""),
        "abr": chosen.get("abr") or info.get("abr"),
        "asr": chosen.get("asr") or info.get("asr"),
    }


def resolve_stream_json(
    source: str,
    value: str,
    audio_format: str = "aac",
    expected_duration: int = 0,
    music_directory: str = "",
    video_height: int = 0,
    title: str = "",
    artist: str = "",
) -> str:
    return json.dumps(
        resolve_stream(
            source,
            value,
            audio_format,
            None,
            expected_duration,
            music_directory,
            video_height,
            title,
            artist,
        ),
        ensure_ascii=False,
    )


def probe_format(
    source: str,
    value: str,
    audio_format: str = "aac",
    ydl_factory: Callable[[dict[str, Any]], Any] | None = None,
    music_directory: str = "",
    expected_duration: int = 0,
) -> dict[str, Any] | None:
    """Codec badge: what the chosen format really arrives as (desktop `/api/format` contract).

    Same yt-dlp match as playback and download, so the badge shows what the
    user gets. `expected_duration` is the track's length: passing it keeps the
    badge on the same upload the player will pick. None when nothing matching
    the requested format is available.
    """
    stream = resolve_stream(source, value, audio_format, ydl_factory, expected_duration, music_directory)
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


def probe_format_json(
    source: str,
    value: str,
    audio_format: str = "aac",
    music_directory: str = "",
    expected_duration: int = 0,
) -> str:
    return json.dumps(
        probe_format(source, value, audio_format, None, music_directory, expected_duration),
        ensure_ascii=False,
    )
