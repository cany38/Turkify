import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const platforms = [
  "Turkify windows/app",
  "turkify linux/app",
  "turkify mac/app",
  "turkify android/app",
  "turkify ios/app",
];

const source = (platform, file) => readFileSync(path.join(workspaceRoot, platform, file), "utf8");

test("search input has no green focus outline in any platform", () => {
  for (const platform of platforms) {
    const css = source(platform, "src/app/globals.css");
    const rule = css.match(/#search-input:focus-visible\s*\{([^}]*)\}/);
    assert.ok(rule, `${platform}: search-input focus rule missing`);
    assert.match(rule[1], /outline:\s*none\s*;/, `${platform}: CSS outline is not disabled`);
    assert.doesNotMatch(rule[1], /#1DB954/i, `${platform}: CSS green outline remains`);

    const component = source(platform, "src/components/turkify-app.tsx");
    const idIndex = component.indexOf('id="search-input"');
    assert.notEqual(idIndex, -1, `${platform}: search input missing`);
    const inputTag = component.slice(component.lastIndexOf("<input", idIndex), component.indexOf("/>", idIndex) + 2);
    const className = inputTag.match(/className="([^"]*)"/)?.[1] ?? "";
    assert.doesNotMatch(className, /focus-visible:outline-\[#1DB954\]/, `${platform}: Tailwind green outline remains`);
    assert.match(className, /focus:!outline-none/, `${platform}: Tailwind outline override missing`);
  }
});
