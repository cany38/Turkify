import { expect, test } from "@playwright/test";

import { selectHomeTracks } from "../src/lib/home-tabs";
import type { Track } from "../src/lib/types";

function track(id: string): Track {
  return {
    id,
    title: id,
    artist: "Artist",
    album: "Album",
    duration: 180,
    cover: "/cover.png",
    source: "library",
    url: `/audio/${id}.m4a`,
  };
}

test("home liked tab includes resolved external likes that are absent from all tracks", () => {
  const allTracks = [track("library-liked")];
  const likedTracks = [track("library-liked"), track("youtube-liked")];

  expect(
    selectHomeTracks(allTracks, likedTracks, "liked"),
  ).toEqual(likedTracks);
  expect(selectHomeTracks(allTracks, likedTracks, "all")).toEqual(allTracks);
});

test("home all excludes podcasts and video files", () => {
  const song = track("song");
  const video = { ...track("video"), hasVideo: true };
  const podcast = { ...track("podcast"), podcast: true };

  expect(selectHomeTracks([song, video, podcast], [], "all")).toEqual([song]);
});
