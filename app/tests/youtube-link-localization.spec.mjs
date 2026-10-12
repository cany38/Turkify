import assert from "node:assert/strict";
import test from "node:test";

test("YouTube link UI messages are available in every supported locale", async () => {
  const { MESSAGES } = await import("../src/lib/i18n.ts");

  for (const locale of ["tr", "en", "az"]) {
    assert.ok(MESSAGES[locale].youtubeLink);
    assert.ok(MESSAGES[locale].youtubeLink.inputLabel);
    assert.ok(MESSAGES[locale].youtubeLink.close);
    assert.ok(MESSAGES[locale].youtubeLink.fetchError);
  }
});
