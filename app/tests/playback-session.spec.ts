import { expect, test } from "@playwright/test";
import type { LocalTrack, Track } from "../src/lib/types";
import {
  buildPlaybackSession,
  parsePlaybackSession,
  resolvePlaybackTrack,
} from "../src/lib/playback-session";

const libraryTrack: Track = {
  id: "aria-math",
  title: "Aria Math",
  artist: "C418",
  album: "Minecraft Volume Beta",
  duration: 173,
  cover: "/covers/demo-06.svg",
  source: "library",
  url: "/api/media?f=aria-math.mp3",
};

test("son parca kimligi ve konumu guvenli bicimde saklanir", () => {
  const stored = buildPlaybackSession(libraryTrack, "home:recent", 47.8, 1234);

  expect(stored).toEqual({
    version: 1,
    trackId: "aria-math",
    contextKey: "home:recent",
    position: 47.8,
    savedAt: 1234,
  });
  expect(parsePlaybackSession(JSON.stringify(stored))).toEqual(stored);
  expect(resolvePlaybackTrack(stored!, [libraryTrack])).toEqual(libraryTrack);
});

test("disk parcasi degisen id yerine dosya adiyla geri bulunur", () => {
  const before: LocalTrack = {
    id: "local-old-session-id",
    title: "Probe",
    artist: "Local",
    album: "Files",
    duration: 40,
    cover: "/covers/demo-01.svg",
    source: "local",
    objectUrl: "blob:https://turkify.test/old",
    fileName: "probe.wav",
  };
  const after: LocalTrack = {
    ...before,
    id: "disk-probe.wav",
    objectUrl: "/api/media?f=probe.wav",
  };

  const stored = buildPlaybackSession(before, "library", 12, 1234);
  expect(stored?.fileName).toBe("probe.wav");
  expect(stored).not.toHaveProperty("stream");
  expect(resolvePlaybackTrack(stored!, [after])).toEqual(after);
});

test("indirilmeyen stream parcasi yeniden cozulmek uzere saklanabilir", () => {
  const streamed: LocalTrack = {
    id: "youtube-video-1",
    title: "Remote song",
    artist: "Artist",
    album: "YouTube",
    duration: 210,
    cover: "https://i.ytimg.com/example.jpg",
    source: "local",
    objectUrl: "/api/stream?v=video-1&format=aac",
    origin: "youtube",
  };

  const stored = buildPlaybackSession(streamed, "stream:youtube-video-1", 31, 1234);
  expect(stored?.stream?.url).toBe("/api/stream?v=video-1&format=aac");
  expect(resolvePlaybackTrack(stored!, [])).toEqual(streamed);
});

test("gecici blob parcasi dosya kimligi de yoksa kalici kayda girmez", () => {
  const transient: LocalTrack = {
    id: "local-transient",
    title: "Transient",
    artist: "Local",
    album: "Files",
    duration: 0,
    cover: "/covers/demo-01.svg",
    source: "local",
    objectUrl: "blob:https://turkify.test/transient",
  };

  expect(buildPlaybackSession(transient, "library", 0, 1234)).toBeNull();
  expect(parsePlaybackSession("{broken")).toBeNull();
  expect(parsePlaybackSession(JSON.stringify({ version: 1, trackId: "x", position: -1 }))).toBeNull();
});

test("yeniden adlandirilan parcasi id eslemesiyle geri bulunur", () => {
  const before: LocalTrack = {
    id: "disk-old-name.webm",
    title: "Renamed",
    artist: "Local",
    album: "Files",
    duration: 90,
    cover: "/covers/demo-02.svg",
    source: "local",
    objectUrl: "/api/media?f=old-name.webm",
    fileName: "old-name.webm",
  };
  const after: LocalTrack = {
    ...before,
    id: "download-42",
    objectUrl: "/api/media?f=new-name.m4a",
    fileName: "new-name.m4a",
  };
  const stored = buildPlaybackSession(before, "library", 22, 1234);
  const mapping = { "disk-old-name.webm": "download-42" };

  expect(resolvePlaybackTrack(stored!, [after])).toBeNull();
  expect(resolvePlaybackTrack(stored!, [after], mapping)).toEqual(after);
  // The reverse direction also resolves: a session saved with the new id can
  // still find the old record if the mapping is all we have.
  const reverse = buildPlaybackSession(after, "library", 22, 1234);
  expect(resolvePlaybackTrack(reverse!, [before], mapping)).toEqual(before);
  expect(resolvePlaybackTrack(stored!, [after], { "disk-old-name.webm": "other" })).toBeNull();
});
