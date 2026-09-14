import { test, expect } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { LIBRARY_TRACKS, textIncludes, formatDuration } from "../src/data/tracks";
import { resolveDataDir, resolveScriptsDir } from "../src/lib/data-dir";
import { runCommand } from "../src/lib/external-audio";

test("fresh distribution has no preloaded library", () => {
  expect(LIBRARY_TRACKS).toEqual([]);
  expect(textIncludes("I\u015f\u0131k", "isik")).toBe(true);
  expect(formatDuration(125)).toBe("2:05");
});

test("default data does not follow the source working directory", () => {
  const previous = process.env.TURKIFY_DATA_DIR;
  try {
    delete process.env.TURKIFY_DATA_DIR;
    expect(resolveDataDir()).toBe(path.join(os.homedir(), "Library/Application Support/Turkify"));
    process.env.TURKIFY_DATA_DIR = "relative-invalid";
    expect(resolveDataDir()).toBe(path.join(os.homedir(), "Library/Application Support/Turkify"));
    process.env.TURKIFY_DATA_DIR = path.join(os.tmpdir(), "turkify-synthetic-test");
    expect(resolveDataDir()).toBe(process.env.TURKIFY_DATA_DIR);
    expect(resolveScriptsDir()).toBe(path.join(process.cwd(), "scripts"));
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previous;
  }
});

test("helper executes a spaced argument without shell interpretation", async () => {
  const result = await runCommand(process.execPath, ["-e", "process.stdout.write(process.argv[1])", "a b & c"], 5000);
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("a b & c");
});

test("cancelled helper does not start", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await runCommand(process.execPath, ["-e", "process.exit(99)"], 5000, controller.signal);
  expect(result.aborted).toBe(true);
  expect(result.code).toBeNull();
});
