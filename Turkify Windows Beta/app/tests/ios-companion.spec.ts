import { expect, test } from "@playwright/test";

import manifest from "../src/app/manifest";
import { markPlaybackAudioSession } from "../src/lib/audio-session";

test("in LAN mode the Home Screen app pairs itself from start_url", () => {
  // iOS keeps a Home Screen app's cookies apart from Safari's, so pairing in
  // Safari need not carry over. Launching through the pairing endpoint makes
  // the icon set its own cookie, and survives Safari clearing site data.
  const previous = process.env.TURKIFY_LAN_TOKEN;
  try {
    process.env.TURKIFY_LAN_TOKEN = "abc123";
    const lan = manifest();
    expect(lan.start_url).toBe("/api/server/pair?token=abc123");
    expect(lan.display).toBe("standalone");
    expect(lan.scope).toBe("/");

    // A token with URL-significant characters must not break the start URL.
    process.env.TURKIFY_LAN_TOKEN = "a+b/c=d&e";
    expect(manifest().start_url).toBe("/api/server/pair?token=a%2Bb%2Fc%3Dd%26e");

    // Without LAN mode nothing changes for the desktop app.
    delete process.env.TURKIFY_LAN_TOKEN;
    expect(manifest().start_url).toBe("/");
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_LAN_TOKEN;
    else process.env.TURKIFY_LAN_TOKEN = previous;
  }
});

test("the iOS playback session hint is feature-detected, never assumed", () => {
  // Safari only; everywhere else the property is missing and this is a no-op.
  expect(markPlaybackAudioSession({} as Navigator)).toBe(false);
  expect(markPlaybackAudioSession(undefined)).toBe(false);

  const session: { type?: string } = {};
  expect(markPlaybackAudioSession({ audioSession: session } as unknown as Navigator)).toBe(true);
  expect(session.type).toBe("playback");

  // A read-only implementation must not take playback down with it.
  const hostile = {} as Navigator;
  Object.defineProperty(hostile, "audioSession", {
    get() {
      throw new Error("blocked");
    },
  });
  expect(markPlaybackAudioSession(hostile)).toBe(false);
});
