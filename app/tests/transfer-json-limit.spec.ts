import { expect, test } from "@playwright/test";

import {
  fetchRemoteLibraryState,
  fetchRemoteSettings,
  fetchRemoteTracks,
} from "../src/lib/transfer";

const CHUNK = 64 * 1024;
const LIMIT = 8 * 1024 * 1024;

function hugeResponse(totalBytes: number): { response: Response; pulled: () => number } {
  let pulled = 0;
  const chunk = new Uint8Array(CHUNK).fill(32);
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalBytes) {
          controller.close();
          return;
        }
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
    { status: 200 },
  );
  return { response, pulled: () => pulled };
}

test("the remote track list is cut off instead of buffered whole", async () => {
  const huge = hugeResponse(12 * 1024 * 1024);
  const fetchImpl = (async () => huge.response) as typeof fetch;

  await expect(
    fetchRemoteTracks("http://phone:3401", "tok", fetchImpl, new AbortController().signal),
  ).rejects.toThrow();

  expect(huge.pulled()).toBeLessThanOrEqual(LIMIT + CHUNK * 2);
});

test("remote library and settings JSON are bounded too", async () => {
  const library = hugeResponse(12 * 1024 * 1024);
  const settings = hugeResponse(12 * 1024 * 1024);
  const signal = new AbortController().signal;

  await expect(
    fetchRemoteLibraryState("http://phone:3401", "tok", (async () => library.response) as typeof fetch, signal),
  ).rejects.toThrow();
  await expect(
    fetchRemoteSettings("http://phone:3401", "tok", (async () => settings.response) as typeof fetch, signal),
  ).rejects.toThrow();

  expect(library.pulled()).toBeLessThanOrEqual(LIMIT + CHUNK * 2);
  expect(settings.pulled()).toBeLessThanOrEqual(LIMIT + CHUNK * 2);
});