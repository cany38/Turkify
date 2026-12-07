import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

/**
 * The browser-driven media-session test can only see `navigator.mediaSession`.
 * There is no native host in this tree, so the renderer's OS-facing contract
 * lives entirely in these action handlers. Asserting them at source level is
 * what stops a refactor from silently removing the keys and media buttons the
 * webview exposes to the operating system.
 */
const PLAYER_SOURCE = path.join(__dirname, "..", "src", "hooks", "use-audio-player.ts");

test("the player wires every Media Session action the OS media keys send", () => {
  const source = fs.readFileSync(PLAYER_SOURCE, "utf8");

  expect(source).toContain('if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;');
  expect(source).toContain("session.setActionHandler(");

  for (const action of [
    "play",
    "pause",
    "stop",
    "nexttrack",
    "previoustrack",
    "seekbackward",
    "seekforward",
    "seekto",
  ]) {
    expect(source, `media session action "${action}" must stay wired`).toContain(`setHandler("${action}"`);
  }
});

test("the player publishes metadata and playback state for the OS surface", () => {
  const source = fs.readFileSync(PLAYER_SOURCE, "utf8");

  expect(source).toContain("session.playbackState =");
  expect(source).toContain("session.metadata =");
  expect(source).toContain("new MediaMetadata(");
});
