import { expect, test } from "@playwright/test";

import {
  DOWNLOAD_WARNING_THRESHOLD,
  DOWNLOAD_WINDOW_MS,
  dismissDownloadRateWarning,
  getDownloadCount,
  initialDownloadRateWarningState,
  recordSuccessfulDownload,
  refreshDownloadRateWarning,
} from "../src/lib/download-rate-warning";

function addDownloads(
  state: ReturnType<typeof initialDownloadRateWarningState>,
  count: number,
  now: number,
) {
  let next = state;
  for (let index = 0; index < count; index += 1) {
    next = recordSuccessfulDownload(next, now);
  }
  return next;
}

test("opens a persistent warning after more than 700 downloads in one hour", () => {
  const now = 1_000_000;
  let state = initialDownloadRateWarningState();

  state = addDownloads(state, DOWNLOAD_WARNING_THRESHOLD, now);
  expect(state.activeWarning).toBeNull();

  state = recordSuccessfulDownload(state, now);

  expect(getDownloadCount(state, now)).toBe(DOWNLOAD_WARNING_THRESHOLD + 1);
  expect(state.activeWarning).toEqual({
    shownAt: now,
    count: DOWNLOAD_WARNING_THRESHOLD + 1,
  });
});

test("does not show twice inside one hour, then can show again in the next hour", () => {
  const now = 2_000_000;
  let state = addDownloads(initialDownloadRateWarningState(), DOWNLOAD_WARNING_THRESHOLD + 1, now);
  state = dismissDownloadRateWarning(state);

  state = recordSuccessfulDownload(state, now + 1_000);
  expect(state.activeWarning).toBeNull();

  const nextHour = now + DOWNLOAD_WINDOW_MS + 1;
  state = addDownloads(state, DOWNLOAD_WARNING_THRESHOLD + 1, nextHour);

  expect(state.activeWarning).toEqual({
    shownAt: nextHour,
    count: DOWNLOAD_WARNING_THRESHOLD + 1,
  });
});

test("counts only downloads inside the rolling one-hour window", () => {
  const now = 3_000_000;
  let state = addDownloads(initialDownloadRateWarningState(), 500, now);
  state = addDownloads(state, 250, now + DOWNLOAD_WINDOW_MS + 1);

  expect(getDownloadCount(state, now + DOWNLOAD_WINDOW_MS + 1)).toBe(250);
  expect(state.activeWarning).toBeNull();
});

test("invalid or future last-warning timestamps never suppress the warning", () => {
  const now = 4_000_000;
  const downloads = Array.from({ length: DOWNLOAD_WARNING_THRESHOLD + 1 }, () => now);
  for (const lastWarningAt of [Number.POSITIVE_INFINITY, now + 1, Number.NaN]) {
    const state = refreshDownloadRateWarning({ downloads, lastWarningAt, activeWarning: null }, now);
    expect(state.activeWarning).toEqual({ shownAt: now, count: DOWNLOAD_WARNING_THRESHOLD + 1 });
  }
});
