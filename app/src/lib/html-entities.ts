/**
 * YouTube Data API titles come back HTML-escaped ("Howl&#39;s"). Decoded so
 * the raw form never shows on screen or in file names.
 *
 * Moved here for shared server- and script-side use; contains nothing
 * Node-specific (`fs`, `path`).
 */
export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (match, code: string) => fromCodePoint(parseInt(code, 10), match))
    .replace(/&#x([0-9a-f]+);/gi, (match, code: string) => fromCodePoint(parseInt(code, 16), match))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// fromCodePoint, not fromCharCode: a non-BMP code point (emoji) must not be
// folded into the Private Use Area by ToUint16. Out of range it throws, so a
// malformed reference stays as written instead.
function fromCodePoint(codePoint: number, original: string): string {
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : original;
}
