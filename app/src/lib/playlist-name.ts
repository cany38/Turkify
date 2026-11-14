/**
 * Playlist name sanitizer. Pure (no fs), so client hooks can import it
 * without pulling the server-only library store into the browser bundle.
 */

const MAX_PLAYLIST_NAME_LENGTH = 60;

const FORBIDDEN_PLAYLIST_CHARS_RE = /[\x00-\x1F\x7F\\/:*?"<>|]+/g;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const WINDOWS_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/**
 * Sanitizes playlist names to prevent filesystem, JSON, or storage corruption.
 * Strips control characters, lone surrogates, zero-width spaces, and characters
 * forbidden by Windows/FAT/NTFS systems (\ / : * ? " < > |), escaping reserved names.
 */
export function sanitizePlaylistName(
  input: unknown,
  fallback = "Çalma Listesi",
  maxLength = MAX_PLAYLIST_NAME_LENGTH,
): string {
  if (typeof input !== "string") return fallback;

  let cleaned = input
    .replace(LONE_SURROGATE_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(FORBIDDEN_PLAYLIST_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading and trailing dots and spaces
  cleaned = cleaned.replace(/^[. ]+|[. ]+$/g, "");

  if (!cleaned) return fallback;

  // Escape Windows reserved device names
  const baseStem = cleaned.split(".")[0]?.toLowerCase().trim() ?? "";
  if (WINDOWS_RESERVED_NAMES.has(baseStem)) {
    cleaned = `_${cleaned}`;
  }

  // Truncate by unicode codepoints to prevent splitting surrogate pairs
  const codePoints = Array.from(cleaned);
  if (codePoints.length > maxLength) {
    cleaned = codePoints.slice(0, maxLength).join("").trim().replace(/[. ]+$/, "");
  }

  return cleaned || fallback;
}
