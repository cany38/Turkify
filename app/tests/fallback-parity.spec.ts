import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");

test("external tracks use localized unknown title and artist fallbacks", () => {
  const app = read("src/components/turkify-app.tsx");
  expect(app).toContain("t.track.unknownTitle");
  expect(app).toContain("t.track.unknownArtist");
  expect(app).toMatch(/function externalToStreamedTrack\([^)]*t: Messages/);
  expect(app).toMatch(/function externalToDownloadedTrack\([^)]*t: Messages/);
  const i18n = read("src/lib/i18n.ts");
  expect(i18n.match(/unknownTitle:/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  expect(i18n.match(/unknownArtist:/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
});

test("the viewport opts into safe-area cover", () => {
  expect(read("src/app/layout.tsx")).toContain('viewportFit: "cover"');
});

test("context restore covers podcast, featured and weekly queues", () => {
  const app = read("src/components/turkify-app.tsx");
  for (const key of ["podcasts:liked", "podcasts:all", "featured", "weekly-picks"]) {
    expect(app).toContain(`contextKey === "${key}"`);
  }
  expect(app).toContain('contextKey === "weekly-picks") return weeklyPlayable');
});

test("spotify import failures use localized messages instead of raw server text", () => {
  const source = read("src/components/spotify-playlist-import.tsx");
  expect(source).not.toContain("data?.error");
  expect(source).toContain("strings.importError");
});