import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

import { pulledSettingsReady } from "../src/lib/pulled-settings";

test("staging stays closed until keys, codec and player settings are hydrated", () => {
  expect(pulledSettingsReady({ keysReady: true, formatHydrated: true, playerHydrated: false })).toBe(false);
  expect(pulledSettingsReady({ keysReady: true, formatHydrated: false, playerHydrated: true })).toBe(false);
  expect(pulledSettingsReady({ keysReady: false, formatHydrated: true, playerHydrated: true })).toBe(false);
  expect(pulledSettingsReady({ keysReady: true, formatHydrated: true, playerHydrated: true })).toBe(true);
});

test("the app gates its staged settings PUT on the same hydration flags", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../src/components/turkify-app.tsx"),
    "utf8",
  );
  if (!source.includes("stageTransferSnapshot")) {
    // The iOS copy has no staging path at all, so there is no PUT to race.
    expect(source).not.toContain("stageTransferSnapshot");
    return;
  }
  const stageStart = source.indexOf("const stageSettingsNow");
  const stageEnd = source.indexOf("const tracksById", stageStart);
  const block = source.slice(stageStart, stageEnd);
  expect(block).toContain("pulledSettingsReady({");
  expect(block).toContain("formatHydrated: codecPreference.hydrated");
  expect(block).toContain("playerHydrated: player.settingsHydrated");
  // The effect and the manual sharing action must both use the gate.
  expect(block.match(/pulledSettingsReady\(\{/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
});
