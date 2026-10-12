import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * "With API" build only (TURKIFY_WITH_API=1): bakes the YouTube key from the
 * git-ignored .signing folder into the bundle. Every other build gets null.
 * Spotify needs no key (search runs through its web player), so any Spotify
 * entry in that file stays out of the bundle.
 */
function bundledKeys(): unknown {
  if (process.env.TURKIFY_WITH_API !== "1") return null;
  const file = path.resolve(root, ".signing/bundled-api-keys.json");
  if (!fs.existsSync(file)) {
    throw new Error(`TURKIFY_WITH_API=1 but ${file} does not exist.`);
  }
  const keys = JSON.parse(fs.readFileSync(file, "utf8")) as { youtube?: unknown };
  return { youtube: keys.youtube };
}

export default defineConfig({
  root,
  plugins: [react()],
  define: {
    __TURKIFY_BUNDLED_KEYS__: JSON.stringify(bundledKeys()),
  },
  resolve: {
    alias: {
      "next/image": path.resolve(root, "src/mobile/next-image.tsx"),
    },
  },
  build: {
    outDir: path.resolve(root, "dist-mobile"),
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(root, "index.html"),
    },
  },
});
