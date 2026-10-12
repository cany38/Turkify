import type { Track } from "../lib/types";
import { localeTag } from "../lib/i18n";
import type { Locale } from "../lib/i18n";

/**
 * No catalog ships with the app: a fresh install opens on an empty library.
 *
 * There used to be ten metadata-only entries here pointing at audio under
 * `public/audio`, which `.gitignore` keeps out of the repo - so the files
 * themselves never shipped. They rendered as ten rows with cover art that
 * could not play unless that install happened to hold those exact file names,
 * which no install did. Matching the mac/linux/iOS copies, the catalog is now
 * empty and the library is whatever the Musics folder actually holds.
 *
 * The export stays so the plumbing that reads it - disk-scan de-duplication
 * and the transfer archive's id mapping - keeps its shape.
 */
export const LIBRARY_TRACKS: Track[] = [];

/** Turkish-aware lowercase. */
export function toTurkishLower(value: string): string {
  return value.toLocaleLowerCase("tr-TR");
}

/** Locale-sensitive lowercase; search normalization follows the active locale. */
export function toLocaleLower(value: string, locale: Locale): string {
  return value.toLocaleLowerCase(localeTag(locale));
}

export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "--:--";
  const s = Math.floor(totalSeconds);
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return `${m}:${rest.toString().padStart(2, "0")}`;
}

/** List totals render as hours/minutes per locale. Under a minute gives null. */
export function formatTotalDuration(totalSeconds: number, locale: Locale): string | null {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 60) return null;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (locale === "tr" || locale === "az") {
    const minuteLabel = locale === "az" ? "dəqiqə" : "dakika";
    if (hours > 0) return minutes > 0 ? `${hours} saat ${minutes} ${minuteLabel}` : `${hours} saat`;
    return `${minutes} ${minuteLabel}`;
  }
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

/** Search folding: ignores accents and the Turkish dotted/dotless I split. */
function foldSearchText(value: string): string {
  return value
    .toLocaleLowerCase("en-US")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ğ/g, "g");
}

/** Accent-insensitive contains test for title/artist search. */
export function textIncludes(haystack: string, needle: string): boolean {
  const q = needle.trim();
  if (!q) return true;
  return foldSearchText(haystack).includes(foldSearchText(q));
}
