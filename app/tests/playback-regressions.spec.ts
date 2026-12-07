import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

import * as player from "../src/hooks/use-audio-player";
import * as dataDelete from "../src/lib/data-delete";
import { startEntry, type QueueState } from "../src/lib/play-queue";
import type { Track } from "../src/lib/types";

const source = fs
  .readFileSync(path.join(process.cwd(), "src", "hooks", "use-audio-player.ts"), "utf8")
  .replace(/\r\n/g, "\n");

const track = (id: string): Track => ({
  id,
  title: id,
  artist: "Fixture Artist",
  album: "Fixture Album",
  duration: 180,
  cover: "/covers/demo-01.svg",
  source: "library",
  url: `/api/media?f=${id}.mp3`,
});

test("repeat-off terminal does not wrap to the start of the fallback", () => {
  expect(source).not.toContain("?? fallback.find");
  expect(source).not.toContain("?? playableFallbackQueue.find");
  const a = track("a");
  const b = track("b");
  const c = track("c");
  expect(player.hasPlayableFallbackAfter([a, b, c], 2, "c")).toBe(false);
  expect(player.hasPlayableFallbackAfter([a, b, c], 1, "b")).toBe(true);
  expect(player.hasPlayableFallbackAfter([a, b, c], -1, "b")).toBe(true);
  expect(player.nextPlayableFallback([a, b, c], 2, "c")).toBeUndefined();
  expect(player.nextPlayableFallback([a, b, c], 0, "a")?.id).toBe("b");
  expect(player.nextPlayableFallback([a, b, c], -1, "b")?.id).toBe("a");
});

test("listening time is real elapsed time, not playback-rate scaled", () => {
  expect(source).not.toContain("elapsed * playbackRate");
  expect(source).toContain("const listened = elapsed;");
});

test("a seek made while a stream resolves is the position that gets attached", () => {
  expect(source).toContain("const plan = planSeek(seconds, el.duration, track?.duration);");
  expect(source).toContain("pendingSeekRef.current = position;");
  expect(source).toContain("el.currentTime = pendingSeekRef.current ?? resumeAt;");
});

test("an unplayable track aborts the previous resolve and clears resolving state", () => {
  const start = source.indexOf("if (!canPlayTrack(start)) {");
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("setQueue(tracks);", start);
  const block = source.slice(start, end);
  expect(block).toContain("resolveAbortRef.current?.abort()");
  expect(block).toContain("setIsResolving(false)");
});

test("adopting a general remix keeps the music speed cap", () => {
  if (source.includes("const adoptGeneralRemix")) {
    const start = source.indexOf("const adoptGeneralRemix");
    const end = source.indexOf("}, [setRemix]);", start);
    expect(source.slice(start, end)).toContain("capSongPlaybackSpeed(sanitized, current)");
  } else {
    const start = source.indexOf("const setGeneralRemix");
    const end = source.indexOf("}, [applyRemixOutput]);", start);
    expect(source.slice(start, end)).toContain("capSongPlaybackSpeed(sanitized, track)");
  }
});

test("the player listens on the cross-tab data-delete contract", () => {
  const dataDeleteSource = fs.readFileSync(
    path.join(process.cwd(), "src", "lib", "data-delete.ts"),
    "utf8",
  );
  const combined = `${source}\n${dataDeleteSource}`;
  expect(combined).toContain("turkify-data-delete");
  expect(combined).toContain("turkify:data-delete:v1");
  expect(combined).toContain("data-deleted");
  expect(source).toContain("BroadcastChannel");
  expect(source).toContain("dataDeletedRef");
});

test("deleting the playing queue row keeps the interrupted list song", () => {
  const state: QueueState<Track> = {
    entries: [
      { key: 1, track: track("x") },
      { key: 2, track: track("y") },
    ],
    pos: 0,
    active: true,
    resume: track("list-b"),
  };

  const next = player.removeQueueTrackPreservingResume(state, "x");
  expect(next.entries.map((entry) => entry.track.id)).toEqual(["y"]);
  expect(next.active).toBe(false);
  expect(next.resume?.id).toBe("list-b");

  const started = startEntry(next, 0, next.resume ?? state.entries[0]!.track);
  expect(started.resume?.id).toBe("list-b");

  const emptied = player.removeQueueTrackPreservingResume(next, "y");
  expect(emptied.entries).toEqual([]);
  expect(emptied.resume).toBeNull();
});

test("the data-delete broadcast payload matches the shared contract", async () => {
  const publish = (dataDelete as { publishDataDeleted?: (at: number, target?: unknown) => unknown })
    .publishDataDeleted;
  if (typeof publish === "function") {
    const writes: [string, string][] = [];
    const messages: unknown[] = [];
    const notice = publish(123, {
      storage: { setItem: (key: string, value: string) => writes.push([key, value]) },
      broadcast: (message: unknown) => messages.push(message),
    });
    expect(notice).toMatchObject({ type: "data-deleted", at: 123 });
    expect(writes).toEqual([["turkify:data-delete:v1", JSON.stringify({ at: 123 })]]);
    expect(messages[0]).toMatchObject({ type: "data-deleted", at: 123 });
    return;
  }

  const listen = (
    player as unknown as {
      listenForDataDelete?: (onDeleted: () => void) => () => void;
    }
  ).listenForDataDelete;
  expect(typeof listen).toBe("function");
  const listeners = new Map<string, Set<(event: { key?: string }) => void>>();
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    addEventListener: (type: string, listener: (event: { key?: string }) => void) => {
      const bucket = listeners.get(type) ?? new Set();
      bucket.add(listener);
      listeners.set(type, bucket);
    },
    removeEventListener: (type: string, listener: (event: { key?: string }) => void) => {
      listeners.get(type)?.delete(listener);
    },
  };
  try {
    const seen: string[] = [];
    const cleanup = listen!(() => seen.push("deleted"));
    const storage = [...(listeners.get("storage") ?? [])][0];
    expect(storage).toBeDefined();
    storage!({ key: "turkify:data-delete:v1" });
    expect(seen).toEqual(["deleted"]);

    const channel = new BroadcastChannel("turkify-data-delete");
    channel.postMessage({ type: "data-deleted", at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 25));
    channel.close();
    expect(seen).toEqual(["deleted", "deleted"]);
    cleanup();
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});