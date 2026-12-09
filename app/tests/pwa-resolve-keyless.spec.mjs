import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const routePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/app/api/pwa/resolve/route.ts",
);

test("PWA resolver falls back to the keyless InnerTube road when no key is stored", async () => {
  const source = await readFile(routePath, "utf8");
  assert.match(
    source,
    /from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/youtube-web\.ts"/,
    "route imports the keyless YouTube search the search page already uses",
  );
  assert.match(source, /resolveKeyless/, "route defines a keyless road");
  assert.doesNotMatch(
    source,
    /YouTube API anahtari yapilandirilmamis/,
    "a missing key is no longer a hard stop",
  );
});
