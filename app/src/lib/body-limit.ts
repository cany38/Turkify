/**
 * Reads a request/response body only when it fits in a byte budget.
 *
 * `request.json()`/`response.arrayBuffer()` happily buffer whatever the peer
 * sends: a single giant body then holds the whole heap while it is parsed.
 * Checking the declared length up front and streaming the real bytes turns
 * that into a refusal the caller can act on instead of a server that stops
 * answering.
 */
type BodySource = {
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
};

function declaredLength(headers: BodySource["headers"]): number {
  const header = headers.get("content-length");
  return header === null ? Number.NaN : Number(header);
}

async function readStreamWithinLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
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
  return bytes;
}

/** Returns the body as bytes, or null when it is over the budget. */
export async function readBodyBytesWithinLimit(
  response: BodySource & { arrayBuffer(): Promise<ArrayBuffer> },
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  const declared = declaredLength(response.headers);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }

  const stream = response.body;
  if (!stream || typeof stream.getReader !== "function") {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength > maxBytes ? null : buffer;
  }

  const bytes = await readStreamWithinLimit(stream, maxBytes);
  if (bytes === null) return null;
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

/** Returns the body as text, or null when it is over the budget. */
export async function readBodyWithinLimit(
  request: BodySource & { text(): Promise<string> },
  maxBytes: number,
): Promise<string | null> {
  const declared = declaredLength(request.headers);
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  // `request.text()` buffers the whole body before the byte budget can be
  // checked. Read the stream instead and stop as soon as the budget is
  // exceeded, so a chunked or length-less body cannot hold the whole heap.
  const stream = request.body;
  if (!stream || typeof stream.getReader !== "function") {
    const raw = await request.text();
    return new TextEncoder().encode(raw).length > maxBytes ? null : raw;
  }

  const bytes = await readStreamWithinLimit(stream, maxBytes);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}