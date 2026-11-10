import { expect, test } from "@playwright/test";
import { touchVideoBox } from "../src/components/podcast-video-touch";

const PHONE = { w: 412, h: 892, barTop: 686 };

test("both windows stay clear of the player bar", () => {
  for (const mode of ["corner", "expanded"] as const) {
    const box = touchVideoBox(PHONE.w, PHONE.h, PHONE.barTop, mode);
    expect(box.y + box.h).toBeLessThanOrEqual(PHONE.barTop);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.w).toBeLessThanOrEqual(PHONE.w);
  }
});

test("the corner window takes half of a phone screen", () => {
  expect(touchVideoBox(PHONE.w, PHONE.h, PHONE.barTop, "corner").w).toBe(206);
});

test("a short sideways screen still fits the centred picture above the bar", () => {
  const box = touchVideoBox(892, 412, 188, "expanded");
  expect(box.y + box.h).toBeLessThanOrEqual(188);
  expect(box.h).toBeCloseTo((box.w * 9) / 16, 5);
});

test("fullscreen shows the whole picture, upright or sideways", () => {
  const upright = touchVideoBox(PHONE.w, PHONE.h, PHONE.barTop, "fullscreen");
  expect(upright.w).toBe(PHONE.w);
  expect(upright.y).toBeGreaterThan(0);

  const sideways = touchVideoBox(PHONE.h, PHONE.w, null, "fullscreen");
  expect(sideways.h).toBeCloseTo(PHONE.w, 5);
  expect(sideways.x).toBeGreaterThan(0);
});
