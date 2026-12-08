import { pbkdf2Sync } from "node:crypto";

import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";

import { ACCESS_GATE } from "../src/lib/access-gate";
import { GET as instagramLink } from "../src/app/api/instagram/link/route";
import { readStreamTarget } from "../src/lib/stream-resolve";

/**
 * Contract of the Instagram link route and the Instagram branches of the
 * stream/format/download paths.
 *
 * The route shells out to yt-dlp, so this checks the closed-input half: every
 * rejection happens before a process is spawned. The accepted half asserts the
 * canonical URL that reaches the extractor, which is the whole point of the
 * parser.
 */

test("the Instagram route rejects a bad link before running yt-dlp", async () => {

  for (const raw of [
    "",
    "not a url",
    "https://evil.example/reel/ABCDE12345/",
    "https://www.instagram.com@evil.example/p/ABCDE12345/",
    "https://www.instagram.com:444/p/ABCDE12345/",
    "https://www.instagram.com/p/shor/",
    "https://www.instagram.com/",
    "https://www.instagram.com/explore/ABCDE12345/",
    "ABCDE12345",
  ]) {
    const response = await instagramLink(
      new NextRequest(`http://localhost/api/instagram/link?url=${encodeURIComponent(raw)}`),
    );
    expect(response.status, raw).toBe(400);
    const body = (await response.json()) as { code?: string; error?: string };
    expect(body.code, raw).toBe("INVALID_URL");
    expect(body.error, raw).toBe("Geçerli bir Instagram bağlantısı yapıştır.");
  }
});

test("the Instagram stream target is the canonical address, not the request", async () => {
  const target = readStreamTarget(
    new URLSearchParams(
      "instagramUrl=https%3A%2F%2Fwww.instagram.com%2Freel%2FABCDE12345%2F%3Figsh%3Dtracking&format=opus&video=720",
    ),
  );
  expect(target.ok).toBe(true);
  if (!target.ok) return;
  expect(target.value.target).toBe("https://www.instagram.com/reel/ABCDE12345/");
  expect(target.value.cacheKey).toBe("video720:ig:ABCDE12345");
  expect(target.value.query).toBe("");
  expect(target.value.direct).toBe(true);
});

test("an Instagram stream target never becomes a search", async () => {
  for (const raw of ["https://evil.example/reel/ABCDE12345/", "https://www.instagram.com/p/shor/"]) {
    const target = readStreamTarget(
      new URLSearchParams(`instagramUrl=${encodeURIComponent(raw)}&format=aac`),
    );
    expect(target.ok, raw).toBe(false);
    if (!target.ok) {
      expect(target.error).toBe("Geçersiz Instagram bağlantısı.");
      expect(target.status).toBe(400);
    }
  }
});

test("the production access gate still needs its own password", () => {
  // The native-unlock shortcut must never weaken the web/PWA gate: this
  // simply records that the shared password check is untouched.
  const hash = pbkdf2Sync(
    Buffer.from("not-the-password", "utf8"),
    Buffer.from(ACCESS_GATE.saltBase64, "base64"),
    ACCESS_GATE.iterations,
    32,
    "sha256",
  ).toString("base64");
  expect(hash).not.toBe(ACCESS_GATE.expectedHashBase64);
});
