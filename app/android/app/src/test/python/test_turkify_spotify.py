import json
import sys
import unittest
from pathlib import Path


PYTHON_SOURCE = Path(__file__).parents[2] / "main" / "python"
sys.path.insert(0, str(PYTHON_SOURCE))

import turkify_spotify

MAIN = "https://open.spotifycdn.com/cdn/build/web-player/web-player.abc123.js"
CHUNK = "https://open.spotifycdn.com/cdn/build/web-player/xpui-routes-search.f03d1eec.js"
SEARCH_HASH = "a" * 64
ARTISTS_HASH = "b" * 64
OVERVIEW_HASH = "c" * 64


def embed_page(token):
    session = {"accessToken": token, "accessTokenExpirationTimestampMs": 9_999_999_999_999}
    data = {"props": {"pageProps": {"state": {"settings": {"session": session}}}}}
    return '<html><script id="__NEXT_DATA__" type="application/json">%s</script></html>' % json.dumps(data)


def track(track_id, name=None, artist="Artist", cover_width=640):
    return {
        "id": track_id,
        "name": name or f"Song {track_id}",
        "artists": {"items": [{"profile": {"name": artist}}]},
        "albumOfTrack": {"name": "Album", "coverArt": {"sources": [{"url": f"https://img/{track_id}", "width": cover_width}]}},
        "duration": {"totalMilliseconds": 200_400},
    }


class FakeWeb:
    """open.spotify.com, its CDN and the pathfinder endpoint, in memory."""

    def __init__(self, search_total=25):
        self.search_total = search_total
        self.tokens = ["anon-1", "anon-2"]
        self.calls = []
        self.queries = []
        self.auth = []
        self.refuse = {}
        self.overviews = {}
        self.artists = []

    def __call__(self, url, headers, data):
        self.calls.append(url)
        if url == turkify_spotify.TOKEN_EMBED_URL:
            return 200, embed_page(self.tokens.pop(0) if len(self.tokens) > 1 else self.tokens[0])
        if url == turkify_spotify.HOME_URL:
            return 200, f'<script src="{MAIN}"></script>'
        if url == MAIN:
            return 200, (
                'a={7:"xpui-routes-artist",9:"xpui-routes-search"};b={7:"11aa22bb",9:"f03d1eec"};'
                'q={"queryArtistOverview","query","%s"}' % OVERVIEW_HASH
            )
        if url == CHUNK:
            return 200, 'x={"searchTracks","query","%s"};y={"searchArtists","query","%s"}' % (SEARCH_HASH, ARTISTS_HASH)
        if url == turkify_spotify.PATHFINDER_URL:
            request = json.loads(data)
            self.queries.append(request)
            self.auth.append(headers.get("Authorization"))
            operation = request["operationName"]
            refusal = self.refuse.get(operation)
            if refusal:
                status = refusal.pop(0)
                if not refusal:
                    del self.refuse[operation]
                return status, "refused"
            return 200, json.dumps({"data": self.answer(operation, request["variables"], headers)})
        raise AssertionError(url)

    def answer(self, operation, variables, headers):
        if operation == "searchTracks":
            offset, limit = variables["offset"], variables["limit"]
            items = [{"item": {"data": track(f"t{index}")}} for index in range(offset, min(offset + limit, self.search_total))]
            return {"searchV2": {"tracksV2": {"items": items, "totalCount": self.search_total, "pagingInfo": {"nextOffset": offset + limit}}}}
        if operation == "searchArtists":
            return {"searchV2": {"artists": {"items": [{"data": entry} for entry in self.artists]}}}
        if operation == "queryArtistOverview":
            top, related = self.overviews[variables["uri"]]
            return {
                "artistUnion": {
                    "discography": {"topTracks": {"items": [{"track": entry} for entry in top]}},
                    "relatedContent": {"relatedArtists": {"items": [
                        {"uri": uri, "profile": {"name": "Related " + uri.rsplit(":", 1)[-1]}}
                        for uri in related
                    ]}},
                }
            }
        raise AssertionError(operation)


class SpotifyWebTest(unittest.TestCase):
    def setUp(self):
        turkify_spotify.reset_caches()

    def test_embed_session_and_chunk_address_are_read_from_pages(self):
        self.assertEqual(("tok", 9_999_999_999_999.0), turkify_spotify.parse_embed_session(embed_page("tok")))
        self.assertIsNone(turkify_spotify.parse_embed_session("<html></html>"))
        main = 'a={7:"xpui-routes-artist",9:"xpui-routes-search"};b={7:"11aa22bb",9:"f03d1eec"};'
        self.assertEqual(CHUNK, turkify_spotify.find_chunk_url(main, "xpui-routes-search"))
        swapped = 'b={9:"f03d1eec",7:"11aa22bb"};a={9:"xpui-routes-search",7:"xpui-routes-artist"};'
        self.assertEqual(CHUNK, turkify_spotify.find_chunk_url(swapped, "xpui-routes-search"))
        self.assertIsNone(turkify_spotify.find_chunk_url(main, "xpui-routes-nothing"))

    def test_search_maps_tracks_and_pages_until_the_end(self):
        web = FakeWeb(search_total=25)
        first = turkify_spotify.search_tracks("duman", 0, 10, web)
        self.assertEqual(10, len(first["tracks"]))
        self.assertEqual(10, first["nextOffset"])
        self.assertEqual(
            {
                "id": "spotify-t0",
                "title": "Song t0",
                "artist": "Artist",
                "album": "Album",
                "duration": 200,
                "cover": "https://img/t0",
                "source": "spotify",
                "externalUrl": "https://open.spotify.com/track/t0",
                "previewUrl": None,
            },
            first["tracks"][0],
        )
        self.assertEqual(SEARCH_HASH, web.queries[0]["extensions"]["persistedQuery"]["sha256Hash"])
        self.assertEqual("Bearer anon-1", web.auth[0])
        last = turkify_spotify.search_tracks("duman", 20, 10, web)
        self.assertEqual(5, len(last["tracks"]))
        self.assertIsNone(last["nextOffset"])
        # Token and hashes are fetched once for the whole run.
        self.assertEqual(1, web.calls.count(turkify_spotify.TOKEN_EMBED_URL))
        self.assertEqual(1, web.calls.count(turkify_spotify.HOME_URL))

    def test_a_stale_hash_and_an_expired_token_are_renewed_once(self):
        web = FakeWeb()
        web.refuse["searchTracks"] = [412, 401]
        page = turkify_spotify.search_tracks("duman", 0, 5, web)
        self.assertEqual(5, len(page["tracks"]))
        self.assertEqual(2, web.calls.count(turkify_spotify.HOME_URL))
        self.assertEqual(2, web.calls.count(turkify_spotify.TOKEN_EMBED_URL))

    def test_a_refused_search_is_an_error_not_an_empty_list(self):
        web = FakeWeb()
        web.refuse["searchTracks"] = [429]
        with self.assertRaises(turkify_spotify.SpotifyWebError) as raised:
            turkify_spotify.search_tracks("duman", 0, 5, web)
        self.assertIn("429", str(raised.exception))

    def test_bridge_json_reports_errors_in_words(self):
        original = turkify_spotify._http
        try:
            turkify_spotify._http = lambda url, headers, data: (503, "down")
            payload = json.loads(turkify_spotify.search_tracks_json("duman", 0, 5))
        finally:
            turkify_spotify._http = original
        self.assertFalse(payload["ok"])
        self.assertIn("Spotify araması başarısız", payload["error"])

    def test_similar_starts_with_the_artist_then_takes_related_artists_in_turns(self):
        web = FakeWeb()
        web.artists = [
            {"uri": "spotify:artist:dumana", "profile": {"name": "Dumana"}},
            {"uri": "spotify:artist:duman", "profile": {"name": "Duman"}},
        ]
        web.overviews = {
            "spotify:artist:duman": ([track("d1"), track("d2")], ["spotify:artist:r1", "spotify:artist:r2", "spotify:artist:r3"]),
            "spotify:artist:r1": ([track("r1a"), track("r1b"), track("d1")], []),
            "spotify:artist:r2": ([track("r2a")], []),
        }
        # The third related artist fails; the others still count.
        original_answer = web.answer

        def answer(operation, variables, headers):
            if variables.get("uri") == "spotify:artist:r3":
                raise turkify_spotify.SpotifyWebError("r3 down")
            return original_answer(operation, variables, headers)

        web.answer = answer
        tracks = turkify_spotify.similar_tracks("Duman, Guest", web)
        self.assertEqual(["spotify-d1", "spotify-d2", "spotify-r1a", "spotify-r2a", "spotify-r1b"], [t["id"] for t in tracks])

    def test_similar_json_drops_the_seed_and_caches_per_artist(self):
        web = FakeWeb()
        web.artists = [{"uri": "spotify:artist:duman", "profile": {"name": "Duman"}}]
        web.overviews = {"spotify:artist:duman": ([track("d1", "Her Şeyi Yak"), track("d2", "Aman Aman")], [])}
        original = turkify_spotify._http
        try:
            turkify_spotify._http = web
            first = json.loads(turkify_spotify.similar_json("Duman", "her şeyi yak", 5))
            calls = len(web.calls)
            second = json.loads(turkify_spotify.similar_json("duman", "", 5))
        finally:
            turkify_spotify._http = original
        self.assertEqual(["Aman Aman"], [t["title"] for t in first["results"]])
        self.assertEqual(["Her Şeyi Yak", "Aman Aman"], [t["title"] for t in second["results"]])
        self.assertEqual(calls, len(web.calls))

    def test_similar_seeds_drop_channel_dress_and_placeholders(self):
        self.assertEqual(["Tarkan"], turkify_spotify.similar_seed_names("TarkanVEVO"))
        self.assertEqual(["Sezen Aksu"], turkify_spotify.similar_seed_names("Sezen Aksu - Topic"))
        self.assertEqual(["Tyler, The Creator", "Tyler"], turkify_spotify.similar_seed_names("Tyler, The Creator"))
        self.assertEqual(
            ["Tyler, The Creator, Kali Uchis", "Tyler, The Creator", "Tyler"],
            turkify_spotify.similar_seed_names("Tyler, The Creator, Kali Uchis"),
        )
        self.assertEqual([], turkify_spotify.similar_seed_names("Bilinmeyen sanatçı"))
        self.assertEqual([], turkify_spotify.similar_seed_names("YouTube"))
        self.assertEqual([], turkify_spotify.similar_seed_names("UNKNOWN ARTIST"))

    def test_similar_seeds_take_the_artist_named_by_a_channel_upload(self):
        self.assertEqual(
            ["playboi carti"],
            turkify_spotify.similar_seed_names(
                "YouTube", "playboi carti - cathedral (prod. yngcloud) (Reversed intro + slowed)"
            ),
        )
        self.assertEqual(
            ["JohnnysEgo", "playboi carti"],
            turkify_spotify.similar_seed_names(
                "JohnnysEgo", "playboi carti - cathedral (prod. yngcloud) (Reversed intro + slowed)"
            ),
        )
        self.assertEqual(
            ["JohnnysEgo / playboi carti", "JohnnysEgo", "playboi carti"],
            turkify_spotify.similar_seed_names("YouTube", "JohnnysEgo / playboi carti - cathedral"),
        )
        self.assertEqual("", turkify_spotify.clean_title_artist("Cathedral"))
        self.assertEqual("", turkify_spotify.clean_title_artist("Slowed - Reverb"))
        self.assertEqual("", turkify_spotify.clean_title_artist("Yesterday - Remastered 2009"))
        self.assertEqual("", turkify_spotify.clean_title_artist("Song - Live"))
        self.assertEqual([], turkify_spotify.similar_seed_names("YouTube", "Yesterday - Remastered 2009"))

    def test_similar_takes_five_related_artists_and_names_them(self):
        web = FakeWeb()
        web.artists = [{"uri": "spotify:artist:duman", "profile": {"name": "Duman"}}]
        related = [f"spotify:artist:r{index}" for index in range(1, 7)]
        web.overviews = {"spotify:artist:duman": ([track("d1")], related)}
        for index in range(1, 7):
            web.overviews[f"spotify:artist:r{index}"] = ([track(f"r{index}a")], [])
        original = turkify_spotify._http
        try:
            turkify_spotify._http = web
            payload = turkify_spotify.similar_json("Duman", "", 20)
        finally:
            turkify_spotify._http = original
        answer = json.loads(payload)
        self.assertEqual(
            ["Related r1", "Related r2", "Related r3", "Related r4", "Related r5"],
            answer["relatedArtists"],
        )
        ids = [track["id"] for track in answer["results"]]
        self.assertIn("spotify-r5a", ids)
        self.assertNotIn("spotify-r6a", ids)

    def test_similar_never_takes_somebody_else_for_an_unmatched_artist(self):
        web = FakeWeb()
        web.artists = [{"uri": "spotify:artist:other", "profile": {"name": "Somebody Else"}}]
        web.overviews = {"spotify:artist:other": ([track("x1")], [])}
        self.assertEqual([], turkify_spotify.similar_tracks("Netd Müzik", web))
        self.assertNotIn("spotify:artist:other", [q["variables"].get("uri") for q in web.queries])

    def test_similar_json_reports_failures_and_does_not_cache_them(self):
        web = FakeWeb()
        web.artists = [{"uri": "spotify:artist:duman", "profile": {"name": "Duman"}}]
        web.overviews = {"spotify:artist:duman": ([track("d1", "Aman Aman")], [])}
        web.refuse["searchArtists"] = [429]
        original = turkify_spotify._http
        try:
            turkify_spotify._http = web
            failed = json.loads(turkify_spotify.similar_json("Duman", "", 5))
            recovered = json.loads(turkify_spotify.similar_json("Duman", "", 5))
        finally:
            turkify_spotify._http = original
        self.assertEqual([], failed["results"])
        self.assertIn("429", failed["error"])
        self.assertEqual(["Aman Aman"], [t["title"] for t in recovered["results"]])
        self.assertNotIn("error", recovered)

    def test_artist_page_tracks_without_sizes_or_album_still_map(self):
        mapped = turkify_spotify.map_track(
            {
                "uri": "spotify:track:xyz",
                "name": "Yürek",
                "artists": {"items": [{"profile": {"name": "Duman"}}]},
                "albumOfTrack": {"coverArt": {"sources": [{"url": "https://i/ab67616d00001e02x"}, {"url": "https://i/ab67616d0000b273x"}]}},
                "duration": {"totalMilliseconds": 251_000},
            }
        )
        self.assertEqual("spotify-xyz", mapped["id"])
        self.assertEqual("Spotify", mapped["album"])
        self.assertEqual("https://i/ab67616d0000b273x", mapped["cover"])
        self.assertIsNone(turkify_spotify.map_track({"name": "no id"}))


if __name__ == "__main__":
    unittest.main()
