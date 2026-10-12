import assert from "node:assert/strict";
import test from "node:test";

import { MESSAGES } from "../src/lib/i18n.ts";
import { youtubeLinkErrorMessage } from "../src/lib/youtube-link.ts";

test("YouTube link error codes use the active locale instead of Android Turkish text", () => {
  for (const locale of ["tr", "en", "az"]) {
    const messages = MESSAGES[locale];
    assert.equal(
      youtubeLinkErrorMessage("YOUTUBE_LINK_INVALID", messages),
      messages.youtubeLink.invalidLink,
    );
    assert.equal(
      youtubeLinkErrorMessage("YOUTUBE_API_KEY_MISSING", messages),
      messages.youtubeLink.apiKeyMissing,
    );
    assert.equal(
      youtubeLinkErrorMessage("YOUTUBE_LINK_NOT_FOUND", messages),
      messages.youtubeLink.notFound,
    );
  }
});

test("an unknown YouTube link error keeps the locale's generic fallback", () => {
  assert.equal(
    youtubeLinkErrorMessage("UNRECOGNIZED", MESSAGES.en),
    MESSAGES.en.youtubeLink.fetchError,
  );
});
