import { NextRequest, NextResponse } from "next/server";

import { readBodyBytesWithinLimit } from "../../../lib/body-limit";

const cache = new Map<string, { values: string[]; expires: number }>();
const MAX_SUGGEST_BYTES = 256 * 1024;

/**
 * The suggestion service mostly sends Turkish characters as windows-1254
 * bytes; read as UTF-8, Turkish letters turn to replacement chars. Try strict UTF-8 first,
 * fall back to windows-1254.
 */
export function decodeSuggestBody(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    return new TextDecoder("windows-1254").decode(view);
  }
}

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get("q")?.trim() ?? "";
  if (q.length < 2 || q.length > 200) return NextResponse.json({ suggestions: [] });
  const key = q.toLocaleLowerCase("tr-TR");
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return NextResponse.json({ suggestions: hit.values });
  try {
    const url = new URL("https://suggestqueries.google.com/complete/search");
    url.search = new URLSearchParams({ client: "firefox", ds: "yt", hl: "tr", gl: "TR", oe: "utf-8", q }).toString();
    const response = await fetch(url, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(2500)]),
    });
    if (!response.ok) throw new Error("Suggestion service unavailable");
    const bytes = await readBodyBytesWithinLimit(response, MAX_SUGGEST_BYTES);
    if (!bytes) return NextResponse.json({ suggestions: [] });
    const data: unknown = JSON.parse(decodeSuggestBody(bytes));
    const suggestions = Array.isArray(data) && Array.isArray(data[1])
      ? [...new Set(data[1].filter((item): item is string => typeof item === "string" && item.length <= 200))].slice(0, 8) : [];
    if (cache.size >= 300) cache.delete(cache.keys().next().value!);
    cache.set(key, { values: suggestions, expires: Date.now() + 300_000 });
    return NextResponse.json({ suggestions });
  } catch {
    return NextResponse.json({ suggestions: [] });
  }
}
