import { expect, test } from "@playwright/test";

import { sanitizeMusicFileName } from "../src/lib/musics-dir";

test("short names pass through untouched", () => {
  expect(sanitizeMusicFileName("Artist - Title")).toBe("Artist - Title");
  expect(sanitizeMusicFileName("")).toBe("parca");
});

test("invalid Windows characters become spaces", () => {
  expect(sanitizeMusicFileName('a/b\\c:d*e?f"g<h>i|j')).toBe("a b c d e f g h i j");
});

test("long names cut at a word boundary, never mid-word", () => {
  const long = "Animenz Piano Sheets - KICK BACK - Chainsaw Man OP [Piano] Kenshi Yonezu (Slowed)";
  const cleaned = sanitizeMusicFileName(long);
  expect(cleaned.length).toBeLessThanOrEqual(80);
  // No dangling fragment like "(Sped U": the tail is a whole word.
  expect(cleaned).not.toMatch(/ \(\S*$/);
  expect(long.startsWith(cleaned)).toBe(true);
});
