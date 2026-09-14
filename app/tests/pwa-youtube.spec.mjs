import assert from "node:assert/strict";
import test from "node:test";

async function loadYoutubeResolver() {
  try {
    return await import("../src/lib/pwa-youtube.ts");
  } catch {
    return null;
  }
}

const youtubeTrack = {
  id: "youtube-dQw4w9WgXcQ",
  source: "youtube",
  videoId: "dQw4w9WgXcQ",
  externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  title: "Example",
  artist: "Artist",
  album: "YouTube",
  duration: 212,
  cover: "cover.jpg",
};

const spotifyTrack = {
  id: "spotify-track",
  source: "spotify",
  externalUrl: "https://open.spotify.com/track/example",
  previewUrl: null,
  title: "Example",
  artist: "Artist",
  album: "Album",
  duration: 212,
  cover: "cover.jpg",
};

test("PWA playback passes a valid YouTube video id through without a resolver request", async () => {
  const resolver = await loadYoutubeResolver();
  let requests = 0;

  const videoId = await resolver?.resolvePwaVideo(youtubeTrack, null, async () => {
    requests += 1;
    return new Response(null, { status: 500 });
  });

  assert.equal(videoId, "dQw4w9WgXcQ");
  assert.equal(requests, 0);
});

test("PWA playback resolves Spotify metadata and accepts only a valid YouTube id", async () => {
  const resolver = await loadYoutubeResolver();
  let requestBody;

  const videoId = await resolver?.resolvePwaVideo(
    spotifyTrack,
    { apiKey: "test-key" },
    async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      return Response.json({ videoId: "M7lc1UVf-VE" });
    },
  );

  assert.equal(videoId, "M7lc1UVf-VE");
  assert.deepEqual(requestBody, {
    title: "Example",
    artist: "Artist",
    duration: 212,
  });
});

test("PWA playback rejects malformed resolver output", async () => {
  const resolver = await loadYoutubeResolver();

  await assert.rejects(
    () => resolver.resolvePwaVideo(
      spotifyTrack,
      null,
      async () => Response.json({ videoId: "not a video id" }),
    ),
    /video/i,
  );
});
