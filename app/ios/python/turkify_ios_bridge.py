"""The iOS side of the shared downloader.

Android calls `turkify_downloader` straight from Java through Chaquopy. iOS
reaches the same module through the embedded CPython, and the one thing the
two platforms cannot share is the progress object: Chaquopy passes a Java
object, and PythonKit cannot hand a Swift closure across as a Python callable
without a lot of ceremony.

So the object is built here instead, in Python, where it is trivial. It writes
the percentage to a file the Swift side polls and watches for a second file to
learn that the user pressed cancel - the same two signals, carried by the
filesystem rather than by a live object.

Everything else is a thin pass-through: the downloader itself is the exact
file the Android build runs, so there is no second extractor to keep in step
with YouTube.
"""

from __future__ import annotations

import functools
import json
import os
from typing import Any

import turkify_downloader

# No Java muxer here: the downloader hands back picture and sound as two files
# and the Swift side joins them with AVFoundation.
turkify_downloader.DEFER_VIDEO_MERGE = True


class _FileProgress:
    """`onProgress`/`isCancelled`, backed by two files.

    `progress_path` is rewritten with the current percentage; the cancel file
    is `<progress_path>.cancel` and is created by the caller when the user
    presses stop.
    """

    def __init__(self, progress_path: str) -> None:
        self.progress_path = progress_path
        self.cancel_path = progress_path + ".cancel"

    def onProgress(self, percent: int) -> None:
        try:
            temp_path = self.progress_path + ".tmp"
            with open(temp_path, "w", encoding="utf-8") as handle:
                handle.write(str(int(percent)))
            os.replace(temp_path, self.progress_path)
        except OSError:
            # A progress write must never take the download down with it.
            pass

    def isCancelled(self) -> bool:
        return os.path.exists(self.cancel_path)


def _progress(progress_path: str) -> Any:
    return _FileProgress(progress_path) if progress_path else None


def _reporting_failures(function: Any) -> Any:
    """Hands an exception back as data.

    PythonKit's plain call traps on a Python exception, so a refused video or a
    dropped connection would take the whole app down.
    """

    @functools.wraps(function)
    def call(*args: Any, **kwargs: Any) -> Any:
        try:
            return function(*args, **kwargs)
        except Exception as error:
            return json.dumps({"bridgeError": str(error)}, ensure_ascii=False)

    return call


# --- the routes the Swift plugin calls -------------------------------------

@_reporting_failures
def download_audio(url: str, title: str, music_directory: str,
                   progress_path: str = "", audio_format: str = "aac",
                   video_height: int = 0) -> str:
    return turkify_downloader.download_audio_json(
        url, title, music_directory, _progress(progress_path), None, audio_format,
        video_height)


@_reporting_failures
def download_search(query: str, title: str, music_directory: str,
                    progress_path: str = "", audio_format: str = "aac",
                    expected_duration: int = 0, video_height: int = 0) -> str:
    return turkify_downloader.download_search_json(
        query, title, music_directory, _progress(progress_path), None,
        audio_format, expected_duration, video_height)


@_reporting_failures
def download_from_cache(url: str, audio_format: str = "aac", music_directory: str = "") -> str:
    return turkify_downloader.download_from_cache_json(url, audio_format, music_directory)


def wrapped_audio_twin(raw_json: str) -> str:
    import turkify_wrapped_twin

    return turkify_wrapped_twin.audio_twin_json(json.loads(raw_json or "{}"))


def search_youtube(query: str, limit: int = 10, podcast: bool = False) -> str:
    return turkify_downloader.search_youtube_json(query, limit, podcast)


@_reporting_failures
def instagram_info(url: str, music_directory: str = "") -> str:
    return turkify_downloader.instagram_info_json(url, music_directory)


@_reporting_failures
def probe_format(source: str, value: str, audio_format: str = "aac",
                 music_directory: str = "", expected_duration: int = 0) -> str:
    return turkify_downloader.probe_format_json(
        source, value, audio_format, music_directory, expected_duration)


@_reporting_failures
def resolve_stream(source: str, value: str, audio_format: str = "aac",
                   expected_duration: int = 0, music_directory: str = "",
                   video_height: int = 0) -> str:
    try:
        return turkify_downloader.resolve_stream_json(
            source, value, audio_format, expected_duration, music_directory, video_height)
    except Exception as error:
        if not video_height:
            raise
        # A missing picture must not take the playing sound down with it.
        return json.dumps({"url": "", "error": str(error)}, ensure_ascii=False)


def set_music_directory(music_directory: str) -> None:
    """Tells the downloader where `cookies.txt` lives, before any download runs."""
    turkify_downloader.set_music_directory(music_directory)


@_reporting_failures
def spotify_playlist(url: str) -> str:
    import turkify_playlists

    return turkify_playlists.spotify_playlist_json(url)


@_reporting_failures
def youtube_playlist(url: str, podcast: bool = False) -> str:
    import turkify_playlists

    return turkify_playlists.youtube_playlist_json(url, podcast)


@_reporting_failures
def spotify_similar(artist: str, title: str, limit: int = 12) -> str:
    import turkify_spotify

    return turkify_spotify.similar_json(artist, title, limit)

