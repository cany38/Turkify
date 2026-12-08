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

test("YouTube Link and Search History seeds start a standalone radio context", () => {
  const source = read("src/components/turkify-app.tsx").replace(/\r\n/g, "\n");
  expect(source).toContain("onPlay={(track) => handlePlayExternal(track, true, `search:link:${track.id}`)}");
  expect(source).toContain("onClick={() => handlePlayExternal(track, true, `search:recent:${track.id}`)}");

  const start = source.indexOf("const handlePlayExternal = useCallback(");
  const end = source.indexOf("const currentCatalogId", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const handler = source.slice(start, end);
  expect(handler).toContain("contextKey ?? `search:external:${track.id}`,\n        true,\n      );");
});

test("radio strings exist in every locale", () => {
  for (const locale of ["tr", "en", "az"] as const) {
    expect(MESSAGES[locale].player.smartOn).toBeTruthy();
    expect(MESSAGES[locale].player.smartOff).toBeTruthy();
    expect(MESSAGES[locale].player.radioGeneral).toBeTruthy();
    expect(MESSAGES[locale].queuePanel.radioBadge).toBeTruthy();
  }
});