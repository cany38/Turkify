import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PYTHON_SOURCE = Path(__file__).parents[2] / "main" / "python"
sys.path.insert(0, str(PYTHON_SOURCE))

import turkify_downloader
import turkify_info_cache


class ProcessStreams:
    extract_calls = 0
    process_calls = []

    def __init__(self, options):
        self.options = options

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False

    def extract_info(self, url, download):
        if download:
            raise AssertionError("cached info must use process_ie_result, not another extraction")
        type(self).extract_calls += 1
        return {"id": "abcdefghijk", "acodec": "none", "formats": []}

    def process_ie_result(self, info, download):
        type(self).process_calls.append(self.options["outtmpl"])
        extension = "mp4" if "_v." in self.options["outtmpl"] else "m4a"
        output = Path(self.options["outtmpl"].replace("%(ext)s", extension))
        output.write_bytes(b"m" * 4096)
        return {
            "id": "abcdefghijk",
            "ext": extension,
            "acodec": "none",
            "requested_downloads": [{"filepath": str(output)}],
        }


class FailOnceProcessStreams(ProcessStreams):
    failed = False

    def process_ie_result(self, info, download):
        if not type(self).failed:
            type(self).failed = True
            raise RuntimeError("ERROR: unable to download video data: HTTP Error 403: Forbidden")
        return super().process_ie_result(info, download)


class CountingStream:
    extract_calls = 0

    def __init__(self, options):
        self.options = options

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False

    def extract_info(self, url, download):
        type(self).extract_calls += 1
        return {
            "id": "abcdefghijk",
            "duration": 200,
            "requested_formats": [{
                "url": "https://media.example/a",
                "ext": "m4a",
                "acodec": "mp4a.40.2",
                "abr": 129,
                "asr": 44100,
            }],
        }


class InfoCacheTest(unittest.TestCase):
    def setUp(self):
        turkify_info_cache.reset_cache()
        ProcessStreams.extract_calls = 0
        ProcessStreams.process_calls = []
        FailOnceProcessStreams.failed = False
        CountingStream.extract_calls = 0

    def tearDown(self):
        turkify_info_cache.reset_cache()

    def test_one_extraction_feeds_parallel_video_and_audio(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            turkify_downloader, "DEFER_VIDEO_MERGE", True
        ):
            result = turkify_downloader._download_video(
                "https://www.youtube.com/watch?v=abcdefghijk",
                "Song",
                Path(directory),
                "video",
                480,
                "",
                ydl_factory=ProcessStreams,
            )
            self.assertTrue(Path(result["mergeVideo"]).is_file())
            self.assertTrue(Path(result["mergeAudio"]).is_file())
            self.assertEqual(1, ProcessStreams.extract_calls)
            self.assertEqual(2, len(ProcessStreams.process_calls))

    def test_playback_and_badge_share_the_same_extraction(self):
        stream = turkify_downloader.resolve_stream(
            "youtube", "abcdefghijk", "aac", ydl_factory=CountingStream
        )
        badge = turkify_downloader.probe_format(
            "youtube", "abcdefghijk", "aac", ydl_factory=CountingStream
        )
        self.assertEqual("abcdefghijk", stream["videoId"])
        self.assertEqual("mp4a.40.2", badge["codec"])
        self.assertEqual(1, CountingStream.extract_calls)

    def test_403_invalidates_and_performs_one_fresh_extraction(self):
        with tempfile.TemporaryDirectory() as directory:
            result = turkify_downloader.download_audio(
                "https://www.youtube.com/watch?v=abcdefghijk",
                "Song",
                directory,
                ydl_factory=FailOnceProcessStreams,
            )
            self.assertTrue(Path(result["path"]).is_file())
            self.assertEqual(2, FailOnceProcessStreams.extract_calls)


if __name__ == "__main__":
    unittest.main()
