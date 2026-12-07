import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";

import { GET } from "../src/app/api/suggest/route";

test("the suggestion upstream is aborted when the client disconnects", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const seen: { signal?: AbortSignal } = {};
  let rejectUpstream: (reason?: unknown) => void = () => undefined;

  globalThis.fetch = ((_input: unknown, init?: { signal?: AbortSignal }) => {
    seen.signal = init?.signal;
    return new Promise((_resolve, reject) => {
      rejectUpstream = reject;
    });
  }) as typeof fetch;

  try {
    const request = new NextRequest("http://localhost:3400/api/suggest?q=deneme", {
      signal: controller.signal,
    });
    const pending = GET(request);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seen.signal).toBeTruthy();
    expect(seen.signal?.aborted).toBe(false);

    controller.abort();
    expect(seen.signal?.aborted).toBe(true);

    rejectUpstream(new DOMException("aborted", "AbortError"));
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestions: [] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an oversized suggestion response is cut off instead of buffered whole", async () => {
  const originalFetch = globalThis.fetch;
  const chunk = new Uint8Array(64 * 1024);
  const total = 4 * 1024 * 1024;
  const limit = 256 * 1024;
  let pulled = 0;

  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= total) {
            controller.close();
            return;
          }
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
      { status: 200 },
    )) as typeof fetch;

  try {
    const response = await GET(
      new NextRequest("http://localhost:3400/api/suggest?q=oversize-suggest"),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestions: [] });
    expect(pulled).toBeLessThan(total);
    expect(pulled).toBeLessThanOrEqual(limit + chunk.byteLength * 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("normal suggestions still decode and are cached", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify(["normal-suggest-cache", ["bir", "iki"]]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const first = await GET(
      new NextRequest("http://localhost:3400/api/suggest?q=normal-suggest-cache"),
    );
    expect(await first.json()).toEqual({ suggestions: ["bir", "iki"] });

    const second = await GET(
      new NextRequest("http://localhost:3400/api/suggest?q=normal-suggest-cache"),
    );
    expect(await second.json()).toEqual({ suggestions: ["bir", "iki"] });
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});