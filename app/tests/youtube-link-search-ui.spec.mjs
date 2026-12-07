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

test("YouTube link search uses the requested purple surface and hides submit until a link exists", () => {
  for (const platform of platforms) {
    const component = source(platform, "youtube-link-search.tsx");
    assert.match(component, /#932FB1/);
    assert.match(component, /border-2/);
    assert.match(component, /focus:!outline-none/);
    assert.ok(component.includes("hint"));
    assert.match(component, /\{value\.trim\(\)\.length > 0 &&\s*(?:\(\s*)?<button\s+type="submit"/);
    assert.match(component, /<input[\s\S]*?type="url"/);
    assert.match(component, /<form[\s\S]*?noValidate/);
    assert.match(component, /const next = e(?:vent)?\.target\.value/);
    assert.match(component, /valueRef\.current = next/);
    assert.match(component, /requestIdRef\.current \+= 1/);
    assert.match(component, /abortRef\.current\?\.abort\(\)/);
    assert.match(component, /requestIdRef\.current !== requestId \|\| valueRef\.current\.trim\(\) !== raw/);
  }
});

test("link-result chrome uses the requested purple and does not show exhausted-result copy", () => {
  for (const platform of platforms) {
    const component = source(platform, "external-results.tsx");
    assert.match(component, /#932FB1/);
    assert.doesNotMatch(component, /externalSearch\.noMoreResults/);
    assert.doesNotMatch(component, /externalSearch\.previewNotice/);
  }
});

test("iOS link results never expose a download action", () => {
  assert.match(source("turkify ios/app", "youtube-link-search.tsx"), /downloadsEnabled=\{false\}/);
});

test("mixed source hint is removed in every platform and language", () => {
  for (const platform of platforms) {
    assert.doesNotMatch(source(platform, "turkify-app.tsx"), /mixedHint/);
    assert.doesNotMatch(source(platform, "../lib/i18n.ts"), /mixedHint/);
  }
});
