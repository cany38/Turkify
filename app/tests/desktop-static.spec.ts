import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

test("desktop static bundle builds the application entry", () => {
  const appDir = path.resolve(__dirname, "..");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "turkify-desktop-static-"));
  const viteBin = process.env.TURKIFY_VITE_BIN ?? path.join(appDir, "node_modules", "vite", "bin", "vite.js");
  try {
    execFileSync(
      process.execPath,
      [viteBin, "build", "--config", "vite.desktop.config.mts"],
      {
        cwd: appDir,
        stdio: "pipe",
        env: { ...process.env, TURKIFY_DESKTOP_OUT_DIR: outDir },
      },
    );

    const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
    expect(html).toContain('<div id="root"></div>');
    expect(html).toMatch(/<script type="module" crossorigin src="\/assets\//);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});