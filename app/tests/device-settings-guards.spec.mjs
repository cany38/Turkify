import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const platforms = [
  "Turkify windows/app",
  "turkify mac/app",
  "turkify linux/app",
  "turkify android/app",
  "turkify ios/app",
];

const source = (platform, file) => readFileSync(path.join(workspaceRoot, platform, "src/components", file), "utf8");

/**
 * The device list is the whole PUT body, so a save made before the first GET
 * lands replaces the server's list with just the new entry - every other
 * device and its pairing token disappears. These assertions pin the guards:
 * edits wait for a real list, a failed write keeps the form open, and the
 * failure is shown instead of swallowed.
 */
test("device settings refuse to save until the list has loaded", () => {
  for (const platform of platforms) {
    const component = source(platform, "device-settings.tsx");
    assert.match(component, /const devicesReady = devices !== null;/);
    assert.match(component, /if \(!devicesReady\) return;/);
    assert.match(component, /disabled=\{busy \|\| !devicesReady\}/);
  }
});

test("a failed device save returns failure and does not close the form", () => {
  for (const platform of platforms) {
    const component = source(platform, "device-settings.tsx");
    // save must report success/failure rather than swallowing the outcome
    assert.match(component, /return false;/);
    assert.match(component, /return true;/);
    // the add flow may only clear the fields after a successful write
    assert.match(component, /const saved = await save\(/);
    assert.match(component, /if \(!saved\) return;/);
    // the failure must reach a rendered alert, not only the add-form slot
    assert.match(component, /setSaveError\(/);
    assert.match(component, /\{saveError && \(/);
  }
});

test("a successful device read clears the stale load error", () => {
  for (const platform of platforms) {
    const component = source(platform, "device-settings.tsx");
    assert.match(component, /setLoadError\(null\)/);
    assert.match(component, /\{loadError && \(/);
  }
});
