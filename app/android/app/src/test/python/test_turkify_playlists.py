import json
import sys
import unittest
from pathlib import Path


PYTHON_SOURCE = Path(__file__).parents[2] / "main" / "python"
sys.path.insert(0, str(PYTHON_SOURCE))

import turkify_playlists


def embed_page(track_list, name="My List"):
    data = {
        "props": {
            "pageProps": {
                "state": {
                    "data": {
                        "entity": {
                            "name": name,
                            "coverArt": {
                                "sources": [
                                    {"url": "https://img/small", "width": 300, "height": 300},
                                    {"url": "https://img/big", "width": 640, "height": 640},
                                ]
                            },
                            "trackList": track_list,
                        }
                    }
                }
            }
        }
    }
    return '<html><script id="__NEXT_DATA__" type="application/json">%s</script></html>' % json.dumps(data)


def embed_track(track_id, title="Song", subtitle="A,\xa0B", duration=157800):
    return {
        "uri": f"spotify:track:{track_id}",
        "title": title,
        "subtitle": subtitle,
        "duration": duration,
        "entityType": "track",
    }


class FakeSpotify:
    def __init__(self, page, track_status=200):
        self.page = page
        self.track_status = track_status
        self.track_calls = []

    def __call__(self, url, headers, data):
        if "/embed/playlist/" in url:
            return self.page
        if url.endswith("/api/token"):
            return 200, json.dumps({"access_token": "token"})
        if "/v1/tracks/" in url:
            self.track_calls.append(url)
            track_id = url.rsplit("/", 1)[1]
            body = {"album": {"name": f"Album {track_id}", "images": [{"url": f"https://cover/{track_id}", "width": 640, "height": 640}]}}
            return self.track_status, json.dumps(body)
        raise AssertionError(url)


class FakePlaylistYoutubeDL:
    info = None
    error = None
    last_url = None

    def __init__(self, options):
        self.options = options

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False

    def extract_info(self, url, download):
        FakePlaylistYoutubeDL.last_url = url
        if FakePlaylistYoutubeDL.error:
            raise FakePlaylistYoutubeDL.error
        return FakePlaylistYoutubeDL.info


class SpotifyPlaylistTest(unittest.TestCase):
    def test_extracts_id_from_share_links(self):
        self.assertEqual("5DXg50BWczin", turkify_playlists.extract_spotify_playlist_id("https://open.spotify.com/playlist/5DXg50BWczin?si=abc"))
        self.assertEqual("5DXg50BWczin", turkify_playlists.extract_spotify_playlist_id("spotify:playlist:5DXg50BWczin"))
        self.assertIsNone(turkify_playlists.extract_spotify_playlist_id("https://open.spotify.com/track/abc"))

    def test_returns_route_contract_with_enriched_album_and_cover(self):
        fetch = FakeSpotify((200, embed_page([embed_track("t1"), embed_track("t2", subtitle="Solo")])))
        result = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", "id", "secret", fetch)

        self.assertEqual(200, result["status"])
        body = result["body"]
        self.assertEqual("abc123", body["id"])
        self.assertEqual("My List", body["name"])
        self.assertEqual("https://img/big", body["cover"])
        self.assertEqual(0, body["skipped"])
        self.assertNotIn("truncated", body)
        first = body["tracks"][0]
        self.assertEqual("spotify-t1", first["id"])
        self.assertEqual("t1", first["spotifyId"])
        self.assertEqual("A, B", first["artist"])
        self.assertEqual(158, first["duration"])
        self.assertEqual("Album t1", first["album"])
        self.assertEqual("https://cover/t1", first["cover"])

    def test_without_keys_tracks_keep_playlist_cover(self):
        fetch = FakeSpotify((200, embed_page([embed_track("t1")])))
        body = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)["body"]

        self.assertEqual([], fetch.track_calls)
        self.assertEqual("Spotify", body["tracks"][0]["album"])
        self.assertEqual("https://img/big", body["tracks"][0]["cover"])

    def test_rate_limit_stops_enrichment_and_keeps_import(self):
        fetch = FakeSpotify((200, embed_page([embed_track(f"t{i}") for i in range(40)])), track_status=429)
        result = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", "id", "secret", fetch)

        self.assertEqual(200, result["status"])
        self.assertEqual(40, len(result["body"]["tracks"]))
        self.assertLess(len(fetch.track_calls), 40)
        self.assertTrue(all(track["cover"] == "https://img/big" for track in result["body"]["tracks"]))

    def test_full_embed_page_is_flagged_as_truncated(self):
        fetch = FakeSpotify((200, embed_page([embed_track(f"t{i}") for i in range(100)])))
        body = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)["body"]

        self.assertTrue(body["truncated"])

    def test_non_track_entries_are_counted_as_skipped(self):
        episode = {"uri": "spotify:episode:e1", "title": "Pod", "entityType": "episode"}
        fetch = FakeSpotify((200, embed_page([embed_track("t1"), episode])))
        body = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)["body"]

        self.assertEqual(1, len(body["tracks"]))
        self.assertEqual(1, body["skipped"])

    def test_missing_or_private_list_is_404_and_bad_link_is_400(self):
        missing = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=FakeSpotify((404, "")))
        no_data = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=FakeSpotify((200, "<html></html>")))
        bad = turkify_playlists.spotify_playlist("not a link", fetch=FakeSpotify((200, "")))

        self.assertEqual(404, missing["status"])
        self.assertEqual(404, no_data["status"])
        self.assertEqual(400, bad["status"])
        self.assertIn("error", bad["body"])


class YoutubePlaylistTest(unittest.TestCase):
    def setUp(self):
        FakePlaylistYoutubeDL.error = None
        FakePlaylistYoutubeDL.info = {
            "title": "Road Trip",
            "thumbnails": [{"url": "https://yt/list", "width": 480, "height": 360}],
            "entries": [
                {"id": "v1", "title": "Artist One - Song One", "uploader": "Uploader", "duration": 184.4,
                 "thumbnails": [{"url": "https://yt/v1", "width": 320, "height": 180}]},
                {"id": "v2", "title": "Plain Title", "uploader": "Singer - Topic", "duration": 200},
                {"id": "v3", "title": "[Private video]"},
            ],
        }

    def test_extracts_id_from_links_and_bare_ids(self):
        self.assertEqual("PLabcdefgh12", turkify_playlists.extract_youtube_playlist_id("https://music.youtube.com/playlist?list=PLabcdefgh12&si=x"))
        self.assertEqual("PLabcdefgh12", turkify_playlists.extract_youtube_playlist_id("PLabcdefgh12"))
        self.assertIsNone(turkify_playlists.extract_youtube_playlist_id("https://www.youtube.com/watch?v=abc"))

    def test_returns_route_contract(self):
        result = turkify_playlists.youtube_playlist("https://www.youtube.com/playlist?list=PLabcdefgh12", ydl_factory=FakePlaylistYoutubeDL)

        self.assertEqual(200, result["status"])
        body = result["body"]
        self.assertEqual("https://www.youtube.com/playlist?list=PLabcdefgh12", FakePlaylistYoutubeDL.last_url)
        self.assertEqual("PLabcdefgh12", body["id"])
        self.assertEqual("Road Trip", body["name"])
        self.assertEqual("https://yt/list", body["cover"])
        self.assertEqual(1, body["skipped"])
        first, second = body["tracks"]
        self.assertEqual(("youtube-v1", "v1", "Artist One", "Song One", 184), (first["id"], first["youtubeId"], first["artist"], first["title"], first["duration"]))
        self.assertEqual("https://yt/v1", first["cover"])
        self.assertEqual(("Singer", "Plain Title", "https://yt/list"), (second["artist"], second["title"], second["cover"]))

    def test_private_or_missing_list_is_404(self):
        FakePlaylistYoutubeDL.error = Exception("ERROR: [youtube:tab] PLabcdefgh12: The playlist does not exist.")
        result = turkify_playlists.youtube_playlist("PLabcdefgh12", ydl_factory=FakePlaylistYoutubeDL)

        self.assertEqual(404, result["status"])

    def test_bad_link_is_400(self):
        self.assertEqual(400, turkify_playlists.youtube_playlist("hello", ydl_factory=FakePlaylistYoutubeDL)["status"])

    def test_json_bridge_is_serializable(self):
        payload = json.loads(json.dumps(turkify_playlists.youtube_playlist("PLabcdefgh12", ydl_factory=FakePlaylistYoutubeDL), ensure_ascii=False))
        self.assertEqual(200, payload["status"])


if __name__ == "__main__":
    unittest.main()
