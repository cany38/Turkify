import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { alignTrackIds, pendingTransfers } from "../src/lib/transfer";

test("a local filename match also satisfies later remote externalId duplicates", () => {
  const remote = [
    { fileName: "Tarkan - Dudu.m4a", externalId: "youtube-xyz" },
    { fileName: "Dudu copy.m4a", externalId: "youtube-xyz" },
  ];

  const pending = pendingTransfers(remote, new Set(["tarkan - dudu.m4a"]));

  expect(pending).toEqual([]);
});

test("an already aligned externalId cannot be claimed again by a duplicate", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-transfer-external-id-"));
  try {
    await fs.writeFile(
      path.join(dir, ".turkify-meta.json"),
      JSON.stringify({
        "9f3a.m4a": {
          title: "Dudu",
          artist: "Tarkan",
          album: "",
          externalId: "youtube-xyz",
          libraryId: "source-id",
          updatedAt: 1,
        },
      }),
      "utf8",
    );

    const mapping = await alignTrackIds(
      [
        {
          fileName: "Tarkan - Dudu.m4a",
          externalId: "youtube-xyz",
          libraryId: "source-id",
        },
        {
          fileName: "Dudu copy.m4a",
          externalId: "youtube-xyz",
          libraryId: "other-source-id",
        },
      ],
      dir,
    );

    const stored = JSON.parse(await fs.readFile(path.join(dir, ".turkify-meta.json"), "utf8"));
    expect(mapping).toEqual({});
    expect(stored["9f3a.m4a"].libraryId).toBe("source-id");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
