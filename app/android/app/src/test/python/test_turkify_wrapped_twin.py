import sys
import unittest
import urllib.parse
from pathlib import Path

PYTHON_SOURCE = Path(__file__).parents[2] / "main" / "python"
sys.path.insert(0, str(PYTHON_SOURCE))

import turkify_wrapped_twin as twin


MBIDS = {
    "Rick Astley": "db92a151-1ac2-438b-bc43-b82e149ddd50",
    "Niche Artist": "11111111-1111-1111-1111-111111111111",
}


class FakeFetch:
    def __init__(self, fail_daily=False):
        self.fail_daily = fail_daily
        self.urls = []

    def __call__(self, url):
        self.urls.append(url)
        if "musicbrainz.org" in url:
            decoded = urllib.parse.unquote_plus(url)
            for name, mbid in MBIDS.items():
                if name in decoded:
                    return 200, {"artists": [{"id": mbid, "name": name}]}
            return 200, {"artists": []}
        if "/listeners" in url:
            is_rick = "db92a151-1ac2-438b-bc43-b82e149ddd50" in url
            if "range=year" in url and is_rick:
                return 200, {"listeners": [
                    {"user_name": "real-twin", "listen_count": 120},
                    {"user_name": "scrobble-farm", "listen_count": 99_999},
                ]}
            return 200, {"listeners": [{"user_name": "real-twin", "listen_count": 130}]}
        if "/artists" in url:
            return 200, {"artists": [
                {"artist_name": "Rick Astley", "listen_count": 100},
                {"artist_name": "Niche Artist", "listen_count": 4},
            ]}
        if "/daily-activity" in url:
            if self.fail_daily:
                return 200, {"daily_activity": {}}
            return 200, {"daily_activity": {
                "Monday": [{"hour": 22, "listen_count": 10}, {"hour": 23, "listen_count": 9}],
                "Tuesday": [{"hour": 0, "listen_count": 8}],
            }}
        if "/recordings" in url:
            return 200, {"recordings": [
                {"track_name": "Owned Song", "artist_name": "Rick Astley"},
                {"track_name": "Gift Song", "artist_name": "Other Artist", "release_name": "Album"},
            ]}
        return 200, {}


def city_stats(_artist):
    return {
        "monthlyListeners": 1000,
        "topCities": {"items": [{"city": "Berlin", "country": "Germany", "region": "Berlin", "numberOfListeners": 100}]},
    }


class WrappedTwinTest(unittest.TestCase):
    def test_real_intersection_produces_only_real_fields(self):
        result = twin.audio_twin({
            "year": 2026,
            "topArtists": [
                {"name": "Rick Astley", "playCount": 100, "totalSeconds": 18000},
                {"name": "Niche Artist", "playCount": 2, "totalSeconds": 360},
            ],
            "ownedTrackKeys": [twin._owned_key("Owned Song", "Rick Astley")],
            "userPeakHour": 22,
        }, fetch_json=FakeFetch(), city_stats=city_stats)
        self.assertTrue(result["available"])
        self.assertEqual(["Rick Astley", "Niche Artist"], result["sharedArtists"])
        self.assertEqual({"start": 22, "end": 1}, result["peakHours"])
        self.assertEqual("Gift Song", result["gift"]["track_name"])
        self.assertEqual("Berlin", result["city"]["city"])
        self.assertNotIn("real-twin", str(result))
        self.assertNotIn("age", result)
        self.assertNotIn("zodiac", result)

    def test_empty_daily_activity_never_fabricates_an_hour(self):
        result = twin.audio_twin({
            "year": 2026,
            "topArtists": [{"name": "Rick Astley", "playCount": 100, "totalSeconds": 18000}],
            "ownedTrackKeys": [],
        }, fetch_json=FakeFetch(fail_daily=True), city_stats=lambda _artist: None)
        self.assertTrue(result["available"])
        self.assertIsNone(result["peakHours"])
        self.assertIsNone(result["city"])

    def test_no_listeners_means_no_slide(self):
        def empty_fetch(url):
            return 200, {"artists": [], "listeners": []}

        result = twin.audio_twin({
            "year": 2026,
            "topArtists": [{"name": "Rick Astley", "playCount": 100, "totalSeconds": 18000}],
            "ownedTrackKeys": [],
        }, fetch_json=empty_fetch, city_stats=lambda _artist: None)
        self.assertEqual({"available": False}, result)


if __name__ == "__main__":
    unittest.main()
