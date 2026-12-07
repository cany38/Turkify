import { expect, test } from "@playwright/test";

import { ensureWellFormed, safeEncodeURIComponent } from "../src/lib/spotify-similar";

const malformed = ["\uD800", "\uDC00", "Bad \uD800 title", "Bad \uDC00 artist"];

test("ensureWellFormed repairs lone surrogates without touching valid text", () => {
  for (const value of malformed) {
    const repaired = ensureWellFormed(value);
    expect(repaired).not.toMatch(/[\uD800-\uDFFF]/);
    expect(() => encodeURIComponent(repaired)).not.toThrow();
  }
  expect(ensureWellFormed("Valid 😀 song")).toBe("Valid 😀 song");
});

test("safeEncodeURIComponent always produces a decodable URI", () => {
  for (const value of [...malformed, "Valid 😀 song"]) {
    const encoded = safeEncodeURIComponent(value);
    expect(() => decodeURIComponent(encoded)).not.toThrow();
    expect(decodeURIComponent(encoded)).toBe(ensureWellFormed(value));
  }
  expect(safeEncodeURIComponent(undefined as unknown as string)).toBe("");
});