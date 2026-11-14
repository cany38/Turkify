import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

/** Uygulamadan yukari yuruyup kardes platformlari barindiran calisma alani kokunu bulur. */
function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(dir, "turkify android")) ||
      fs.existsSync(path.join(dir, "Turkify windows"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`workspace root not found above ${start}`);
}

/**
 * Guards the Termux build path from a sibling package, because the Android
 * package has no test runner of its own.
 *
 * Termux reports `process.platform === "android"`, so its target triple is
 * `aarch64-linux-android`. Next ships no native SWC binary for that triple and
 * treats it as a wasm-first platform, which means the build runs on
 * `@next/swc-wasm-nodejs`. That binding exposes only the SWC transform API -
 * it has none of the Turbopack entry points - so a Turbopack build cannot
 * work there and the build script must ask for webpack explicitly.
 */
const ANDROID_APP = path.join(findRepoRoot(__dirname), "turkify android", "app");

function androidPackageJson(): {
  scripts: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
} {
  return JSON.parse(fs.readFileSync(path.join(ANDROID_APP, "package.json"), "utf8"));
}

test("the Android build asks for webpack, since Turbopack cannot run on wasm bindings", () => {
  const pkg = androidPackageJson();
  expect(pkg.scripts.build).toContain("--webpack");
});

test("the wasm SWC binding ships with the package instead of being downloaded mid-build", () => {
  const pkg = androidPackageJson();
  const wasm = pkg.optionalDependencies?.["@next/swc-wasm-nodejs"];
  expect(wasm, "@next/swc-wasm-nodejs must be declared so Termux does not fetch it during the build").toBeTruthy();
  // A mismatch makes Next log a loud version warning and can break the build.
  expect(wasm).toBe(pkg.dependencies?.next);

  const lock = JSON.parse(fs.readFileSync(path.join(ANDROID_APP, "package-lock.json"), "utf8"));
  expect(lock.packages["node_modules/@next/swc-wasm-nodejs"]?.version).toBe(pkg.dependencies?.next);
});

test("every active package ships the local fonts its layout imports", () => {
  // The layouts used to point at ../../fonts, which resolves outside src and
  // did not exist anywhere; Linux and Android had no font files at all.
  const packages = ["Turkify windows", "turkify mac", "turkify linux", "turkify android"];
  for (const name of packages) {
    const appDir = path.join(findRepoRoot(__dirname), name, "app");
    const layout = fs.readFileSync(path.join(appDir, "src/app/layout.tsx"), "utf8");
    const sources = [...layout.matchAll(/src:\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(sources.length, `${name}: layout should declare local fonts`).toBeGreaterThan(0);
    for (const src of sources) {
      const resolved = path.resolve(appDir, "src/app", src);
      expect(fs.existsSync(resolved), `${name}: missing font file ${src} -> ${resolved}`).toBe(true);
    }
    // The licence has to travel with the font files.
    expect(fs.existsSync(path.join(appDir, "src/fonts/LICENSE.TXT")), `${name}: font LICENSE.TXT missing`).toBe(true);
    // No package may go back to fetching fonts from Google at build time.
    expect(layout).not.toContain("next/font/google");
  }
});
