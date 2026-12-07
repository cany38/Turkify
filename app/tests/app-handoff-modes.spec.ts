import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { PUT } from "../src/app/api/app-handoff/route";

/**
 * The handoff file carries the whole Turkify localStorage, including the
 * YouTube API key. On POSIX another local user must not be able to read it,
 * so the runtime directory is 0700 and the file lands 0600. Windows has no
 * POSIX modes; the assertion is skipped there instead of asserting a lie.
 */
test("app-handoff writes the runtime directory 0700 and the file 0600 on POSIX", async () => {
  test.skip(process.platform === "win32", "POSIX file modes are not meaningful on Windows");

  const previous = process.env.TURKIFY_DATA_DIR;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-handoff-"));
  process.env.TURKIFY_DATA_DIR = root;

  try {
    const request = new NextRequest("http://localhost:3400/api/app-handoff", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entries: { "turkify:youtube-key:v1": '{"apiKey":"secret"}' } }),
    });

    const response = await PUT(request);
    expect(response.status).toBe(200);

    const runtimeDir = path.join(root, ".runtime");
    const handoffFile = path.join(runtimeDir, "app-handoff.json");

    const dirMode = (await fs.stat(runtimeDir)).mode & 0o777;
    const fileMode = (await fs.stat(handoffFile)).mode & 0o777;

    expect(dirMode.toString(8)).toBe("700");
    expect(fileMode.toString(8)).toBe("600");
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

/**
 * The mode branch is POSIX-only, so the Windows run still needs proof that
 * the request path writes a readable handoff file rather than throwing.
 */
test("app-handoff writes an importable handoff file on every platform", async () => {
  const previous = process.env.TURKIFY_DATA_DIR;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-handoff-"));
  process.env.TURKIFY_DATA_DIR = root;

  try {
    const entries = { "turkify:locale:v1": "tr" };
    const request = new NextRequest("http://localhost:3400/api/app-handoff", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entries }),
    });

    const response = await PUT(request);
    expect(response.status).toBe(200);

    const stored = JSON.parse(
      await fs.readFile(path.join(root, ".runtime", "app-handoff.json"), "utf8"),
    ) as { entries?: Record<string, string> };
    expect(stored.entries).toEqual(entries);
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
