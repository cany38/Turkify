import { expect, test } from "@playwright/test";
import { isYoutubeBotCheck } from "../src/lib/youtube-cooldown";
import { isCookieError } from "../src/lib/yt-dlp-auth";
import { parseStreamUrlExpiry, isStreamUrlExpired } from "../src/lib/external-audio";
import { sanitizeDownloadFileName } from "../src/lib/download-sanitizer";
import { isQuotaExceeded } from "../src/lib/youtube-data-api";

test("BUG #085: isYoutubeBotCheck does not false-positive on durations, bitrates, or byte counts", () => {
  // Should NOT trigger bot check
  expect(isYoutubeBotCheck("[download]  42.9% of ~10.42MiB at 429.0KiB/s")).toBe(false);
  expect(isYoutubeBotCheck("Duration: 04:29, start: 0.000000, bitrate: 128 kb/s")).toBe(false);
  expect(isYoutubeBotCheck("Received 429 bytes")).toBe(false);
  expect(isYoutubeBotCheck("track duration: 429")).toBe(false);

  // Should trigger bot check
  expect(isYoutubeBotCheck("HTTP Error 429: Too Many Requests")).toBe(true);
  expect(isYoutubeBotCheck("status code 429")).toBe(true);
  expect(isYoutubeBotCheck("code: 429")).toBe(true);
  expect(isYoutubeBotCheck("ERROR: 429 Too Many Requests")).toBe(true);
  expect(isYoutubeBotCheck("Sign in to confirm you're not a bot")).toBe(true);
  expect(isYoutubeBotCheck("Too Many Requests")).toBe(true);
});

test("BUG #086: isCookieError detects invalid or unreadable cookie files", () => {
  expect(isCookieError("Cookie file contains invalid Netscape format")).toBe(true);
  expect(isCookieError("ERROR: [youtube] Cookie file cannot be read")).toBe(true);
  expect(isCookieError("ERROR: Unable to parse cookie file")).toBe(true);
  expect(isCookieError("ERROR: cookie format error")).toBe(true);
  expect(isCookieError("Cookie 'cookies.txt' syntax error")).toBe(true);

  // Regular errors should not match
  expect(isCookieError("ERROR: Video unavailable")).toBe(false);
  expect(isCookieError("Sign in to confirm your age")).toBe(false);
});

test("BUG #090: parseStreamUrlExpiry and isStreamUrlExpired properly handle expiration", () => {
  const pastSeconds = Math.floor(Date.now() / 1000) - 300; // 5 min ago
  const futureSeconds = Math.floor(Date.now() / 1000) + 3600; // 1 hour future

  const expiredUrl = `https://rr1---sn-4g5ednle.googlevideo.com/videoplayback?expire=${pastSeconds}&ei=xyz`;
  const validUrl = `https://rr1---sn-4g5ednle.googlevideo.com/videoplayback?expire=${futureSeconds}&ei=xyz`;

  expect(parseStreamUrlExpiry(expiredUrl)).toBe(pastSeconds * 1000);
  expect(isStreamUrlExpired(expiredUrl)).toBe(true);

  expect(parseStreamUrlExpiry(validUrl)).toBe(futureSeconds * 1000);
  expect(isStreamUrlExpired(validUrl)).toBe(false);

  expect(parseStreamUrlExpiry("https://example.com/audio.mp3")).toBeNull();
  expect(isStreamUrlExpired("https://example.com/audio.mp3")).toBe(false);
});

test("BUG #100: sanitizeDownloadFileName strips control characters 0x00-0x1F and Windows reserved names", () => {
  // ASCII control characters
  const withControl = "Song\x00Title\x07With\x1FControls";
  expect(sanitizeDownloadFileName(withControl)).toBe("Song Title With Controls");

  // DEL character (0x7F)
  expect(sanitizeDownloadFileName("Song\x7FTitle")).toBe("Song Title");

  // Reserved Windows punctuation
  expect(sanitizeDownloadFileName("AC/DC: Back in Black? <Special> | \"Album\"")).toBe(
    "AC DC Back in Black Special Album",
  );

  // Trailing dots and spaces
  expect(sanitizeDownloadFileName("Song Title. . . ")).toBe("Song Title");

  // Reserved Windows device names (escaped with leading underscore)
  expect(sanitizeDownloadFileName("CON")).toBe("_CON");
  expect(sanitizeDownloadFileName("prn.mp3")).toBe("_prn.mp3");
  expect(sanitizeDownloadFileName("AUX")).toBe("_AUX");
  expect(sanitizeDownloadFileName("NUL")).toBe("_NUL");
  expect(sanitizeDownloadFileName("com1")).toBe("_com1");
  expect(sanitizeDownloadFileName("lpt9")).toBe("_lpt9");

  // Empty string fallback
  expect(sanitizeDownloadFileName("")).toBe("parca");
  expect(sanitizeDownloadFileName("   \x00\x1F   ")).toBe("parca");
});

test("BUG #088: isQuotaExceeded correctly flags quota exhaustion", () => {
  expect(isQuotaExceeded(new Error("The request cannot be completed because you have exceeded your quota."))).toBe(
    true,
  );
  expect(isQuotaExceeded(new Error("dailyLimitExceeded"))).toBe(true);
  expect(isQuotaExceeded(new Error("YouTube Data API hatası (403): quotaExceeded"))).toBe(true);
  expect(isQuotaExceeded(new Error("Invalid API key"))).toBe(false);
  expect(isQuotaExceeded(new Error("Video not found"))).toBe(false);
});
