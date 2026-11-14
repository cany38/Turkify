import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const platforms = [
  "Turkify windows/app",
  "Turkify windows/Turkify Windows Beta/app",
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
    assert.match(component, /text-white">YouTube, YouTube Music veya youtu\.be bağlantısı\.<\/p>/);
    assert.match(component, /\{value\.trim\(\)\.length > 0 &&\s*(?:\(\s*)?<button type="submit"/);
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
