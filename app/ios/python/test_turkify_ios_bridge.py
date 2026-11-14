"""Unit tests for the iOS Python bridge (turkify_ios_bridge.py) and its
interaction with turkify_downloader.py and turkify_mp4.py."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import turkify_downloader
import turkify_ios_bridge


class TurkifyIosBridgeTest(unittest.TestCase):
    def test_defer_video_merge_is_enabled_on_import(self) -> None:
        self.assertTrue(turkify_downloader.DEFER_VIDEO_MERGE)

    def test_file_progress_writes_percent_atomically_and_detects_cancel(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            progress_path = os.path.join(tmp, "dl-123.progress")
            progress = turkify_ios_bridge._progress(progress_path)
            self.assertIsNotNone(progress)
            self.assertFalse(progress.isCancelled())

            progress.onProgress(42)
            self.assertEqual("42", Path(progress_path).read_text(encoding="utf-8"))

            cancel_path = Path(progress_path + ".cancel")
            cancel_path.write_text("", encoding="utf-8")
            self.assertTrue(progress.isCancelled())

    def test_reporting_failures_catches_exceptions_as_bridge_error_json(self) -> None:
        raw = turkify_ios_bridge.download_audio(
            "https://example.com/not-youtube", "Bad", "/tmp", "", "aac", 0
        )
        parsed = json.loads(raw)
        self.assertIn("bridgeError", parsed)
        self.assertTrue(len(parsed["bridgeError"]) > 0)

    def test_probe_format_forwards_expected_duration(self) -> None:
        with mock.patch.object(
            turkify_downloader,
            "probe_format_json",
            return_value='{"codec":"AAC","container":"M4A","kbps":128}',
        ) as mocked:
            res = turkify_ios_bridge.probe_format(
                "spotify", "Tarkan Kuzu Kuzu", "aac", "/tmp/musics", 234
            )
            mocked.assert_called_once_with(
                "spotify", "Tarkan Kuzu Kuzu", "aac", "/tmp/musics", 234
            )
            self.assertEqual("AAC", json.loads(res)["codec"])

    def test_resolve_stream_video_fallback_returns_empty_url_instead_of_throwing(self) -> None:
        with mock.patch.object(
            turkify_downloader,
            "resolve_stream_json",
            side_effect=ValueError("Video akışı bulunamadı"),
        ):
            # Audio-only failure still returns bridgeError
            audio_res = json.loads(
                turkify_ios_bridge.resolve_stream("youtube", "dQw4w9WgXcQ", "aac", 0, "", 0)
            )
            self.assertIn("bridgeError", audio_res)

            # Video stream failure returns {"url": "", "error": ...} so audio keeps playing
            video_res = json.loads(
                turkify_ios_bridge.resolve_stream("youtube", "dQw4w9WgXcQ", "aac", 0, "", 720)
            )
            self.assertEqual("", video_res.get("url"))
            self.assertIn("Video akışı bulunamadı", video_res.get("error", ""))


if __name__ == "__main__":
    unittest.main()
