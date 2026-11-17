/**
 * YouTube Data API titles come back HTML-escaped ("Howl&#39;s"). Decoded so
 * the raw form never shows on screen or in file names.
 *
 * Moved here for shared server- and script-side use; contains nothing
 * Node-specific (`fs`, `path`).
 */
/** Named references the decoder knows; anything else stays as written. */
const NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
  amp: "&",
};

export function decodeHtmlEntities(value: string): string {
  // One pass: a decoded "&" must not seed a second decode ("&#38;lt;" stays "&lt;").
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
    (match, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec !== undefined) return fromCodePoint(parseInt(dec, 10), match);
      if (hex !== undefined) return fromCodePoint(parseInt(hex, 16), match);
      const replacement = named ? NAMED_ENTITIES[named.toLowerCase()] : undefined;
      return replacement ?? match;
    },
  );
}

// fromCodePoint, not fromCharCode: a non-BMP code point (emoji) must not be
// folded into the Private Use Area by ToUint16. Out of range it throws, so a
// malformed reference stays as written instead.
function fromCodePoint(codePoint: number, original: string): string {
  // A lone surrogate cannot be encoded (`URIError: URI malformed`) and is
  // never a real character; keep the reference as written instead.
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return original;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return original;
  return String.fromCodePoint(codePoint);
}
