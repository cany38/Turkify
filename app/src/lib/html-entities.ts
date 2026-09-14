/**
 * YouTube Data API titles come back HTML-escaped ("Howl&#39;s"). Decoded so
 * the raw form never shows on screen or in file names.
 *
 * Moved here for shared server- and script-side use; contains nothing
 * Node-specific (`fs`, `path`).
 */
export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}
