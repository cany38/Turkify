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

test("valid emoji titles fit the file system's UTF-8 byte limit", () => {
  // 80 code points but 320 UTF-8 bytes: ext4/btrfs cap a name at 255 bytes,
  // so the stem has to be cut by bytes, never splitting a surrogate pair.
  const emojis = "😀".repeat(80);
  const cleaned = sanitizeMusicFileName(emojis);
  const bytes = Buffer.byteLength(cleaned, "utf8");
  expect(bytes).toBeLessThanOrEqual(200);
  expect(cleaned.length).toBeGreaterThan(0);
  // Every kept character is a whole, well-formed code point.
  expect(cleaned).toBe(Array.from(cleaned).join(""));
  expect(() => Buffer.from(cleaned, "utf8")).not.toThrow();
  expect(cleaned).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});

test("a title that only fits its byte budget keeps room for the extension and (n)", () => {
  const cleaned = sanitizeMusicFileName("Şarkı 😀 ".repeat(20));
  const withExt = Buffer.byteLength(`${cleaned} (500).m4a`, "utf8");
  expect(withExt).toBeLessThanOrEqual(255);
});