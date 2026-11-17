/**
 * File name sanitization for downloaded and saved audio/video files.
 *
 * Windows (NTFS/FAT) and cross-platform filesystems forbid:
 * 1. ASCII control characters 0x00 - 0x1F and 0x7F (DEL)
 * 2. Reserved characters: \ / : * ? " < > |
 * 3. Trailing dots and trailing spaces
 * 4. Reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
 * 5. Lone surrogate characters
 */

const WINDOWS_RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

// Control characters 0x00-0x1F, 0x7F (DEL), and forbidden Windows characters
const FORBIDDEN_CHARS_RE = /[\x00-\x1F\x7F\\/:*?"<>|]+/g;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Strips trailing dots and spaces from the stem. */
export function stripTrailingDotsAndSpaces(stem: string): string {
  return stem.replace(/[. ]+$/, "");
}

/**
 * Strips leading dots and spaces too: a YouTube title can legitimately start
 * with either, and ".name" is a hidden file on Linux and macOS.
 */
export function stripEdgeDotsAndSpaces(stem: string): string {
  return stem.replace(/^[. ]+/, "").replace(/[. ]+$/, "");
}

/** Escapes Windows reserved stems like "CON" or "nul" by appending an underscore. */
export function escapeReservedDeviceName(stem: string): string {
  const base = stem.split(".")[0]?.toLowerCase().trim() ?? "";
  if (WINDOWS_RESERVED_NAMES.has(base)) {
    return `_${stem}`;
  }
  return stem;
}

/** Truncates string by unicode codepoints, preserving compound characters. */
export function truncateByCodePoints(value: string, maxCodePoints: number): string {
  const points = Array.from(value);
  if (points.length <= maxCodePoints) return value;
  return points.slice(0, maxCodePoints).join("");
}

/**
 * Sanitizes a track title, artist, or file stem into a safe filename.
 * Strips 0x00-0x1F control characters, forbidden punctuation, and escapes reserved device names.
 */
export function sanitizeDownloadFileName(value: string, maxLength = 80): string {
  if (!value || typeof value !== "string") return "parca";

  // Clean lone surrogates, zero-width characters, control chars, and forbidden filename chars
  let cleaned = value
    .replace(LONE_SURROGATE_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(FORBIDDEN_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();

  cleaned = stripEdgeDotsAndSpaces(cleaned);

  if (!cleaned) return "parca";

  const codePoints = Array.from(cleaned);
  if (codePoints.length <= maxLength) {
    return escapeReservedDeviceName(cleaned);
  }

  // Truncate at word boundary if possible
  const truncated = truncateByCodePoints(cleaned, maxLength);
  const lastSpace = truncated.lastIndexOf(" ");
  const sliced = stripEdgeDotsAndSpaces(
    (lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated).trim(),
  );

  return escapeReservedDeviceName(sliced || "parca");
}
