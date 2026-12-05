import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  fetchRemoteTracks,
  reserveTransfer,
  safeCoverName,
  safeExternalId,
  safeLibraryId,
  startTransfer,
  transferJobs,
} from "../src/lib/transfer";
import { readTrackMeta, saveTrackMetaEntry } from "../src/lib/track-meta";
import { readLibraryFile } from "../src/lib/library-store";
import { readSharedSettings } from "../src/lib/transfer";

/**
 * Pulling from a phone, which names files in a way a computer never does.
 *
 * A desktop names a downloaded file from its title and artist, so a transfer
 * that copied nothing but audio still arrived readable. A phone names its
 * files by id - `04dcd25c….webm` - and keeps the title, the artist and the
 * cover in its record. Dropping those fields turned a 724-song transfer into
 * 724 hex file names with no artist and no art, which is exactly what the
 * first real phone transfer produced.
 */
const PHONE_LIST = [
  {
    fileName: "04dcd25c8cdf4cceabb185b056e11337.webm",
    title: "Bu Partide Yalnızsın",
    artist: "Lin Pesto",
    album: "SON",
    duration: 280,
    coverFile: "04dcd25c8cdf4cceabb185b056e11337.jpg",
    externalId: "spotify-6oQfI53GimM1PtejkdwcyK",
    origin: "spotify",
    libraryId: "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a001",
  },
];

test("the fields a phone keeps in its record survive the pull", () => {
  const list = [
    {
      ...PHONE_LIST[0],
      // Junk beside the good fields must be dropped, not carried.
      coverFile: "../../escape.jpg",
      externalId: "deezer-123",
      libraryId: "not a valid id!",
      origin: "napster",
    },
  ];
  expect(safeCoverName(list[0].coverFile)).toBeNull();
  expect(safeExternalId(list[0].externalId)).toBeNull();
  expect(safeLibraryId(list[0].libraryId)).toBeNull();

  // The genuine ones come through untouched.
  expect(safeCoverName(PHONE_LIST[0].coverFile)).toBe(PHONE_LIST[0].coverFile);
  expect(safeExternalId(PHONE_LIST[0].externalId)).toBe(PHONE_LIST[0].externalId);
  expect(safeLibraryId(PHONE_LIST[0].libraryId)).toBe(PHONE_LIST[0].libraryId);
  // A cover name with spaces is ordinary and must not be refused.
  expect(safeCoverName("Kaybolan Yıllar - Sezen Aksu.jpg")).toBe("Kaybolan Yıllar - Sezen Aksu.jpg");
});

test("a list from a phone keeps title, artist, cover and ids", async () => {
  const serve: typeof fetch = async () =>
    new Response(JSON.stringify(PHONE_LIST), { status: 200 });
  const tracks = await fetchRemoteTracks("http://phone:3401", "tok", serve);

  expect(tracks).toHaveLength(1);
  expect(tracks[0].title).toBe("Bu Partide Yalnızsın");
  expect(tracks[0].artist).toBe("Lin Pesto");
  expect(tracks[0].coverFile).toBe(PHONE_LIST[0].coverFile);
  expect(tracks[0].externalId).toBe(PHONE_LIST[0].externalId);
  expect(tracks[0].libraryId).toBe(PHONE_LIST[0].libraryId);
  expect(tracks[0].origin).toBe("spotify");
});

test("a pulled track lands with its record and cover, not as a hex file name", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-phone-pull-"));
  const audio = PHONE_LIST[0].fileName;
  const cover = PHONE_LIST[0].coverFile;

  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify(PHONE_LIST), { status: 200 });
    }
    if (url.includes(encodeURIComponent(cover))) {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    }
    if (url.includes(encodeURIComponent(audio))) {
      return new Response(new Uint8Array([5, 6, 7, 8, 9]), { status: 200 });
    }
    return new Response("no", { status: 404 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  expect(id).not.toBeNull();
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });

  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");
  expect(job.state).toBe("done");
  expect(job.copied).toBe(1);

  // The audio is here under the name the phone uses, and so is its cover.
  const onDisk = (await fs.readdir(dir)).sort();
  expect(onDisk).toContain(audio);
  expect(onDisk).toContain(cover);
  // Nothing half-written was left behind.
  expect(onDisk.filter((name) => name.includes(".part-"))).toEqual([]);

  // And the record is what turns the hex name into a song.
  const meta = await readTrackMeta(dir);
  expect(meta[audio]?.title).toBe("Bu Partide Yalnızsın");
  expect(meta[audio]?.artist).toBe("Lin Pesto");
  expect(meta[audio]?.coverFile).toBe(cover);
  expect(meta[audio]?.externalId).toBe(PHONE_LIST[0].externalId);
  // Copied verbatim, so a like made on the phone names this same song.
  expect(meta[audio]?.libraryId).toBe(PHONE_LIST[0].libraryId);

  transferJobs.clear();
});

test("a source that disappears mid-run stops the transfer instead of grinding on", async () => {
  // What actually happened: the phone left Wi-Fi at song 37 of 724. Every
  // remaining copy failed in turn, each waiting out its own timeout, while
  // the screen said "copying" and the count sat still. The run has to notice
  // the device is gone and say so.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-drop-"));
  const list = Array.from({ length: 40 }, (_, index) => ({
    fileName: `track-${index}.mp3`,
    title: `Track ${index}`,
  }));

  let served = 0;
  let attemptsAfterDrop = 0;
  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify(list), { status: 200 });
    }
    // The device answers for two songs, then vanishes from the network.
    if (served >= 2) {
      attemptsAfterDrop += 1;
      throw new TypeError("fetch failed");
    }
    if (url.includes("/api/media")) {
      served += 1;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });

  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  expect(job.state).toBe("error");
  expect(job.error).toContain("baglantisi koptu");
  expect(job.copied).toBe(2);
  // The whole point: it gave up rather than trying all 40.
  expect(job.failed).toBe(1);
  expect(attemptsAfterDrop).toBeLessThan(5);

  // What did arrive stays, and nothing half-written is left over.
  const onDisk = await fs.readdir(dir);
  expect(onDisk.filter((name) => name.endsWith(".mp3"))).toHaveLength(2);
  expect(onDisk.filter((name) => name.includes(".part-"))).toEqual([]);

  transferJobs.clear();
});

test("a few bad tracks in a healthy run do not stop it", async () => {
  // The opposite case, and the reason the rule is "in a row" rather than "at
  // all": individual unreadable files must not end a long transfer.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-bad-tracks-"));
  const list = Array.from({ length: 10 }, (_, index) => ({
    fileName: `track-${index}.mp3`,
    title: `Track ${index}`,
  }));

  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify(list), { status: 200 });
    }
    // Every third song is broken, but the device answers throughout.
    const match = /track-(\d+)\.mp3/.exec(decodeURIComponent(url));
    if (match && Number(match[1]) % 3 === 0) {
      return new Response("no", { status: 404 });
    }
    if (url.includes("/api/media")) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });

  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  expect(job.state).toBe("done");
  expect(job.failed).toBe(4);
  expect(job.copied).toBe(6);

  transferJobs.clear();
});

test("a track whose cover is cut off is not published without it", async () => {
  // The reported case: the connection dropped while the last song's cover was
  // in flight. The song appeared, permanently pictureless, and a second run
  // skipped it because the file was already there with a finished-looking
  // record. It must not be published at all until both halves are here.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-cover-cut-"));
  const track = {
    fileName: "Billie Jean - Michael Jackson.webm",
    title: "Billie Jean",
    artist: "Michael Jackson",
    album: "Thriller",
    coverFile: "Billie Jean - Michael Jackson.jpg",
    libraryId: "aa11bb22-cc33-4d44-9e55-66f77a88b999",
  };

  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify([track]), { status: 200 });
    }
    if (url.includes(encodeURIComponent(track.coverFile))) {
      // The network goes away exactly here.
      throw new TypeError("fetch failed");
    }
    if (url.includes(encodeURIComponent(track.fileName))) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  // Nothing of that song is on disk: no audio, no staging file, no record.
  const onDisk = await fs.readdir(dir);
  expect(onDisk).not.toContain(track.fileName);
  expect(onDisk.filter((name) => name.includes(".part-"))).toEqual([]);
  const meta = await readTrackMeta(dir);
  expect(meta[track.fileName]).toBeUndefined();
  expect(job.copied).toBe(0);

  transferJobs.clear();
});

test("a song the source has no cover for still arrives", async () => {
  // The other side of the same coin: "no such image" is an answer, not a
  // failure, so the song must come through with its title and no art.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-cover-absent-"));
  const track = {
    fileName: "Coverless - Someone.webm",
    title: "Coverless",
    artist: "Someone",
    coverFile: "Coverless - Someone.jpg",
    libraryId: "bb22cc33-dd44-4e55-8f66-77a88b99c000",
  };

  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify([track]), { status: 200 });
    }
    if (url.includes(encodeURIComponent(track.coverFile))) {
      return new Response("gone", { status: 404 });
    }
    if (url.includes(encodeURIComponent(track.fileName))) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  expect(job.state).toBe("done");
  expect(job.copied).toBe(1);
  const meta = await readTrackMeta(dir);
  expect(meta[track.fileName]?.title).toBe("Coverless");
  expect(meta[track.fileName]?.coverFile).toBeUndefined();

  transferJobs.clear();
});

test("a re-run gives a pictureless song its cover back without moving its id", async () => {
  // The repair path for damage already done: a song that landed coverless is
  // on disk, so the copy pass skips it and nothing would ask for the art
  // again. The re-run has to heal it - and must not disturb the id, or the
  // likes and playlists pointing at that song would be orphaned.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-heal-"));
  const track = {
    fileName: "Billie Jean - Michael Jackson.webm",
    title: "Billie Jean",
    artist: "Michael Jackson",
    album: "Thriller",
    coverFile: "Billie Jean - Michael Jackson.jpg",
    libraryId: "aa11bb22-cc33-4d44-9e55-66f77a88b999",
  };

  // The state an interrupted run left: audio and record here, no cover.
  await fs.writeFile(path.join(dir, track.fileName), "audio");
  await saveTrackMetaEntry(
    track.fileName,
    {
      title: track.title,
      artist: track.artist,
      album: track.album,
      libraryId: track.libraryId,
      updatedAt: 1,
    },
    dir,
  );

  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify([track]), { status: 200 });
    }
    if (url.includes(encodeURIComponent(track.coverFile))) {
      return new Response(new Uint8Array([9, 9, 9]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  expect(job.state).toBe("done");
  // Nothing was re-copied; the song was already here.
  expect(job.copied).toBe(0);

  const meta = await readTrackMeta(dir);
  expect(meta[track.fileName]?.coverFile).toBe(track.coverFile);
  expect(await fs.readdir(dir)).toContain(track.coverFile);
  // The id the library keys likes and playlists on is untouched.
  expect(meta[track.fileName]?.libraryId).toBe(track.libraryId);
  expect(meta[track.fileName]?.title).toBe("Billie Jean");

  transferJobs.clear();
});

test("a transfer brings the songs, the likes, the lists and the keys", async () => {
  // The complaint this was written for: songs arrived and everything else
  // stayed behind. One run, everything checked on disk afterwards.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-whole-"));
  const phoneTrack = {
    fileName: "04dcd25c8cdf4cceabb185b056e11337.webm",
    title: "Bu Partide Yalnızsın",
    artist: "Lin Pesto",
    album: "SON",
    coverFile: "04dcd25c8cdf4cceabb185b056e11337.jpg",
    libraryId: "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a001",
  };
  const likedId = `download-${phoneTrack.libraryId}`;
  const phoneLibrary = {
    state: {
      likedIds: [likedId],
      playlists: [
        { id: "gym", name: "Gym", createdAt: 10, trackIds: [likedId] },
      ],
      removedTrackIds: [],
      externalTracks: [],
    },
  };
  const phoneBundle = {
    bundle: {
      spotify: { clientId: "a".repeat(32), clientSecret: "b".repeat(32) },
      youtube: { apiKey: "AIza" + "c".repeat(35) },
      audioFormat: "aac",
      // Per-song remix profiles and play counts: the parts that make the new
      // device sound and rank like the old one.
      trackRemix: { [`download-${"b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a001"}`]: { speed: 0.85, reverb: 0.3, bass: 0.4 } },
      history: { [`download-${"b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a001"}`]: { count: 12, lastPlayed: 1700000000000 } },
    },
  };

  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) {
      return new Response(JSON.stringify([phoneTrack]), { status: 200 });
    }
    if (url.includes("/api/library")) {
      return new Response(JSON.stringify(phoneLibrary), { status: 200 });
    }
    if (url.includes("/api/device-keys")) {
      return new Response(JSON.stringify(phoneBundle), { status: 200 });
    }
    if (url.includes(encodeURIComponent(phoneTrack.coverFile))) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    if (url.includes(encodeURIComponent(phoneTrack.fileName))) {
      return new Response(new Uint8Array([4, 5, 6]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  expect(job.state).toBe("done");
  expect(job.copied).toBe(1);

  // The song, titled, with its art.
  const meta = await readTrackMeta(dir);
  expect(meta[phoneTrack.fileName]?.title).toBe("Bu Partide Yalnızsın");
  expect(meta[phoneTrack.fileName]?.coverFile).toBe(phoneTrack.coverFile);

  // The like and the list, naming that same song.
  expect(job.libraryMerged).toBe(true);
  const library = await readLibraryFile(dir);
  expect(library?.likedIds).toContain(likedId);
  expect(library?.playlists.map((list) => list.name)).toContain("Gym");
  expect(library?.playlists[0].trackIds).toContain(likedId);

  // And the keys, waiting for the page to adopt them.
  expect(job.settingsState).toBe("pulled");
  const bundle = (await readSharedSettings(dir)) as Record<string, unknown> | null;
  // An older phone may still send Spotify keys; search needs none, so they are not kept.
  expect(bundle?.spotify).toBeUndefined();
  expect((bundle?.youtube as { apiKey: string }).apiKey).toBe("AIza" + "c".repeat(35));
  expect(bundle?.audioFormat).toBe("aac");
  // The per-song remix profile and the play count travel in the same bundle;
  // the page adopts them when it reads it back.
  const remix = (bundle?.trackRemix as Record<string, { speed: number }>)[likedId];
  expect(remix?.speed).toBe(0.85);
  const plays = (bundle?.history as Record<string, { count: number }>)[likedId];
  expect(plays?.count).toBe(12);

  transferJobs.clear();
});

test("a source with nothing staged is not treated as a failure", async () => {
  // Most transfers are music only; that must read as ordinary, not broken.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-nokeys-"));
  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) return new Response("[]", { status: 200 });
    if (url.includes("/api/library")) {
      return new Response(JSON.stringify({ state: { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] } }), { status: 200 });
    }
    if (url.includes("/api/device-keys")) return new Response(JSON.stringify({ bundle: null }), { status: 200 });
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");

  expect(job.state).toBe("done");
  expect(job.settingsState).toBe("not_staged");
  expect(job.settingsError ?? null).toBeNull();

  transferJobs.clear();
});

test("a run stopped by refused tracks says why and still brings the lists", async () => {
  // Five refusals in a row end the run, but the device is still there: the
  // reason must be on screen, and the two songs that arrived keep their likes.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-refused-"));
  const list = Array.from({ length: 8 }, (_, index) => ({
    fileName: `track-${index}.mp3`,
    title: `Track ${index}`,
    libraryId: `lib-${index}`,
  }));
  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) return new Response(JSON.stringify(list), { status: 200 });
    if (url.includes("/api/library")) {
      return new Response(
        JSON.stringify({ state: { likedIds: ["download-lib-0"], playlists: [], removedTrackIds: [], externalTracks: [] } }),
        { status: 200 },
      );
    }
    if (url.includes("/api/device-keys")) return new Response(JSON.stringify({ bundle: null }), { status: 200 });
    const match = /track-(\d+)\.mp3/.exec(decodeURIComponent(url));
    if (match && Number(match[1]) >= 2) return new Response("no", { status: 403 });
    if (url.includes("/api/media")) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  // Wait for the run to finish, not merely for the state to leave "running":
  // the state turns "error" before the library merge is written, so polling it
  // alone could read `libraryMerged` while it is still unset.
  await expect.poll(() => job.finishedAt, { timeout: 15_000 }).not.toBeNull();

  expect(job.state).toBe("error");
  expect(job.copied).toBe(2);
  expect(job.lastError).toBe("HTTP 403");
  expect(job.error).toContain("HTTP 403");
  expect(job.libraryMerged).toBe(true);
  const library = (await readLibraryFile(dir)) as { likedIds?: string[] } | null;
  expect(library?.likedIds).toContain("download-lib-0");

  transferJobs.clear();
});

test("a refused track carries the source's reason, not a bare status", async () => {
  // A 671 MB video on the phone came back as "HTTP 404" and nothing else:
  // a missing file and one too big for the source looked the same.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-reason-"));
  const list = [
    { fileName: "small.mp3", title: "Small", libraryId: "lib-small" },
    { fileName: "huge.mp4", title: "Huge", libraryId: "lib-huge", video: true },
  ];
  const serve: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/media/list")) return new Response(JSON.stringify(list), { status: 200 });
    if (url.includes("/api/library")) {
      return new Response(
        JSON.stringify({ state: { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] } }),
        { status: 200 },
      );
    }
    if (url.includes("/api/device-keys")) return new Response(JSON.stringify({ bundle: null }), { status: 200 });
    if (decodeURIComponent(url).includes("huge.mp4")) {
      return new Response(JSON.stringify({ error: "Dosya cok buyuk." }), { status: 413 });
    }
    if (url.includes("/api/media")) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    return new Response("{}", { status: 200 });
  };

  transferJobs.clear();
  const id = reserveTransfer("http://phone:3401");
  const job = startTransfer(id!, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.finishedAt, { timeout: 15_000 }).not.toBeNull();

  expect(job.state).toBe("done");
  expect(job.copied).toBe(1);
  expect(job.failed).toBe(1);
  expect(job.lastError).toBe("HTTP 413: Dosya cok buyuk.");

  transferJobs.clear();
});
