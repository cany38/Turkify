import { expect, test } from "@playwright/test";
import { forgetStreamUrl, readStreamTarget } from "../src/lib/stream-resolve";

/**
 * Spotify onerisi cozulurken adres iki anahtara yaziliyor: satirin sorgu
 * anahtari ve eslesen videonun kendi anahtari. Olu adres yalnizca sorgu
 * anahtarindan silinince sessiz yeniden deneme ayni adrese donuyor ve
 * "akisla calinamadi" hatasi 30 dakika boyunca kaliyordu.
 */
const cache = (globalThis as typeof globalThis & {
  __turkifyStreamUrlCache?: Map<string, { url: string; expiresAt: number }>;
}).__turkifyStreamUrlCache!;

test.beforeEach(() => cache.clear());

test("olu adres eslesen videonun anahtarindan da silinir", () => {
  const expiresAt = Date.now() + 60_000;
  cache.set("opus:q:song artist:95", { url: "https://dead.example/a", expiresAt });
  cache.set("opus:v:abcdef123", { url: "https://dead.example/a", expiresAt });
  cache.set("opus:v:other12345", { url: "https://live.example/b", expiresAt });

  forgetStreamUrl("opus:q:song artist:95");

  expect(cache.has("opus:q:song artist:95")).toBe(false);
  expect(cache.has("opus:v:abcdef123")).toBe(false);
  expect(cache.get("opus:v:other12345")?.url).toBe("https://live.example/b");
});

test("bilinmeyen anahtar hicbir seye dokunmaz", () => {
  cache.set("aac:v:keepme1234", { url: "https://live.example/c", expiresAt: Date.now() + 60_000 });
  forgetStreamUrl("aac:q:missing");
  expect(cache.size).toBe(1);
});

test("sorgu onbellegi baslik ve sanatciyi da ayirt eder", () => {
  const base = new URLSearchParams("q=Ayni%20Sarki&format=opus&duration=201");
  base.set("title", "Ayni Sarki");
  base.set("artist", "Birinci Sanatci");
  const first = readStreamTarget(base);
  const otherArtist = readStreamTarget(
    new URLSearchParams("q=Ayni%20Sarki&format=opus&duration=201&title=Ayni%20Sarki&artist=Ikinci%20Sanatci"),
  );
  expect(first.ok).toBe(true);
  expect(otherArtist.ok).toBe(true);
  if (!first.ok || !otherArtist.ok) return;
  expect(first.value.cacheKey).toContain("birinci sanatci");
  expect(otherArtist.value.cacheKey).toContain("ikinci sanatci");
  expect(first.value.cacheKey).not.toBe(otherArtist.value.cacheKey);
});
