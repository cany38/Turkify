import json
import sys
import unittest
from pathlib import Path


PYTHON_SOURCE = Path(__file__).parents[2] / "main" / "python"
sys.path.insert(0, str(PYTHON_SOURCE))

import turkify_playlists
import turkify_spotify


HASH = "a" * 64
PACK = "https://open.spotifycdn.com/cdn/build/web-player/web-player.abc123.js"


def embed_page(token="anon-token", status=None):
    page = {"state": {"settings": {"session": {"accessToken": token}}}} if status is None else {"status": status}
    data = {"props": {"pageProps": page}}
    return '<html><script id="__NEXT_DATA__" type="application/json">%s</script></html>' % json.dumps(data)


def playlist_item(track_id, title="Song", artists=("A", "B"), album="Album", cover=True, duration=157800):
    track = {
        "__typename": "Track",
        "uri": f"spotify:track:{track_id}",
        "name": title,
        "mediaType": "AUDIO",
        "artists": {"items": [{"profile": {"name": name}} for name in artists]},
        "albumOfTrack": {
            "name": album,
            "coverArt": {
                "sources": [
                    {"url": f"https://cover/{track_id}/small", "width": 64, "height": 64},
                    {"url": f"https://cover/{track_id}", "width": 640, "height": 640},
                ]
                if cover
                else []
            },
        },
        "trackDuration": {"totalMilliseconds": duration},
    }
    return {"itemV2": {"__typename": "TrackResponseWrapper", "data": track}}


LOCAL_ITEM = {"itemV2": {"__typename": "LocalTrackResponseWrapper", "data": {"__typename": "LocalTrack", "uri": "spotify:local:x"}}}


class FakeSpotify:
    def __init__(self, items, name="My List", embed=None, stale_hash_once=False, query_status=200, not_found=False):
        self.items = items
        self.name = name
        self.embed = embed or (200, embed_page())
        self.stale_hash_once = stale_hash_once
        self.query_status = query_status
        self.not_found = not_found
        self.queries = []
        self.hash_lookups = 0

    def __call__(self, url, headers, data):
        if "/embed/playlist/" in url:
            return self.embed
        if url == "https://open.spotify.com/":
            self.hash_lookups += 1
            return 200, f'<script src="{PACK}"></script>'
        if url == PACK:
            return 200, 'x={"fetchPlaylist","query","%s"}' % HASH
        if url == turkify_spotify.PATHFINDER_URL:
            request = json.loads(data)
            self.queries.append(request)
            assert headers["Authorization"] == "Bearer anon-token"
            if self.stale_hash_once:
                self.stale_hash_once = False
                return 412, '"Invalid query hash"'
            if self.query_status != 200:
                return self.query_status, "refused"
            if self.not_found:
                return 200, json.dumps({"data": {"playlistV2": {"__typename": "NotFound"}}})
            offset = request["variables"]["offset"]
            limit = request["variables"]["limit"]
            playlist = {
                "__typename": "Playlist",
                "name": self.name,
                "images": {"items": [{"sources": [{"url": "https://img/list", "width": 640, "height": 640}]}]},
                "content": {"totalCount": len(self.items), "items": self.items[offset : offset + limit]},
            }
            return 200, json.dumps({"data": {"playlistV2": playlist}})
        raise AssertionError(url)


class SpotifyPlaylistTest(unittest.TestCase):
    def setUp(self):
        turkify_spotify.reset_caches()

    def test_extracts_id_from_share_links(self):
        self.assertEqual("5DXg50BWczin", turkify_playlists.extract_spotify_playlist_id("https://open.spotify.com/playlist/5DXg50BWczin?si=abc"))
        self.assertEqual("5DXg50BWczin", turkify_playlists.extract_spotify_playlist_id("spotify:playlist:5DXg50BWczin"))
        self.assertIsNone(turkify_playlists.extract_spotify_playlist_id("https://open.spotify.com/track/abc"))

    def test_returns_route_contract_with_album_and_cover_per_track(self):
        fetch = FakeSpotify([playlist_item("t1"), playlist_item("t2", artists=("Solo",), cover=False)])
        result = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)

        self.assertEqual(200, result["status"])
        body = result["body"]
        self.assertEqual("abc123", body["id"])
        self.assertEqual("My List", body["name"])
        self.assertEqual("https://img/list", body["cover"])
        self.assertEqual(0, body["skipped"])
        self.assertNotIn("truncated", body)
        first, second = body["tracks"]
        self.assertEqual("spotify-t1", first["id"])
        self.assertEqual("t1", first["spotifyId"])
        self.assertEqual("A, B", first["artist"])
        self.assertEqual(158, first["duration"])
        self.assertEqual("Album", first["album"])
        self.assertEqual("https://cover/t1", first["cover"])
        self.assertEqual("Solo", second["artist"])
        self.assertEqual("https://img/list", second["cover"])
        self.assertEqual("spotify:playlist:abc123", fetch.queries[0]["variables"]["uri"])
        self.assertEqual(HASH, fetch.queries[0]["extensions"]["persistedQuery"]["sha256Hash"])

    def test_long_list_is_read_page_by_page(self):
        fetch = FakeSpotify([playlist_item(f"t{i}") for i in range(1000)])
        body = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)["body"]

        self.assertEqual(1000, len(body["tracks"]))
        self.assertEqual([0, 343, 686], [query["variables"]["offset"] for query in fetch.queries])
        self.assertEqual(1, fetch.hash_lookups)

    def test_stale_hash_is_looked_up_again_once(self):
        turkify_spotify._hashes["fetchPlaylist"] = "b" * 64
        fetch = FakeSpotify([playlist_item("t1")], stale_hash_once=True)
        result = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)

        self.assertEqual(200, result["status"])
        self.assertEqual(1, fetch.hash_lookups)
        self.assertEqual(HASH, fetch.queries[-1]["extensions"]["persistedQuery"]["sha256Hash"])

    def test_local_files_and_removed_tracks_are_counted_as_skipped(self):
        removed = {"itemV2": {"__typename": "TrackResponseWrapper", "data": {"__typename": "NotFound"}}}
        fetch = FakeSpotify([playlist_item("t1"), LOCAL_ITEM, removed])
        body = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)["body"]

        self.assertEqual(1, len(body["tracks"]))
        self.assertEqual(2, body["skipped"])

    def test_refused_query_is_an_error_without_fallback(self):
        fetch = FakeSpotify([playlist_item("t1")], query_status=429)
        result = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)

        self.assertEqual(502, result["status"])
        self.assertIn("429", result["body"]["error"])
        self.assertNotIn("tracks", result["body"])

    def test_missing_token_is_an_error(self):
        fetch = FakeSpotify([], embed=(200, "<html></html>"))
        result = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=fetch)

        self.assertEqual(502, result["status"])
        self.assertIn("oturum", result["body"]["error"])

    def test_missing_or_private_list_is_404_and_bad_link_is_400(self):
        missing = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=FakeSpotify([], embed=(404, "")))
        missing_page = turkify_playlists.spotify_playlist(
            "https://open.spotify.com/playlist/abc123", fetch=FakeSpotify([], embed=(200, embed_page(status=404)))
        )
        not_found = turkify_playlists.spotify_playlist("https://open.spotify.com/playlist/abc123", fetch=FakeSpotify([], not_found=True))
        bad = turkify_playlists.spotify_playlist("not a link", fetch=FakeSpotify([]))

        self.assertEqual(404, missing["status"])
        self.assertEqual(404, missing_page["status"])
        self.assertEqual(404, not_found["status"])
        self.assertEqual(400, bad["status"])
        self.assertIn("error", bad["body"])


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

    def test_podcast_flag_tags_every_track(self):
        result = turkify_playlists.youtube_playlist("PLabcdefgh12", ydl_factory=FakePlaylistYoutubeDL, podcast=True)

        self.assertEqual(200, result["status"])
        self.assertEqual([True, True], [track["podcast"] for track in result["body"]["tracks"]])

    def test_music_import_has_no_podcast_flag(self):
        result = turkify_playlists.youtube_playlist("PLabcdefgh12", ydl_factory=FakePlaylistYoutubeDL)

        self.assertNotIn("podcast", result["body"]["tracks"][0])


if __name__ == "__main__":
    unittest.main()
