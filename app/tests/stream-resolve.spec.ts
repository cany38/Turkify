import { expect, test } from "@playwright/test";
import { forgetStreamUrl } from "../src/lib/stream-resolve";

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
