import contextlib
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock


PYTHON_SOURCE = Path(__file__).parents[2] / "main" / "python"
sys.path.insert(0, str(PYTHON_SOURCE))

import turkify_downloader


class FakeYoutubeDL:
    last_options = None
    extension = "m4a"

    def __init__(self, options):
        FakeYoutubeDL.last_options = options

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False

    def extract_info(self, url, download):
        if not download:
            return {
                "entries": [
                    {
                        "id": "video-2",
                        "title": "Result Song",
                        "uploader": "Result Artist",
                        "duration": 184,
                        "thumbnail": "https://img.example/cover.jpg",
                    }
                ]
            }
        output = Path(FakeYoutubeDL.last_options["outtmpl"].replace("%(ext)s", self.extension))
        output.write_bytes(b"m" * 2048)
        return {"id": "video-1", "ext": self.extension, "requested_downloads": [{"filepath": str(output)}]}


class FakeOpusYoutubeDL(FakeYoutubeDL):
    extension = "webm"


class FakeSearchYoutubeDL(FakeYoutubeDL):
    """A `ytsearch1` download: yt-dlp wraps the video in a playlist result."""

    def extract_info(self, url, download):
        video = super().extract_info(url, download)
        return {"_type": "playlist", "id": url, "entries": [video]}


class FakeWrongContainerYoutubeDL(FakeSearchYoutubeDL):
    extension = "mp4"


class FakeBrokenMidDownloadYoutubeDL(FakeYoutubeDL):
    """A 403 halfway: yt-dlp has written a .part file and raises."""

    def extract_info(self, url, download):
        part = Path(FakeYoutubeDL.last_options["outtmpl"].replace("%(ext)s", "webm.part"))
        part.write_bytes(b"p" * 4096)
        raise RuntimeError("ERROR: unable to download video data: HTTP Error 403: Forbidden")


class FakeTooLargeYoutubeDL(FakeYoutubeDL):
    """yt-dlp over max_filesize: no file written, no exception, size announced."""

    def extract_info(self, url, download):
        return {"id": "video-9", "ext": "webm", "filesize_approx": 121 * 1024 * 1024}


class FakeProbeYoutubeDL(FakeYoutubeDL):
    stream = {"url": "https://media.example/a", "ext": "webm", "acodec": "opus", "abr": 131.44, "asr": 48000}
    last_url = None

    def extract_info(self, url, download):
        FakeProbeYoutubeDL.last_url = url
        return {"_type": "playlist", "entries": [{"id": "video-3", "duration": 200, "requested_formats": [dict(self.stream)]}]}


class FakeDurationSearchYoutubeDL(FakeYoutubeDL):
    """Top hit is the 263 s music video; the 200 s upload is third."""

    urls = []

    def extract_info(self, url, download):
        FakeDurationSearchYoutubeDL.urls.append(url)
        if url.startswith("ytsearch5:"):
            return {"_type": "playlist", "entries": [
                {"id": "officialvid", "duration": 263},
                {"id": "audio000001", "duration": 204},
                {"id": "lyrics00001", "duration": 200},
            ]}
        if not download:
            return {"id": url[-11:], "duration": 200, "requested_formats": [
                {"url": "https://media.example/a", "ext": "m4a", "acodec": "mp4a.40.2", "abr": 129, "asr": 44100},
            ]}
        return super().extract_info(url, download)


class FakeRecordingYoutubeDL(FakeYoutubeDL):
    last_url = None

    def extract_info(self, url, download):
        FakeRecordingYoutubeDL.last_url = url
        return super().extract_info(url, download)


class FakeTwoStreamYoutubeDL(FakeYoutubeDL):
    """A DASH video: the first call is the picture, the second the sound."""

    options_seen = []
    skip_sound = False

    def __init__(self, options):
        super().__init__(options)
        FakeTwoStreamYoutubeDL.options_seen.append(options)

    def extract_info(self, url, download):
        template = self.last_options["outtmpl"]
        is_picture = "_v." in template
        output = Path(template.replace("%(ext)s", "mp4" if is_picture else "m4a"))
        info = {
            "id": "abcdefghijk",
            "ext": output.suffix[1:],
            "acodec": "none" if is_picture else "mp4a.40.2",
            "requested_downloads": [{"filepath": str(output), "filesize": 5 * 1024 * 1024 * 1024}],
        }
        if is_picture or not self.skip_sound:
            output.write_bytes(b"m" * 4096)
        return info


@contextlib.contextmanager
def fake_java_muxer(mux):
    """Stands in for the `com.cany38.turkify` package Chaquopy imports from Java."""
    leaf = types.ModuleType("com.cany38.turkify")
    leaf.TurkifyMediaMuxer = types.SimpleNamespace(mux=mux)
    modules = {"com": types.ModuleType("com"), "com.cany38": types.ModuleType("com.cany38"), "com.cany38.turkify": leaf}
    for module in modules.values():
        module.__path__ = []
    with mock.patch.dict(sys.modules, modules):
        yield


def write_muxed_file(video, audio, output, progress):
    Path(output).write_bytes(b"v" * 8192)


class DownloaderTest(unittest.TestCase):
    def test_download_json_exposes_mapping_fields_to_java_bridge(self):
        serializer = getattr(turkify_downloader, "download_audio_json", None)
        self.assertIsNotNone(serializer, "Downloader needs a JSON bridge result")

        with tempfile.TemporaryDirectory() as directory:
            result = json.loads(
                serializer(
                    "https://www.youtube.com/watch?v=video-1",
                    "Merry-Go-Round of Life / Joe Hisaishi",
                    directory,
                    ydl_factory=FakeYoutubeDL,
                )
            )

        self.assertRegex(result["fileName"], r"^[a-f0-9]{32}\.m4a$")
        self.assertEqual("Merry-Go-Round of Life / Joe Hisaishi", result["title"])

    def test_download_is_bounded_to_m4a_inside_music_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            result = turkify_downloader.download_audio(
                "https://www.youtube.com/watch?v=video-1",
                "My Song",
                directory,
                ydl_factory=FakeYoutubeDL,
            )

            self.assertEqual("m4a", result["extension"])
            self.assertTrue(Path(result["path"]).is_relative_to(Path(directory)))
            self.assertEqual("bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]", FakeYoutubeDL.last_options["format"])
            self.assertTrue(FakeYoutubeDL.last_options["noplaylist"])
            self.assertEqual(80 * 1024 * 1024, FakeYoutubeDL.last_options["max_filesize"])

    def test_spotify_metadata_is_matched_with_a_bounded_youtube_search(self):
        with tempfile.TemporaryDirectory() as directory:
            turkify_downloader.download_search(
                "My Song My Artist",
                "My Song",
                directory,
                ydl_factory=FakeYoutubeDL,
            )

            self.assertEqual("ytsearch1", FakeYoutubeDL.last_options["default_search"])

    def test_opus_downloads_native_webm_streams(self):
        with tempfile.TemporaryDirectory() as directory:
            result = turkify_downloader.download_audio(
                "https://www.youtube.com/watch?v=video-1",
                "My Song",
                directory,
                ydl_factory=FakeOpusYoutubeDL,
                audio_format="opus",
            )

            self.assertEqual("webm", result["extension"])
            self.assertEqual("bestaudio[ext=webm]/bestaudio[acodec^=opus]", FakeYoutubeDL.last_options["format"])

    def test_unknown_format_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                turkify_downloader.download_audio(
                    "https://www.youtube.com/watch?v=video-1",
                    "My Song",
                    directory,
                    ydl_factory=FakeYoutubeDL,
                    audio_format="flac",
                )

    def test_search_download_finds_the_file_inside_the_search_result(self):
        with tempfile.TemporaryDirectory() as directory:
            for audio_format, factory, extension in (
                ("aac", FakeSearchYoutubeDL, "m4a"),
                ("opus", type("FakeOpusSearch", (FakeSearchYoutubeDL,), {"extension": "webm"}), "webm"),
            ):
                result = turkify_downloader.download_search(
                    "My Song My Artist", "My Song", directory, ydl_factory=factory, audio_format=audio_format
                )
                self.assertEqual(extension, result["extension"])
                self.assertTrue(Path(result["path"]).is_file())

    def test_incompatible_download_leaves_no_file_behind(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                turkify_downloader.download_search(
                    "My Song My Artist", "My Song", directory, ydl_factory=FakeWrongContainerYoutubeDL
                )
            self.assertEqual([], list(Path(directory).iterdir()))

    def test_duration_pick_follows_the_desktop_rule(self):
        candidates = [("officialvid", 263), ("audio000001", 204), ("lyrics00001", 200)]
        self.assertEqual("lyrics00001", turkify_downloader.pick_by_duration(candidates, 200))
        self.assertEqual("officialvid", turkify_downloader.pick_by_duration(candidates, 262))
        self.assertEqual("audio000001", turkify_downloader.pick_by_duration(candidates, 230))
        self.assertEqual("officialvid", turkify_downloader.pick_by_duration(candidates, 0))
        self.assertEqual("officialvid", turkify_downloader.pick_by_duration([("officialvid", None), ("lyrics00001", None)], 200))
        self.assertIsNone(turkify_downloader.pick_by_duration([], 200))

    def test_playback_and_download_use_the_right_length_upload(self):
        FakeDurationSearchYoutubeDL.urls = []
        stream = turkify_downloader.resolve_stream(
            "spotify", "Blinding Lights The Weeknd", "aac", ydl_factory=FakeDurationSearchYoutubeDL, expected_duration=200
        )
        self.assertEqual("lyrics00001", stream["videoId"])
        self.assertEqual("https://www.youtube.com/watch?v=lyrics00001", FakeDurationSearchYoutubeDL.urls[-1])

        FakeDurationSearchYoutubeDL.urls = []
        with tempfile.TemporaryDirectory() as directory:
            turkify_downloader.download_search(
                "Blinding Lights The Weeknd", "Blinding Lights", directory,
                ydl_factory=FakeDurationSearchYoutubeDL, expected_duration=200,
            )
        self.assertEqual("https://www.youtube.com/watch?v=lyrics00001", FakeDurationSearchYoutubeDL.urls[-1])

    def test_a_video_height_asks_for_the_picture(self):
        selector = turkify_downloader.video_stream_selector(480)
        self.assertTrue(selector.startswith("bv*[height<=480][vcodec^=avc1][protocol=https]/"))
        self.assertEqual(144, int(turkify_downloader.video_stream_selector(10).split("height<=")[1].split("]")[0]))

    def test_titles_with_a_colon_are_searched_not_opened_as_urls(self):
        query = "Mozart: Requiem - Lacrimosa Wolfgang Amadeus Mozart"
        with tempfile.TemporaryDirectory() as directory:
            turkify_downloader.download_search(query, "Lacrimosa", directory, ydl_factory=FakeRecordingYoutubeDL)
        self.assertEqual(f"ytsearch1:{query}", FakeRecordingYoutubeDL.last_url)

        turkify_downloader.search_youtube("Mozart: Requiem", ydl_factory=FakeRecordingYoutubeDL)
        self.assertEqual("ytsearch10:Mozart: Requiem", FakeRecordingYoutubeDL.last_url)

        turkify_downloader.probe_format("spotify", query, "opus", ydl_factory=FakeProbeYoutubeDL)
        self.assertEqual(f"ytsearch1:{query}", FakeProbeYoutubeDL.last_url)

    def test_download_failing_midway_leaves_no_file_behind(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError) as raised:
                turkify_downloader.download_audio(
                    "https://www.youtube.com/watch?v=video-1",
                    "My Song",
                    directory,
                    ydl_factory=FakeBrokenMidDownloadYoutubeDL,
                    audio_format="opus",
                )
            self.assertIn("YouTube", str(raised.exception))
            self.assertEqual([], list(Path(directory).iterdir()))

    def test_refused_stream_is_extracted_again_and_downloads(self):
        class FakeRefusedOnceYoutubeDL(FakeYoutubeDL):
            calls = 0

            def extract_info(self, url, download):
                FakeRefusedOnceYoutubeDL.calls += 1
                if FakeRefusedOnceYoutubeDL.calls == 1:
                    part = Path(FakeYoutubeDL.last_options["outtmpl"].replace("%(ext)s", "m4a.part"))
                    part.write_bytes(b"p" * 4096)
                    raise RuntimeError("ERROR: unable to download video data: HTTP Error 403: Forbidden")
                return super().extract_info(url, download)

        with tempfile.TemporaryDirectory() as directory:
            result = turkify_downloader.download_audio(
                "https://www.youtube.com/watch?v=video-1", "My Song", directory, ydl_factory=FakeRefusedOnceYoutubeDL
            )
            self.assertEqual(2, FakeRefusedOnceYoutubeDL.calls)
            self.assertEqual([result["fileName"]], [path.name for path in Path(directory).iterdir()])

    def test_refused_stream_gives_up_after_the_retries(self):
        class FakeAlwaysRefusedYoutubeDL(FakeYoutubeDL):
            calls = 0

            def extract_info(self, url, download):
                FakeAlwaysRefusedYoutubeDL.calls += 1
                raise RuntimeError("ERROR: unable to download video data: HTTP Error 403: Forbidden")

        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError) as raised:
                turkify_downloader.download_audio(
                    "https://www.youtube.com/watch?v=video-1", "My Song", directory, ydl_factory=FakeAlwaysRefusedYoutubeDL
                )
            self.assertEqual(1 + turkify_downloader.STREAM_REFUSED_RETRIES, FakeAlwaysRefusedYoutubeDL.calls)
            self.assertIn("erişimi reddetti", str(raised.exception))

    def test_bot_check_falls_back_once_to_embedded_client(self):
        class FakeBotOnlyYoutubeDL(FakeYoutubeDL):
            calls = 0

            def extract_info(self, url, download):
                FakeBotOnlyYoutubeDL.calls += 1
                raise RuntimeError("ERROR: [youtube] abc: Sign in to confirm you're not a bot")

        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                turkify_downloader.download_audio(
                    "https://www.youtube.com/watch?v=video-1", "My Song", directory, ydl_factory=FakeBotOnlyYoutubeDL
                )
            self.assertEqual(2, FakeBotOnlyYoutubeDL.calls)

    def test_bot_check_is_reported_as_network_block(self):
        class FakeBotBlockYoutubeDL(FakeYoutubeDL):
            def extract_info(self, url, download):
                raise RuntimeError(
                    "ERROR: [youtube] -yntg8d8diA: Sign in to confirm you're not a bot. "
                    "Use --cookies-from-browser or --cookies for the authentication."
                )

        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError) as raised:
                turkify_downloader.download_audio(
                    "https://www.youtube.com/watch?v=-yntg8d8diA",
                    "My Song",
                    directory,
                    ydl_factory=FakeBotBlockYoutubeDL,
                )
            self.assertIn("engelledi", str(raised.exception))

        with self.assertRaises(ValueError) as raised:
            turkify_downloader.resolve_stream(
                "youtube", "-yntg8d8diA", "aac", ydl_factory=FakeBotBlockYoutubeDL
            )
        self.assertIn("engelledi", str(raised.exception))

    def test_yt_dlp_leaves_client_choice_to_yt_dlp(self):
        with tempfile.TemporaryDirectory() as directory:
            turkify_downloader.download_audio(
                "https://www.youtube.com/watch?v=video-1",
                "My Song",
                directory,
                ydl_factory=FakeYoutubeDL,
            )
        clients = FakeYoutubeDL.last_options.get("extractor_args", {}).get("youtube", {}).get("player_client", [])
        self.assertEqual(["default"], clients)

    def test_oversized_video_reports_the_size_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError) as raised:
                turkify_downloader.download_audio(
                    "https://www.youtube.com/watch?v=video-9",
                    "The Best of Mozart",
                    directory,
                    ydl_factory=FakeTooLargeYoutubeDL,
                    audio_format="opus",
                )
            self.assertIn("80 MB", str(raised.exception))

    def download_two_stream_video(self, directory):
        FakeTwoStreamYoutubeDL.options_seen = []
        return turkify_downloader.download_audio(
            "https://www.youtube.com/watch?v=abcdefghijk",
            "Long Episode",
            directory,
            ydl_factory=FakeTwoStreamYoutubeDL,
            video_height=720,
        )

    def test_video_sound_is_not_held_to_the_song_cap(self):
        with tempfile.TemporaryDirectory() as directory, fake_java_muxer(write_muxed_file):
            result = self.download_two_stream_video(directory)

            self.assertEqual(
                [turkify_downloader.MAX_VIDEO_BYTES] * 2,
                [options["max_filesize"] for options in FakeTwoStreamYoutubeDL.options_seen],
            )
            self.assertEqual([result["fileName"]], [item.name for item in Path(directory).iterdir()])
            self.assertTrue(result["fileName"].endswith(".mp4"))

    def test_a_muxer_failure_shows_its_reason_and_leaves_nothing(self):
        def refuse(video, audio, output, progress):
            raise RuntimeError("java.io.IOException: İz bulunamadı\n\tat com.cany38.turkify.TurkifyMediaMuxer.mux")

        with tempfile.TemporaryDirectory() as directory, fake_java_muxer(refuse):
            with self.assertRaises(ValueError) as raised:
                self.download_two_stream_video(directory)

            self.assertEqual("Video ve ses birleştirilemedi: java.io.IOException: İz bulunamadı", str(raised.exception))
            self.assertEqual([], list(Path(directory).iterdir()))

    def test_ios_gets_both_files_back_to_join_itself(self):
        with mock.patch.object(turkify_downloader, "DEFER_VIDEO_MERGE", True):
            with tempfile.TemporaryDirectory() as directory:
                result = self.download_two_stream_video(directory)

                self.assertTrue(Path(result["mergeVideo"]).is_file())
                self.assertTrue(Path(result["mergeAudio"]).is_file())
                self.assertEqual(8192, result["size"])
                self.assertFalse(Path(result["path"]).exists())

    def test_a_stream_over_the_video_cap_says_so(self):
        FakeTwoStreamYoutubeDL.skip_sound = True
        self.addCleanup(setattr, FakeTwoStreamYoutubeDL, "skip_sound", False)

        with tempfile.TemporaryDirectory() as directory, fake_java_muxer(write_muxed_file):
            with self.assertRaises(ValueError) as raised:
                self.download_two_stream_video(directory)

            self.assertIn("4096 MB", str(raised.exception))
            self.assertEqual([], list(Path(directory).iterdir()))

    def test_format_probe_reports_the_matching_codec_only(self):
        opus = turkify_downloader.probe_format("spotify", "My Song My Artist", "opus", ydl_factory=FakeProbeYoutubeDL)
        aac = turkify_downloader.probe_format("spotify", "My Song My Artist", "aac", ydl_factory=FakeProbeYoutubeDL)

        self.assertEqual({"codec": "opus", "bitrate": 131, "ext": "webm", "sampleRate": 48000}, opus)
        self.assertIsNone(aac)

    def test_keyless_search_returns_the_existing_web_contract(self):
        response = turkify_downloader.search_youtube("Result Song", ydl_factory=FakeYoutubeDL)

        self.assertEqual("mixed", response["source"])
        self.assertEqual("youtube-video-2", response["results"][0]["id"])
        self.assertEqual("video-2", response["results"][0]["videoId"])
        self.assertEqual(184, response["results"][0]["duration"])

    def test_podcast_search_tags_every_result(self):
        response = turkify_downloader.search_youtube("Long Episode", podcast=True, ydl_factory=FakeYoutubeDL)

        self.assertTrue(response["results"])
        self.assertTrue(all(track.get("podcast") is True for track in response["results"]))

    def test_music_search_has_no_podcast_tag(self):
        response = turkify_downloader.search_youtube("Result Song", ydl_factory=FakeYoutubeDL)

        self.assertNotIn("podcast", response["results"][0])


if __name__ == "__main__":
    unittest.main()
