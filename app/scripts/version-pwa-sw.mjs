import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const VERSIONED_FILES = ["package.json", "package-lock.json", "next.config.ts"];

function collect(directory, relative = "") {
  if (!fs.existsSync(directory)) return [];
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const name = `${relative}/${entry.name}`.replace(/^\//, "");
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collect(full, name));
    else if (entry.isFile() && name !== "public/sw.js") files.push(full);
  }
  return files;
}

const TEXT_EXTENSIONS = new Set([
  ".cjs", ".css", ".cts", ".html", ".js", ".json", ".jsx", ".map", ".md",
  ".mjs", ".mts", ".svg", ".ts", ".tsx", ".txt", ".webmanifest", ".xml",
  ".yaml", ".yml",
]);

function normalized(file) {
  const contents = fs.readFileSync(file);
  // Newline normalization is only for text. Applying it to PNG/WOFF/ICO bytes
  // can turn two different binaries into the same cache version.
  if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) return contents;
  const text = contents.toString("latin1");
  return Buffer.from(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"), "latin1");
}

/** Deterministic application-input hash; sw.js itself is deliberately excluded. */
export function versionFor(rootDirectory) {
  const root = path.resolve(rootDirectory);
  const files = [
    ...collect(path.join(root, "src"), "src"),
    ...collect(path.join(root, "public"), "public"),
    ...VERSIONED_FILES.map((name) => path.join(root, name)),
  ];
  files.sort((a, b) => a.localeCompare(b));
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    hash.update(relative).update("\0").update(normalized(file)).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

function main() {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const file = path.join(root, "../public/sw.js");
  const source = fs.readFileSync(file, "utf8");
  const version = versionFor(path.join(root, ".."));
  const next = source.replace(/^const CACHE_NAME = .*;\r?\n/m, `const CACHE_NAME = "turkify-pwa-${version}";\n`);
  if (next !== source) fs.writeFileSync(file, next, "utf8");
  console.log(`PWA_CACHE_NAME=turkify-pwa-${version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
