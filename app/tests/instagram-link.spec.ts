import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  canonicalInstagramUrl,
  isAllowedInstagramMediaUrl,
  isPrivateOrLocalHost,
  parseInstagramUrl,
} from "../src/lib/instagram-link";
import { DEFAULT_SEARCH_SOURCES } from "../src/lib/search-mode";

const CASES: [string, string, string][] = [
  ["https://www.instagram.com/reel/ABCDE12345/?igsh=tracking", "ABCDE12345", "https://www.instagram.com/reel/ABCDE12345/"],
  ["HTTPS://WWW.INSTAGRAM.COM/reel/ABCDE12345/?igsh=tracking", "ABCDE12345", "https://www.instagram.com/reel/ABCDE12345/"],
  ["https://www.instagram.com/reels/ABCDE12345/", "ABCDE12345", "https://www.instagram.com/reel/ABCDE12345/"],
  ["https://instagram.com/p/ABCDE12345/?utm_source=x", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["instagram.com/p/ABCDE12345", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["https://m.instagram.com/tv/ABCDE12345/", "ABCDE12345", "https://www.instagram.com/tv/ABCDE12345/"],
  ["https://www.instagram.com/share/ABCDE12345", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["https://www.instagram.com/share/reel/ABCDE12345", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["https://instagr.am/p/ABCDE12345", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["https://www.instagram.com:443/p/ABCDE12345/", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
];

test("Instagram URL forms are parsed and canonicalised", () => {
  for (const [input, shortcode, canonicalUrl] of CASES) {
    expect(parseInstagramUrl(input)).toEqual({
      shortcode,
      canonicalUrl,
      kind: canonicalUrl.includes("/reel/") ? "reel" : canonicalUrl.includes("/tv/") ? "tv" : "p",
    });
    expect(canonicalInstagramUrl(input)).toBe(canonicalUrl);
  }
});

test("Instagram parsing rejects foreign hosts, private addresses and bad shortcodes", () => {
  const bad = [
    "https://evil.example/reel/ABCDE12345/",
    "https://instagram.com.evil.example/p/ABCDE12345/",
    "https://www.instagram.com.evil.example/p/ABCDE12345/",
    "https://www.instagram.com@evil.example/p/ABCDE12345/",
    "https://evil.example@instagram.com/p/ABCDE12345/",
    "https://instagram.com./p/ABCDE12345/",
    "http://127.0.0.1/reel/ABCDE12345/",
    "http://127.0.0.2/reel/ABCDE12345/",
    "http://2130706433/reel/ABCDE12345/",
    "http://[::1]/p/ABCDE12345/",
    "http://localhost/p/ABCDE12345/",
    "https://www.instagram.com:444/p/ABCDE12345/",
    "https://www.instagram.com/p/shor/",
    "https://www.instagram.com/p/ABCDE12345@evil.example/",
    "ftp://instagram.com/p/ABCDE12345/",
    "javascript:alert(1)",
    "not a url",
    "",
  ];
  for (const value of bad) expect(parseInstagramUrl(value), value).toBeNull();
  expect(isPrivateOrLocalHost("127.0.0.1")).toBe(true);
  expect(isPrivateOrLocalHost("10.0.0.2")).toBe(true);
  expect(isPrivateOrLocalHost("192.168.1.1")).toBe(true);
  expect(isPrivateOrLocalHost("169.254.169.254")).toBe(true);
  expect(isPrivateOrLocalHost("172.16.0.1")).toBe(true);
  expect(isPrivateOrLocalHost("172.31.255.255")).toBe(true);
  expect(isPrivateOrLocalHost("100.64.0.1")).toBe(true);
  expect(isPrivateOrLocalHost("0.0.0.0")).toBe(true);
  expect(isPrivateOrLocalHost("[::1]")).toBe(true);
  expect(isPrivateOrLocalHost("fe80::1")).toBe(true);
  expect(isPrivateOrLocalHost("fd12::1")).toBe(true);
  expect(isPrivateOrLocalHost("foo.localhost")).toBe(true);
  expect(isPrivateOrLocalHost("256.1.1.1")).toBe(true);
  expect(isPrivateOrLocalHost("8.8.8.8")).toBe(false);
  expect(isPrivateOrLocalHost("172.15.0.1")).toBe(false);
  expect(isPrivateOrLocalHost("172.32.0.1")).toBe(false);
  expect(isPrivateOrLocalHost("100.128.0.1")).toBe(false);
  expect(isPrivateOrLocalHost("example.com")).toBe(false);
});

test("Instagram media URLs stay on HTTPS CDN hosts", () => {
  expect(isAllowedInstagramMediaUrl("https://scontent.cdninstagram.com/v/image.jpg")).toBe(true);
  expect(isAllowedInstagramMediaUrl("https://scontent.xx.fbcdn.net/video.mp4")).toBe(true);
  expect(isAllowedInstagramMediaUrl("https://cdninstagram.com/v/image.jpg")).toBe(true);
  expect(isAllowedInstagramMediaUrl("http://scontent.cdninstagram.com/v/image.jpg")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://fbcdn.net.evil.example/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://evil-cdninstagram.com/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://user@scontent.cdninstagram.com/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://scontent.cdninstagram.com:444/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://127.0.0.1/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://169.254.169.254/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://[::1]/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("not a url")).toBe(false);
});

test("source labels are YouTube Link and Instagram Link in every locale", () => {
  for (const locale of ["tr", "en", "az"] as const) {
    expect(MESSAGES[locale].externalSearch.youtubeLink).toBe("YouTube Link");
    expect(MESSAGES[locale].externalSearch.instagramLink).toBe("Instagram Link");
  }
  expect(DEFAULT_SEARCH_SOURCES.instagramLink).toBe(false);
});