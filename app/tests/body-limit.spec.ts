import { expect, test } from "@playwright/test";

import { readBodyWithinLimit } from "../src/lib/body-limit";

const encoder = new TextEncoder();

function bytes(length: number, value = 97): Uint8Array {
  return new Uint8Array(length).fill(value);
}

function streamRequest(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const state = { pulls: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[state.pulls];
      state.pulls += 1;
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  return {
    state,
    request: {
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      body: stream,
      text: async () => {
        throw new Error("text() must not be used when a stream is available");
      },
    },
  };
}

test("reads a body with no Content-Length within the budget", async () => {
  const { request } = streamRequest([bytes(4), bytes(4)]);
  expect(await readBodyWithinLimit(request, 8)).toBe("aaaaaaaa");
});

test("stops reading as soon as the budget is exceeded", async () => {
  const { request, state } = streamRequest([bytes(6), bytes(6), bytes(6)]);
  expect(await readBodyWithinLimit(request, 8)).toBeNull();
  // The second chunk crosses the budget; the third is never pulled.
  expect(state.pulls).toBe(2);
});

test("an invalid Content-Length does not bypass the streaming budget", async () => {
  const { request, state } = streamRequest([bytes(9), bytes(9)], { "content-length": "not-a-number" });
  expect(await readBodyWithinLimit(request, 8)).toBeNull();
  expect(state.pulls).toBe(1);
});

test("a declared oversized body is refused without touching the stream", async () => {
  let touched = false;
  const request = {
    headers: { get: (name: string) => (name.toLowerCase() === "content-length" ? "100" : null) },
    body: {
      getReader() {
        touched = true;
        throw new Error("stream must not be read");
      },
    } as unknown as ReadableStream<Uint8Array>,
    text: async () => "",
  };
  expect(await readBodyWithinLimit(request, 8)).toBeNull();
  expect(touched).toBe(false);
});

test("request doubles without a stream still get the post-read check", async () => {
  const request = { headers: { get: () => null }, text: async () => "hello" };
  expect(await readBodyWithinLimit(request, 5)).toBe("hello");
  expect(await readBodyWithinLimit(request, 4)).toBeNull();
});

test("the budget counts UTF-8 bytes, not characters", async () => {
  const raw = "€€";
  const make = () => ({
    headers: { get: () => null },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(raw));
        controller.close();
      },
    }),
    text: async () => raw,
  });
  expect(await readBodyWithinLimit(make(), 5)).toBeNull();
  expect(await readBodyWithinLimit(make(), 6)).toBe(raw);
});