import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

/** Walks up to the workspace folder that holds all five platform copies. */
function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i += 1) {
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

test("repeat-one restarts the current element instead of re-resolving the stream", () => {
  const repoRoot = findRepoRoot(process.cwd());
  const platforms = [
    "Turkify windows",
    "turkify linux",
    "turkify mac",
    "turkify android",
    "turkify ios",
  ];
  for (const platform of platforms) {
    const source = fs.readFileSync(
      path.join(repoRoot, platform, "app", "src", "hooks", "use-audio-player.ts"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const start = source.indexOf('if (repeatModeRef.current === "one") {');
    expect(start, platform).toBeGreaterThan(-1);
    const end = source.indexOf("\n      }\n", start);
    expect(end, platform).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block, platform).toContain("el.currentTime = 0");
    expect(block, platform).toContain("el.play()");
    expect(block, platform).toContain(
      "listeningSessionRef.current = { seconds: 0, counted: false, started: false }",
    );
    expect(block, platform).not.toContain("startPlaybackRef.current(cur, q);");
  }
});
