import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  TRANSFER_MANIFEST_ENTRY,
  TRANSFER_MAX_AUDIO_BYTES,
  cleanTransferSettings,
  createTransferArchiveStream,
  planTransferArchive,
  summarizeTransferPlan,
} from "../src/lib/transfer-archive";
import type { Track } from "../src/lib/types";

function readTar(bytes: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) =>
      header.subarray(start, start + length).toString("ascii").split("\0")[0].trim();
    const size = parseInt(field(124, 12), 8);
    const unsigned = Buffer.from(header);
    unsigned.fill(0x20, 148, 156);
    expect(unsigned.reduce((sum, byte) => sum + byte, 0)).toBe(parseInt(field(148, 8), 8));
    entries.set(field(0, 100), bytes.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const CATALOG: Track[] = [
  {
    id: "ben-boyleyim",
    title: "Ben Böyleyim",
    artist: "Ayten Alpman",
    album: "Türkçe Klasikler",
    duration: 202,
    cover: "/covers/demo-01.svg",
    source: "library",
    url: "/api/media?f=ben-boyleyim.mp3",
  },
];

test("send-to-iPhone archive carries audio, covers, metadata, library and settings", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-transfer-"));
  try {
    const songA = Buffer.from(Array.from({ length: 1500 }, (_, index) => index % 251));
    fs.writeFileSync(path.join(dir, "Şarkı A.m4a"), songA);
    fs.writeFileSync(path.join(dir, "kapak-a.jpg"), Buffer.alloc(700, 7));
    fs.writeFileSync(path.join(dir, "loose.mp3"), Buffer.alloc(900, 3));
    fs.writeFileSync(path.join(dir, "loose.png"), Buffer.alloc(300, 4));
    fs.writeFileSync(path.join(dir, "hidden.m4a"), Buffer.alloc(600, 5));
    fs.writeFileSync(path.join(dir, "ben-boyleyim.mp3"), Buffer.alloc(800, 6));
    fs.writeFileSync(path.join(dir, "huge.flac"), "");
    fs.truncateSync(path.join(dir, "huge.flac"), TRANSFER_MAX_AUDIO_BYTES + 1);
    fs.writeFileSync(path.join(dir, ".turkify-meta.json"), JSON.stringify({
      "Şarkı A.m4a": {
        title: "Şarkı A",
        artist: "Sanatçı",
        album: "Albüm",
        origin: "youtube",
        externalId: "youtube-abc",
        libraryId: "lib-a",
        coverFile: "kapak-a.jpg",
        updatedAt: 1,
      },
      "hidden.m4a": { title: "Gizli", artist: "", album: "", libraryId: "lib-hidden", updatedAt: 1 },
    }));
    const library = {
      version: 1,
      likedIds: ["download-lib-a", "ben-boyleyim"],
      playlists: [{ id: "p1", name: "Yol", trackIds: ["disk-loose.mp3", "download-lib-a"], createdAt: 1 }],
      removedTrackIds: ["download-lib-hidden"],
      externalTracks: [],
    };
    fs.writeFileSync(path.join(dir, ".turkify-library.json"), JSON.stringify(library));

    const plan = await planTransferArchive(dir, CATALOG);
    expect(summarizeTransferPlan(plan)).toEqual({
      tracks: 3,
      covers: 2,
      bytes: 1500 + 700 + 900 + 300 + 800,
      skippedLarge: 1,
    });

    const settings = cleanTransferSettings({
      spotify: { clientId: "0123456789abcdef0123456789abcdef", clientSecret: "  secret-value-1234  " },
      youtube: { apiKey: "not-a-key" },
      audioFormat: "opus",
      eq: [1, 2, 3, 4, 5, 6, 7, 99],
      remix: { speed: 1.2, reverb: 0.3, bass: 0 },
      trackRemix: {
        "download-lib-a": { speed: 0.9, reverb: 0.5, bass: 0.2 },
        untouched: { speed: 1, reverb: 0, bass: 0 },
      },
      history: {
        "download-lib-a": { count: 3, lastPlayed: 10 },
        broken: { count: -1, lastPlayed: 1 },
      },
      wrappedYearly: {
        "2026": {
          tracks: { "download-lib-a": { plays: 3, seconds: 180, lastPlayed: 10 } },
          nonMusicSeconds: 45,
          hours: Array(24).fill(0),
          months: Array(12).fill(0),
        },
      },
      wrappedAge: { "2026": 27 },
      wrappedMetaCache: {
        version: 1,
        entries: { "download-lib-a": { meta: null, fetchedAt: Date.now() } },
      },
    });
    expect(settings).toMatchObject({
      audioFormat: "opus",
      eq: [1, 2, 3, 4, 5, 6, 7, 20],
      remix: { speed: 1.2, reverb: 0.3, bass: 0 },
      trackRemix: { "download-lib-a": { speed: 0.9, reverb: 0.5, bass: 0.2 } },
      history: { "download-lib-a": { count: 3, lastPlayed: 10 } },
      wrappedYearly: {
        "2026": {
          tracks: { "download-lib-a": { plays: 3, seconds: 180, lastPlayed: 10 } },
          nonMusicSeconds: 45,
        },
      },
      wrappedAge: { "2026": 27 },
    });
    expect(settings.wrappedMetaCache?.entries["download-lib-a"]?.meta).toBeNull();

    const { stream, size } = createTransferArchiveStream(plan, settings, Date.UTC(2026, 8, 14));
    const bytes = await collect(stream);
    expect(bytes.length).toBe(size);
    expect(bytes.length % 512).toBe(0);

    const entries = readTar(bytes);
    const manifest = JSON.parse(entries.get(TRANSFER_MANIFEST_ENTRY)!.toString("utf8"));
    expect(manifest.format).toBe("turkify-transfer");
    expect(manifest.version).toBe(1);
    expect(manifest.settings).toEqual(settings);
    expect(manifest.library.likedIds).toEqual(library.likedIds);
    expect(manifest.library.playlists[0].trackIds).toEqual(["disk-loose.mp3", "download-lib-a"]);

    const byName = new Map(manifest.tracks.map((track: { fileName: string }) => [track.fileName, track]));
    expect([...byName.keys()].sort()).toEqual(["ben-boyleyim.mp3", "loose.mp3", "Şarkı A.m4a"].sort());

    const trackA = byName.get("Şarkı A.m4a") as Record<string, unknown> & { entry: string; cover: { entry: string } };
    expect(trackA).toMatchObject({
      trackId: "download-lib-a",
      title: "Şarkı A",
      artist: "Sanatçı",
      album: "Albüm",
      origin: "youtube",
      externalId: "youtube-abc",
      libraryId: "lib-a",
      size: 1500,
      cover: { fileName: "kapak-a.jpg", size: 700 },
    });
    expect(entries.get(trackA.entry)!.equals(songA)).toBe(true);
    expect(entries.get(trackA.cover.entry)!.equals(Buffer.alloc(700, 7))).toBe(true);

    const loose = byName.get("loose.mp3") as { trackId: string; title: string; cover: { fileName: string; entry: string } };
    expect(loose.trackId).toBe("disk-loose.mp3");
    expect(loose.title).toBe("loose");
    expect(loose.cover.fileName).toBe("loose.png");
    expect(entries.get(loose.cover.entry)!.length).toBe(300);

    expect(byName.get("ben-boyleyim.mp3")).toMatchObject({
      trackId: "ben-boyleyim",
      title: "Ben Böyleyim",
      artist: "Ayten Alpman",
      duration: 202,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that vanishes mid-export keeps the archive aligned", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-transfer-"));
  try {
    fs.writeFileSync(path.join(dir, "first.m4a"), Buffer.alloc(1000, 1));
    fs.writeFileSync(path.join(dir, "second.m4a"), Buffer.alloc(513, 2));
    const plan = await planTransferArchive(dir, []);
    fs.rmSync(path.join(dir, "first.m4a"));

    const { stream, size } = createTransferArchiveStream(plan, {});
    const bytes = await collect(stream);
    expect(bytes.length).toBe(size);
    const entries = readTar(bytes);
    const manifest = JSON.parse(entries.get(TRANSFER_MANIFEST_ENTRY)!.toString("utf8"));
    const second = manifest.tracks.find((track: { fileName: string }) => track.fileName === "second.m4a");
    expect(entries.get(second.entry)!.equals(Buffer.alloc(513, 2))).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty or missing music folder still exports settings", async () => {
  const plan = await planTransferArchive(path.join(os.tmpdir(), "turkify-transfer-missing-folder"), []);
  expect(summarizeTransferPlan(plan)).toEqual({ tracks: 0, covers: 0, bytes: 0, skippedLarge: 0 });
  // Nothing stored in the browser must not turn into settings the phone would adopt.
  expect(cleanTransferSettings({ spotify: null, youtube: null, audioFormat: null, eq: null, remix: null })).toEqual({});
  const { stream, size } = createTransferArchiveStream(plan, { youtube: { apiKey: `AIza${"x".repeat(35)}` } });
  const entries = readTar(await collect(stream));
  expect(size).toBeGreaterThan(0);
  expect(JSON.parse(entries.get(TRANSFER_MANIFEST_ENTRY)!.toString("utf8")).settings.youtube.apiKey).toHaveLength(39);
});

/**
 * A file that exists but will not open must fail the export, not arrive as
 * silent zeros the receiving phone cannot tell from a real track.
 *
 * Repro for BUG-57: the file is held exclusively (Windows `FileShare.None`
 * via PowerShell; mode 000 on POSIX) while the archive streams, so `open`
 * fails with EBUSY/EACCES - an error the swallowing build turned into a full
 * zero-filled entry, and this build must instead reject.
 */
test("a file that exists but cannot be opened fails the export instead of zeros", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-transfer-locked-"));
  const locked = path.join(dir, "locked.m4a");
  fs.writeFileSync(locked, Buffer.alloc(1000, 9));
  fs.writeFileSync(path.join(dir, "open.m4a"), Buffer.alloc(512, 2));
  const plan = await planTransferArchive(dir, []);
  expect(summarizeTransferPlan(plan).bytes).toBe(1512);

  let release: () => Promise<void>;
  if (process.platform === "win32") {
    const sentinel = path.join(os.tmpdir(), `turkify-lock-${process.pid}-${Date.now()}`);
    const escaped = locked.replace(/'/g, "''");
    const escapedSentinel = sentinel.replace(/'/g, "''");
    const child = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `$f=[IO.File]::Open('${escaped}','Open','Read','None'); [IO.File]::WriteAllText('${escapedSentinel}','x'); Start-Sleep -Seconds 60; $f.Close()`,
      ],
      { stdio: "ignore" },
    );
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(sentinel)) {
      if (Date.now() > deadline) throw new Error("lock was never acquired");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    release = async () => {
      child.kill();
      await new Promise((resolve) => setTimeout(resolve, 200));
      fs.rmSync(sentinel, { force: true });
    };
  } else {
    fs.chmodSync(locked, 0o000);
    release = async () => {
      fs.chmodSync(locked, 0o644);
    };
  }

  try {
    const { stream, size } = createTransferArchiveStream(plan, {});
    // Size is promised up front; the failure surfaces while streaming.
    expect(size).toBeGreaterThan(0);
    await expect(collect(stream)).rejects.toThrow();
  } finally {
    await release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
