import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  fetchRemoteTracks,
  localFileNames,
  pendingTransfers,
  safeTransferName,
  sweepPartials,
} from "../src/lib/transfer";

test("a file name from another machine cannot escape the Musics folder", () => {
  // The name arrives over the network. Even from a paired device it is input.
  expect(safeTransferName("../../../etc/passwd.mp3")).toBeNull();
  expect(safeTransferName("..\..\windows\system32\evil.mp3")).toBeNull();
  expect(safeTransferName("sub/dir/track.mp3")).toBeNull();
  expect(safeTransferName(".turkify-library.json")).toBeNull();
  expect(safeTransferName(".hidden.mp3")).toBeNull();
  expect(safeTransferName("track.exe")).toBeNull();
  expect(safeTransferName("track.mp3\u0000.exe")).toBeNull();
  expect(safeTransferName("")).toBeNull();
  expect(safeTransferName(null)).toBeNull();

  // Ordinary names, including Turkish characters and spaces, come through.
  expect(safeTransferName("Kaybolan Yıllar - Sezen Aksu.webm")).toBe("Kaybolan Yıllar - Sezen Aksu.webm");
  expect(safeTransferName("  Son Arzum - Skapova.m4a  ")).toBe("Son Arzum - Skapova.m4a");
});

test("only the tracks this device is missing get queued", () => {
  const remote = [
    { fileName: "a.mp3" },
    { fileName: "b.m4a" },
    { fileName: "c.opus" },
    { fileName: "b.m4a" }, // listed twice on the other side
    { fileName: "cover.jpg" }, // not audio
  ];
  const local = new Set(["a.mp3"]);
  const pending = pendingTransfers(remote, local);
  expect(pending.map((t) => t.fileName)).toEqual(["b.m4a", "c.opus"]);
});

test("a name already here is matched whatever its capitalisation", () => {
  const pending = pendingTransfers([{ fileName: "Track.MP3" }], new Set(["track.mp3"]));
  expect(pending).toHaveLength(0);
});

test("the local folder is read without blowing up when it does not exist", async () => {
  const missing = path.join(os.tmpdir(), `turkify-absent-${Date.now()}`);
  expect((await localFileNames(missing)).size).toBe(0);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-transfer-"));
  await fs.writeFile(path.join(dir, "One.mp3"), "x");
  await fs.writeFile(path.join(dir, ".turkify-meta.json"), "{}");
  const names = await localFileNames(dir);
  expect(names.has("one.mp3")).toBe(true);
});

test("a main device that refuses says so in words the user can act on", async () => {
  const refuse: typeof fetch = async () => new Response("no", { status: 403 });
  await expect(fetchRemoteTracks("http://pc:3400", undefined, refuse)).rejects.toThrow(
    /eslesme adresiyle yeniden ekle/i,
  );
});

test("junk entries in the remote list are dropped, good ones kept", async () => {
  const listing: typeof fetch = async () =>
    new Response(
      JSON.stringify([
        { fileName: "good.mp3", title: "Good", artist: "A" },
        { fileName: "../escape.mp3" },
        { fileName: "notes.txt" },
        "nonsense",
        null,
      ]),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  const tracks = await fetchRemoteTracks("http://pc:3400", "tok", listing);
  expect(tracks).toHaveLength(1);
  expect(tracks[0]).toMatchObject({ fileName: "good.mp3", title: "Good", artist: "A" });
});

test("only one transfer can hold the slot, however many clicks arrive", async () => {
  const { reserveTransfer, releaseTransfer, runningTransfer, transferJobs } = await import(
    "../src/lib/transfer"
  );
  transferJobs.clear();

  // Two clicks landing in the same tick: the second must get nothing.
  const first = reserveTransfer("http://pc:3400");
  const second = reserveTransfer("http://pc:3400");
  expect(first).not.toBeNull();
  expect(second).toBeNull();
  expect(runningTransfer()?.id).toBe(first);

  // Once the first is done the slot frees up again.
  releaseTransfer(first!);
  expect(runningTransfer()).toBeNull();
  expect(reserveTransfer("http://pc:3400")).not.toBeNull();
  transferJobs.clear();
});

test("a second run copies nothing, because everything is already here", () => {
  // Idempotence is what makes pressing the button twice harmless: the second
  // pass compares against the folder as it now stands.
  const remote = [{ fileName: "a.mp3" }, { fileName: "b.m4a" }];
  const afterFirstRun = new Set(["a.mp3", "b.m4a"]);
  expect(pendingTransfers(remote, afterFirstRun)).toHaveLength(0);

  // And a track added on the main device since then is picked up on its own.
  const withNewTrack = [...remote, { fileName: "c.opus" }];
  expect(pendingTransfers(withNewTrack, afterFirstRun).map((t) => t.fileName)).toEqual(["c.opus"]);
});

test("a track with different file name but same externalId is not queued", () => {
  // Windows names by title-artist, APK by random hex: same song, other name.
  const remote = [{ fileName: "Tarkan - Dudu.m4a", externalId: "youtube-xyz" }];
  const local = new Set(["9f3a.m4a"]);
  const localExternalIds = new Set(["youtube-xyz"]);
  expect(pendingTransfers(remote, local, localExternalIds)).toHaveLength(0);
});

test("same externalId listed twice remotely is queued once", () => {
  const remote = [
    { fileName: "Tarkan - Dudu.m4a", externalId: "youtube-xyz" },
    { fileName: "Tarkan - Dudu1.m4a", externalId: "youtube-xyz" },
  ];
  expect(pendingTransfers(remote, new Set())).toHaveLength(1);
});

test("an interrupted copy leaves nothing the library would read", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-partials-"));
  // What a process killed mid-copy leaves behind: the staging name this
  // module writes, `<target>.part-<pid>-<uuid>`.
  await fs.writeFile(path.join(dir, "Song.mp3.part-1234-abcdabcd-1234-1234-1234-123456789012"), "half");
  await fs.writeFile(path.join(dir, "Other.webm.part-9-abcdabcd-1234-1234-1234-123456789012"), "half");
  // Real tracks and bookkeeping must survive the sweep untouched.
  await fs.writeFile(path.join(dir, "Song.mp3"), "whole");
  await fs.writeFile(path.join(dir, ".turkify-meta.json"), "{}");

  // A half file could never be taken for a track anyway: every name is gated
  // on an audio extension, and ".part-…" is not one. `/api/media/list` skips
  // it for the same reason, so the sweep is about disk space, not safety.
  expect(safeTransferName("Song.mp3.part-1234-abcdabcd-1234-1234-1234-123456789012")).toBeNull();

  expect(await sweepPartials(dir)).toBe(2);

  const left = (await fs.readdir(dir)).sort();
  expect(left).toEqual([".turkify-meta.json", "Song.mp3"]);
});

test("sweeping a folder that is not there is not an error", async () => {
  const missing = path.join(os.tmpdir(), `turkify-absent-${Date.now()}`);
  expect(await sweepPartials(missing)).toBe(0);
});
