/**
 * Reads a request body only when it fits in a byte budget.
 *
 * `request.json()` happily buffers whatever the client sends: a single giant
 * body then holds the whole heap while it is parsed. Checking the declared
 * length up front and the real length after reading turns that into a 413 the
 * client can act on instead of a server that stops answering.
 *
 * Returns the body as text, or null when it is over the budget.
 */
export async function readBodyWithinLimit(
  request: {
    headers: { get(name: string): string | null };
    body?: ReadableStream<Uint8Array> | null;
    text(): Promise<string>;
  },
  maxBytes: number,
): Promise<string | null> {
  const declaredHeader = request.headers.get("content-length");
  const declared = declaredHeader === null ? Number.NaN : Number(declaredHeader);
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  // `request.text()` buffers the whole body before the byte budget can be
  // checked. Read the stream instead and stop as soon as the budget is
  // exceeded, so a chunked or length-less body cannot hold the whole heap.
  const stream = request.body;
  if (!stream || typeof stream.getReader !== "function") {
    const raw = await request.text();
    return new TextEncoder().encode(raw).length > maxBytes ? null : raw;
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancel().
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
