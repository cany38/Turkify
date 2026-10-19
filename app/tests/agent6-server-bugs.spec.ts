import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import {
  claimExclusiveFile,
  moveClaimingName,
  sanitizeMusicFileName,
  truncateCodePoints,
  writeFileClaimingName,
} from "../src/lib/musics-dir";
import { buildContentDisposition } from "../src/lib/download-headers";
import { hostOnlyRejection } from "../src/lib/lan-guard";

function pairedPhoneRequest() {
  return { cookies: { get: () => undefined } };
}

const PREV_LAN = process.env.TURKIFY_LAN_TOKEN;
const PREV_HOST = process.env.TURKIFY_HOST_TOKEN;

test.afterEach(() => {
  if (PREV_LAN === undefined) delete process.env.TURKIFY_LAN_TOKEN;
  else process.env.TURKIFY_LAN_TOKEN = PREV_LAN;
  if (PREV_HOST === undefined) delete process.env.TURKIFY_HOST_TOKEN;
  else process.env.TURKIFY_HOST_TOKEN = PREV_HOST;
});

test("BUG-29: Windows device names never land on disk bare", () => {
  for (const stem of ["NUL", "CON", "AUX", "PRN", "nul", "Con", "COM1", "com9", "LPT1", "lpt9"]) {
    const out = sanitizeMusicFileName(stem);
    expect(out.toLowerCase()).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/);
  }
  expect(sanitizeMusicFileName("NUL")).toBe("_NUL");
  expect(sanitizeMusicFileName("con.mp3")).toBe("_con.mp3");
  expect(sanitizeMusicFileName("ad.")).toBe("ad");
  expect(sanitizeMusicFileName("parca ")).toBe("parca");
  expect(sanitizeMusicFileName("Null")).toBe("Null");
  expect(sanitizeMusicFileName("console")).toBe("console");
});

test("BUG-69: truncation never splits an emoji pair and headers never throw", () => {
  const title = `${"A".repeat(77)}\u{1F3B5}\u{1F3B5} - Sanatci`;
  const base = sanitizeMusicFileName(title);
  expect(Array.from(base).length).toBeLessThanOrEqual(80);
  expect(base).toBe(base.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, ""));
  encodeURIComponent(base);
  expect(() => buildContentDisposition(`${base}.m4a`)).not.toThrow();
  expect(truncateCodePoints("x".repeat(79) + "\u{1F3B5}", 80)).toBe("x".repeat(79) + "\u{1F3B5}");
});

test("BUG-63: parallel claims land on distinct names, nothing is overwritten", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-claim-"));
  try {
    const [a, b] = await Promise.all([
      (async () => {
        const c = await claimExclusiveFile(dir, "Song.mp3");
        await new Promise<void>((resolve, reject) =>
          c.stream.write("A".repeat(2048), (err) => (err ? reject(err) : resolve())),
        );
        await new Promise<void>((resolve) => c.stream.end(() => resolve()));
        return c.name;
      })(),
      (async () => {
        const c = await claimExclusiveFile(dir, "Song.mp3");
        await new Promise<void>((resolve, reject) =>
          c.stream.write("B".repeat(2048), (err) => (err ? reject(err) : resolve())),
        );
        await new Promise<void>((resolve) => c.stream.end(() => resolve()));
        return c.name;
      })(),
    ]);
    expect(new Set([a, b]).size).toBe(2);
    const contents = await Promise.all([a, b].map((n) => fs.readFile(path.join(dir, n), "utf8")));
    expect(new Set(contents.map((c) => c[0])).size).toBe(2);

    const src1 = path.join(dir, "s1.tmp");
    const src2 = path.join(dir, "s2.tmp");
    await fs.writeFile(src1, "x".repeat(2048));
    await fs.writeFile(src2, "y".repeat(2048));
    const [m1, m2] = await Promise.all([
      moveClaimingName(src1, dir, "Track.m4a"),
      moveClaimingName(src2, dir, "Track.m4a"),
    ]);
    expect(new Set([m1, m2]).size).toBe(2);

    const [w1, w2] = await Promise.all([
      writeFileClaimingName(dir, "cover.jpg", Buffer.from("c1")),
      writeFileClaimingName(dir, "cover.jpg", Buffer.from("c2")),
    ]);
    expect(new Set([w1, w2]).size).toBe(2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("BUG-68: a paired phone is refused before any remix byte lands", async () => {
  process.env.TURKIFY_LAN_TOKEN = "lan-token";
  process.env.TURKIFY_HOST_TOKEN = "host-token";
  const rejected = hostOnlyRejection(pairedPhoneRequest());
  expect(rejected).not.toBeNull();
  expect(rejected!.status).toBe(403);
  expect(((await rejected!.json()) as { code?: string }).code).toBe("HOST_ONLY");
});
