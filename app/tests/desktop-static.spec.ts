import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

test("desktop static bundle builds the application entry", () => {
  const appDir = path.resolve(__dirname, "..");
  execFileSync(
    process.execPath,
    [path.join(appDir, "node_modules", "vite", "bin", "vite.js"), "build", "--config", "vite.desktop.config.mts"],
    { cwd: appDir, stdio: "pipe" },
  );

  const html = fs.readFileSync(path.join(appDir, "dist-desktop", "index.html"), "utf8");
  expect(html).toContain('<div id="root"></div>');
  expect(html).toMatch(/<script type="module" crossorigin src="\/assets\//);
});
