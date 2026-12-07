import { expect, test } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";

import {
  getFlexibleDurationTolerance,
  parseYoutubeCandidates,
  pickBestCandidate,
  sanitizeSearchTitle,
  type YoutubeCandidate,
} from "../src/lib/external-audio";
import {
  cancelAllFormatWork,
  enqueueFormatProbes,
  formatQueueKeys,
  resetFormatQueue,
} from "../src/lib/format-queue";
import { moveClaimingName } from "../src/lib/musics-dir";
import { shouldUseBestaudioFallback } from "../src/lib/stream-resolve";
import { cookiesFilePath, isCookieError } from "../src/lib/yt-dlp-auth";

test("Y-09: missing, empty and unreadable cookie files fall back to anonymous", async () => {
  const previousData = process.env.TURKIFY_DATA_DIR;
  const previousCookies = process.env.TURKIFY_COOKIES;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-cookie-"));
  try {
    process.env.TURKIFY_DATA_DIR = dir;
    delete process.env.TURKIFY_COOKIES;
    expect(cookiesFilePath()).toBeNull();

    const cookie = path.join(dir, "cookies.txt");
    await fs.promises.writeFile(cookie, "");
    expect(cookiesFilePath()).toBeNull();

    await fs.promises.writeFile(cookie, "# Netscape HTTP Cookie File\n");
    expect(cookiesFilePath()).toBe(cookie);

    process.env.TURKIFY_COOKIES = path.join(dir, "does-not-exist.txt");
    expect(cookiesFilePath()).toBe(cookie);
  } finally {
    if (previousData === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previousData;
    if (previousCookies === undefined) delete process.env.TURKIFY_COOKIES;
    else process.env.TURKIFY_COOKIES = previousCookies;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("Y-09: cookie parse failures are recognised, ordinary errors are not", () => {
  expect(isCookieError("ERROR: cookie file is invalid Netscape format")).toBe(true);
  expect(isCookieError("ERROR: unable to parse cookie file")).toBe(true);
  expect(isCookieError("ERROR: Video unavailable")).toBe(false);
});

test("Y-12: only a format-unavailable failure retries with bestaudio", () => {
  const output = "ERROR: Requested format is not available";
  expect(shouldUseBestaudioFallback(output, "bestaudio[acodec=opus]")).toBe(true);
  expect(shouldUseBestaudioFallback(output, "bestaudio")).toBe(false);
  expect(shouldUseBestaudioFallback("HTTP Error 403", "bestaudio[acodec=opus]")).toBe(false);
});

test("Y-18: candidates carry title/channel and unwanted versions are filtered", () => {
  const parsed = parseYoutubeCandidates(
    "karaoke0001|180|Song (Karaoke Version)|Cover Channel\noriginal001|181|Song|Artist\n",
  );
  expect(parsed[0]).toMatchObject({ id: "karaoke0001", title: "Song (Karaoke Version)" });
  expect(parsed[1]).toMatchObject({ id: "original001", channel: "Artist" });

  const candidates: YoutubeCandidate[] = [
    { id: "karaoke0001", duration: 180, title: "Song (Karaoke Version)", channel: "Cover" },
    { id: "instrum0001", duration: 180, title: "Song (Instrumental)", channel: "Cover" },
    { id: "original001", duration: 181, title: "Song", channel: "Artist" },
  ];
  expect(pickBestCandidate(candidates, 180, "Song Artist")?.id).toBe("original001");
});

test("Y-18: duration tolerance scales and search titles are cleaned", () => {
  expect(getFlexibleDurationTolerance(30)).toBe(4);
  expect(getFlexibleDurationTolerance(180)).toBe(7);
  expect(getFlexibleDurationTolerance(600)).toBe(18);
  expect(sanitizeSearchTitle("Bohemian Rhapsody - Remastered 2011")).toBe("Bohemian Rhapsody");
  expect(sanitizeSearchTitle("Levitating (feat. DaBaby)")).toBe("Levitating");
  expect(sanitizeSearchTitle("Title: Subtitle")).toBe("Title Subtitle");
});

test("L12: a source delete failure does not claim a second destination", async () => {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-move-"));
  const dir = path.join(base, "Musics");
  await fs.promises.mkdir(dir, { recursive: true });
  const source = path.join(base, "source.mp3");
  await fs.promises.writeFile(source, "audio");

  const originalRm = fs.promises.rm;
  (fs.promises as { rm: typeof fs.promises.rm }).rm = async (target, options) => {
    if (path.resolve(String(target)) === path.resolve(source)) {
      const error = new Error("locked") as NodeJS.ErrnoException;
      error.code = "EPERM";
      throw error;
    }
    return originalRm(target, options);
  };
  try {
    const name = await moveClaimingName(source, dir, "song.mp3");
    expect(name).toBe("song.mp3");
    expect(await fs.promises.readFile(path.join(dir, "song.mp3"), "utf8")).toBe("audio");
    expect(await fs.promises.readdir(dir)).toEqual(["song.mp3"]);
  } finally {
    (fs.promises as { rm: typeof fs.promises.rm }).rm = originalRm;
    await fs.promises.rm(base, { recursive: true, force: true });
  }
});

test("S-07: an old probe cannot delete or notify a new subscriber for the same key", async () => {
  resetFormatQueue();
  const originalFetch = globalThis.fetch;
  const resolvers: Array<(response: Response) => void> = [];
  globalThis.fetch = ((_input: unknown, _init?: unknown) =>
    new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    })) as typeof fetch;
  const seen: string[] = [];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  try {
    const target = { id: "video-1", source: "youtube" as const, videoId: "abc123" };
    const unsubscribeOld = enqueueFormatProbes([target], "opus", () => seen.push("old"));
    await tick();
    expect(resolvers.length).toBe(1);

    cancelAllFormatWork();
    expect(formatQueueKeys()).toEqual([]);

    const unsubscribeNew = enqueueFormatProbes([target], "opus", () => seen.push("new"));
    await tick();
    expect(resolvers.length).toBe(2);

    resolvers[0]!(new Response(JSON.stringify({ codec: "opus", bitrate: 128 }), { status: 200 }));
    await tick();
    expect(seen).toEqual([]);

    resolvers[1]!(new Response(JSON.stringify({ codec: "opus", bitrate: 128 }), { status: 200 }));
    await tick();
    expect(seen).toEqual(["new"]);

    unsubscribeOld();
    unsubscribeNew();
  } finally {
    globalThis.fetch = originalFetch;
    resetFormatQueue();
  }
});