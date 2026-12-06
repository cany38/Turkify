import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

const appDelegate = fs.readFileSync(
  path.join(__dirname, "../ios/App/App/AppDelegate.swift"),
  "utf8",
);
const nowPlaying = fs.readFileSync(
  path.join(__dirname, "../ios/App/App/Turkify/TurkifyNowPlaying.swift"),
  "utf8",
);

function methodBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start < 0) return "";
  const end = source.indexOf("\n    }", start);
  return end < 0 ? source.slice(start) : source.slice(start, end);
}

test("launch configures the audio category without stealing audio focus", () => {
  expect(appDelegate).toContain("setCategory(.playback");
  expect(appDelegate).not.toMatch(/setActive\(/);

  const attach = methodBody(nowPlaying, "func attach(bridge:");
  expect(attach).not.toBe("");
  expect(attach).not.toMatch(/\bactivateSessionLocked\b/);
});

test("the session is activated only once playback really starts", () => {
  const apply = methodBody(nowPlaying, "func apply(");
  expect(apply).not.toBe("");
  expect(apply).toMatch(/if playing \{\s*activateSessionLocked\(\)/);
  expect(apply.match(/\bactivateSessionLocked\(\)/g) ?? []).toHaveLength(1);

  const activate = methodBody(nowPlaying, "private func activateSessionLocked()");
  expect(activate).toMatch(/setActive\(true\)/);
});