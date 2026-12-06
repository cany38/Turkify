import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(path.join(process.cwd(), "package.json"));
const {
  decodeHtmlEntities,
  fixFileName,
  updateMetadata,
  tryMoveNoReplace,
  renameWithUniqueName,
} = require("./scripts/fix-music-filenames.cjs") as {
  decodeHtmlEntities: (value: string) => string;
  fixFileName: (value: string) => string;
  updateMetadata: (renames: { from: string; to: string }[], dir?: string) => void;
  tryMoveNoReplace: (source: string, target: string) => boolean;
  renameWithUniqueName: (dir: string, from: string, desired: string, claimed: Set<string>) => string;
};

test("numeric entities are decoded as code points, not truncated code units", () => {
  expect(decodeHtmlEntities("&#128512;")).toBe("😀");
  expect(decodeHtmlEntities("&#x1F600;")).toBe("😀");
  expect(fixFileName("&#x1F600;.mp3")).toBe("😀.mp3");
  // Surrogates and out-of-range values stay as written.
  expect(decodeHtmlEntities("&#xD800;")).toBe("&#xD800;");
  expect(decodeHtmlEntities("&#1114112;")).toBe("&#1114112;");
});

test("chained renames keep each original file's library id on its own file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-rename-chain-"));
  try {
    fs.writeFileSync(path.join(dir, ".turkify-meta.json"), JSON.stringify({
      "Y.mp3": { title: "Y", artist: "", album: "", libraryId: "lib-y", updatedAt: 1 },
      "X.mp3": { title: "X", artist: "", album: "", libraryId: "lib-x", updatedAt: 1 },
      "Z.mp3": { title: "Z", artist: "", album: "", libraryId: "lib-z", updatedAt: 1 },
    }));
    fs.writeFileSync(path.join(dir, ".turkify-library.json"), JSON.stringify({
      version: 1,
      revision: 1,
      likedIds: ["disk-Y.mp3", "disk-X.mp3", "disk-Z.mp3"],
      playlists: [{
        id: "p1",
        name: "List",
        createdAt: 1,
        trackIds: ["disk-Y.mp3", "disk-X.mp3", "disk-Z.mp3"],
      }],
      removedTrackIds: [],
      externalTracks: [],
    }));

    // Y is vacated first, then X takes Y's old name and Z takes X's.
    updateMetadata([
      { from: "Y.mp3", to: "W.mp3" },
      { from: "X.mp3", to: "Y.mp3" },
      { from: "Z.mp3", to: "X.mp3" },
    ], dir);

    const meta = JSON.parse(fs.readFileSync(path.join(dir, ".turkify-meta.json"), "utf8"));
    expect(meta["W.mp3"].libraryId).toBe("lib-y");
    expect(meta["Y.mp3"].libraryId).toBe("lib-x");
    expect(meta["X.mp3"].libraryId).toBe("lib-z");
    expect(meta["Y.mp3"].previousFileNames).toEqual(["X.mp3"]);

    const library = JSON.parse(fs.readFileSync(path.join(dir, ".turkify-library.json"), "utf8"));
    expect(library.likedIds).toEqual(["download-lib-y", "download-lib-x", "download-lib-z"]);
    expect(library.playlists[0].trackIds).toEqual([
      "download-lib-y",
      "download-lib-x",
      "download-lib-z",
    ]);
    expect(library.revision).toBe(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomic move refuses an existing target and never overwrites it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-rename-atomic-"));
  try {
    const source = path.join(dir, "source.mp3");
    const target = path.join(dir, "target.mp3");
    fs.writeFileSync(source, "source");
    fs.writeFileSync(target, "target");

    expect(tryMoveNoReplace(source, target)).toBe(false);
    expect(fs.readFileSync(source, "utf8")).toBe("source");
    expect(fs.readFileSync(target, "utf8")).toBe("target");

    const fresh = path.join(dir, "fresh.mp3");
    expect(tryMoveNoReplace(source, fresh)).toBe(true);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(fresh, "utf8")).toBe("source");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unique rename walks past names claimed by another writer", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-rename-unique-"));
  try {
    fs.writeFileSync(path.join(dir, "source.mp3"), "audio");
    fs.writeFileSync(path.join(dir, "target.mp3"), "one");
    fs.writeFileSync(path.join(dir, "target (2).mp3"), "two");
    const claimed = new Set(["source.mp3", "target.mp3", "target (2).mp3"]);

    const name = renameWithUniqueName(dir, "source.mp3", "target.mp3", claimed);
    expect(name).toBe("target (3).mp3");
    expect(fs.readFileSync(path.join(dir, "target (3).mp3"), "utf8")).toBe("audio");
    expect(fs.readFileSync(path.join(dir, "target.mp3"), "utf8")).toBe("one");
    expect(fs.readFileSync(path.join(dir, "target (2).mp3"), "utf8")).toBe("two");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});