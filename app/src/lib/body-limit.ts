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
  request: { headers: { get(name: string): string | null }; text(): Promise<string> },
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const raw = await request.text();
  // TextEncoder measures UTF-8 bytes, which is what a body actually costs.
  return new TextEncoder().encode(raw).length > maxBytes ? null : raw;
}
