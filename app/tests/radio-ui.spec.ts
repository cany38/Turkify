import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { MESSAGES } from "../src/lib/i18n";

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const component = (path: string) => join(root, "src/components", path);

test("Most Played song cards start a single-seed radio context", () => {
  const source = read("src/components/turkify-app.tsx");
  expect(source).toContain("playInContext([item.track], item.track, `featured:track:${item.track.id}`, true)");
  expect(source).toContain("contextKey.startsWith(\"featured:track:\")");
  expect(source).toContain("wrappedMetaCache,");
});

test("queue panel and player expose radio badges and notices", () => {
  const player = read("src/components/player.tsx");
  expect(player).toContain("radioNotice");
  if (existsSync(component("queue-panel.tsx"))) {
    const queue = read("src/components/queue-panel.tsx");
    expect(queue).toContain("smartIds");
    expect(queue).toContain("t.queuePanel.radioBadge");
    expect(player).toContain("t.player.radioGeneral");
  } else {
    const queue = read("src/components/mobile-queue-panel.tsx");
    expect(queue).toContain("smartIds");
    expect(queue).toContain("t.queuePanel.radioBadge");
    expect(read("src/components/smart-notices.tsx")).toContain("t.player.radioGeneral");
  }
});

test("radio strings exist in every locale", () => {
  for (const locale of ["tr", "en", "az"] as const) {
    expect(MESSAGES[locale].player.smartOn).toBeTruthy();
    expect(MESSAGES[locale].player.smartOff).toBeTruthy();
    expect(MESSAGES[locale].player.radioGeneral).toBeTruthy();
    expect(MESSAGES[locale].queuePanel.radioBadge).toBeTruthy();
  }
});