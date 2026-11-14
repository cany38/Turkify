/**
 * File name carrier for the `Content-Disposition` header.
 *
 * Header values must be Latin-1 (ByteString); French apostrophes (’), s, g
 * and similar characters blow up inside `Headers.set` and return 500 to the
 * client even when the download SUCCEEDED. Hence RFC 5987: plain `filename`
 * carries ASCII only, the real name comes via `filename*` in UTF-8.
 */

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*!]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildContentDisposition(fileName: string): string {
  const cleaned = fileName.replace(/"/g, "");
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, "_").trim() || "parca";
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(cleaned)}`;
}

/** Reads the file name from the response; `filename*` first, plain `filename` when missing. */
export function parseDispositionFileName(header: string): string | undefined {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded !== undefined) {
    const text = encoded.trim();
    if (!text) return undefined;
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  }
  const plain =
    /filename="([^"]+)"/.exec(header)?.[1] ?? /filename=([^;]+)/.exec(header)?.[1];
  const cleaned = plain?.replace(/[";]/g, "").trim();
  return cleaned || undefined;
}
