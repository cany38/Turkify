import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.env.TURKIFY_DESKTOP_OUT_DIR
  ? path.resolve(process.env.TURKIFY_DESKTOP_OUT_DIR)
  : path.resolve(root, "dist-desktop");

export default defineConfig({
  root,
  plugins: [
    react(),
    {
      name: "desktop-index-html",
      writeBundle() {
        const from = path.resolve(outDir, "desktop.html");
        if (fs.existsSync(from)) {
          fs.renameSync(from, path.resolve(outDir, "index.html"));
        }
      },
    },
  ],
  resolve: {
    alias: {
      "next/image": path.resolve(root, "src/desktop/next-image.tsx"),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(root, "desktop.html"),
    },
  },
});
