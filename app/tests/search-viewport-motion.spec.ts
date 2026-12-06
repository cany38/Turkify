import { expect, test } from "@playwright/test";

import { scrollBehaviorForMotionPreference } from "../src/hooks/use-search-viewport";

test("reduced motion uses instant search scrolling", () => {
  expect(scrollBehaviorForMotionPreference(true)).toBe("auto");
  expect(scrollBehaviorForMotionPreference(false)).toBe("smooth");
});