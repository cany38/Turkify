import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";

const REMIX_ERROR_KEYS = [
  "unsupportedAudio",
  "wavTooLarge",
  "exportFailed",
  "saveFailed",
  "fileTooLarge",
  "uploadNotFound",
] as const;

test("remix export errors have English, Azerbaijani and Turkish messages", () => {
  for (const locale of ["tr", "en", "az"] as const) {
    for (const key of REMIX_ERROR_KEYS) {
      const message = MESSAGES[locale].remixExport[key];
      expect(typeof message, `${locale}.${key}`).toBe("string");
      expect(message.length, `${locale}.${key}`).toBeGreaterThan(0);
    }
  }
});

test("render failures use stable codes instead of hardcoded Turkish text", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "src", "lib", "remix-export.ts"), "utf8");
  expect(source).not.toContain("Bu tarayici ses islemeyi desteklemiyor.");
  expect(source).not.toContain("Remix suresi 4GB WAV boyut limitini asiyor.");
  expect(source).toContain('throw new RemixRenderError("UNSUPPORTED_AUDIO")');
  expect(source).toContain('throw new RemixRenderError("WAV_TOO_LARGE")');
});

test("the export hook never shows the server's raw error body", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "src", "hooks", "use-remix-export.ts"),
    "utf8",
  );
  expect(source).not.toContain('const message = (data as Record<string, unknown>).error;');
  expect(source).not.toContain("err instanceof Error ? err.message : String(err)");
  expect(source).toContain("t.remixExport.fileTooLarge");
  expect(source).toContain("t.remixExport.exportFailed");
});
