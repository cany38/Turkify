import { NextRequest, NextResponse } from "next/server";

import { parseAudioFormat } from "../../../lib/audio-format";
import { cleanTrackRemixMap, sanitizeEq, sanitizeRemix, isDefaultEq, isDefaultRemix } from "../../../lib/audio-effects";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { isValidSpotifyKeys } from "../../../lib/spotify-keys";
import { isValidYoutubeKey } from "../../../lib/youtube-key";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Settings staging for device transfer ("komple kullanıma hazır" telefon).
 *
 * API anahtarları ve ayarlar yalnız bu bilgisayarın tarayıcısında durur;
 * sunucu onları görmez. Telefonun aktarım sırasında çekebilmesi için önce
 * buraya konulmaları gerekir: Ayarlar'daki "Aktarım için paylaş" düğmesi
 * o işi yapar (PUT, host-only - başında oturan kişi).
 *
 * GET pairing kapısından geçer (proxy), yani eşleşmiş telefon okur.
 * Kayıt yalnız bellekte durur (diske yazılmaz), 30 dakikada eskir.
 */
interface StagedBundle {
  spotify?: { clientId: string; clientSecret: string };
  youtube?: { apiKey: string };
  audioFormat?: "aac" | "opus";
  eq?: number[];
  remix?: { speed: number; reverb: number; bass: number };
  trackRemix?: Record<string, { speed: number; reverb: number; bass: number }>;
  history?: Record<string, { count: number; lastPlayed: number }>;
}

let staged: { bundle: StagedBundle; at: number } | null = null;
const STAGE_TTL_MS = 30 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 500;

function stagedBundle(): StagedBundle | null {
  if (!staged) return null;
  if (Date.now() - staged.at > STAGE_TTL_MS) {
    staged = null;
    return null;
  }
  return staged.bundle;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanRemix(value: unknown): StagedBundle["remix"] {
  if (!isRecord(value)) return undefined;
  const { speed, reverb, bass } = value as { speed?: unknown; reverb?: unknown; bass?: unknown };
  if (
    typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.5 || speed > 1.5 ||
    typeof reverb !== "number" || !Number.isFinite(reverb) || reverb < 0 || reverb > 1 ||
    typeof bass !== "number" || !Number.isFinite(bass) || bass < 0 || bass > 1
  ) {
    return undefined;
  }
  return sanitizeRemix({ speed, reverb, bass });
}

export async function GET() {
  const bundle = stagedBundle();
  return NextResponse.json({ bundle }, { headers: NO_STORE });
}

/** Validated + capped to the top entries by the featured-list order. */
function cleanHistory(value: unknown): StagedBundle["history"] {
  if (!isRecord(value)) return undefined;
  const entries: Array<{ id: string; count: number; lastPlayed: number }> = [];
  for (const [id, raw] of Object.entries(value)) {
    if (!id || id.length > 200 || id.startsWith("blob:")) continue;
    if (!isRecord(raw)) continue;
    const { count, lastPlayed } = raw as { count?: unknown; lastPlayed?: unknown };
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) continue;
    if (typeof lastPlayed !== "number" || !Number.isFinite(lastPlayed)) continue;
    entries.push({ id, count, lastPlayed });
  }
  entries.sort((a, b) => b.count - a.count || b.lastPlayed - a.lastPlayed);
  const out: Record<string, { count: number; lastPlayed: number }> = {};
  for (const entry of entries.slice(0, MAX_HISTORY_ENTRIES)) {
    out[entry.id] = { count: entry.count, lastPlayed: entry.lastPlayed };
  }
  return out;
}

export async function PUT(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) {
    return rejected;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }
  const record = (isRecord(body) ? body.state : undefined) as Record<string, unknown> | undefined;
  const source = isRecord(record) ? record : {};

  const bundle: StagedBundle = {};
  if (isValidSpotifyKeys(source.spotify)) {
    const keys = source.spotify as { clientId: string; clientSecret: string };
    bundle.spotify = { clientId: keys.clientId.trim(), clientSecret: keys.clientSecret.trim() };
  }
  if (isValidYoutubeKey(source.youtube)) {
    bundle.youtube = { apiKey: (source.youtube as { apiKey: string }).apiKey.trim() };
  }
  const parsedFormat = parseAudioFormat(source.audioFormat);
  if (parsedFormat.ok) bundle.audioFormat = parsedFormat.value;
  if (Array.isArray(source.eq)) {
    const eq = sanitizeEq(source.eq);
    if (!isDefaultEq(eq)) bundle.eq = eq;
  }
  const remix = cleanRemix(source.remix);
  if (remix && !isDefaultRemix(remix)) bundle.remix = remix;
  const trackRemix = cleanTrackRemixMap(source.trackRemix);
  if (Object.keys(trackRemix).length > 0) bundle.trackRemix = trackRemix;
  const history = cleanHistory(source.history);
  if (history && Object.keys(history).length > 0) bundle.history = history;

  if (Object.keys(bundle).length === 0) {
    return NextResponse.json(
      { error: "Paylaşılacak geçerli anahtar ya da ayar yok." },
      { status: 400 },
    );
  }
  staged = { bundle, at: Date.now() };
  return NextResponse.json({ staged: true }, { headers: NO_STORE });
}
