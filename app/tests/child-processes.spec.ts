import { expect, test } from "@playwright/test";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { killChildTree } from "../src/lib/child-processes";

test("a failed taskkill still falls back to child.kill", () => {
  test.skip(process.platform === "win32", "uses a POSIX fake taskkill executable");
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalPath = process.env.PATH;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-taskkill-"));
  const fake = path.join(dir, "taskkill.exe");
  fs.writeFileSync(fake, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  let killed = false;
  const child = {
    pid: 424242,
    exitCode: null,
    signalCode: null,
    kill: () => {
      killed = true;
      return true;
    },
  } as unknown as ChildProcess;
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.PATH = dir;
    killChildTree(child);
  } finally {
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  expect(killed).toBe(true);
});