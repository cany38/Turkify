import { NextRequest, NextResponse } from "next/server";

import { parseAudioFormat } from "../../../lib/audio-format";
import { cleanTrackRemixMap, sanitizeEq, sanitizeRemix, isDefaultEq, isDefaultRemix } from "../../../lib/audio-effects";
import { VIDEO_SPEED_MAX } from "../../../lib/podcast";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { isHostRequest } from "../../../lib/host-access";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { readLanShareState } from "../../../lib/share-server";
import { clearStagedSettings, stageSettings, stagedSettings, type StagedBundle } from "../../../lib/staged-settings";
import { readSharedSettings } from "../../../lib/transfer";
import { isValidYoutubeKey } from "../../../lib/youtube-key";
import { cleanWrappedTransferFields } from "../../../lib/wrapped-transfer";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Settings staging for device transfer. Keys and settings live only in this
 * computer's browser, so every open Turkify page stages a validated copy here
 * (PUT, host-only) and keeps it current. GET goes through the pairing gate, so
 * only a paired device reads it. In LAN mode a non-host reader also needs the
 * sharing switch on: pairing alone must not expose API keys after the owner
 * turned sharing off. Memory only: it lasts until the server stops.
 */
const MAX_HISTORY_ENTRIES = 5_000;
// Long enough for a `disk-<file name>` id (Windows file names reach 255
// characters); a lower cap silently dropped long-named tracks.
const MAX_ID_LENGTH = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanRemix(value: unknown): StagedBundle["remix"] {
  if (!isRecord(value)) return undefined;
  const { speed, reverb, bass } = value as { speed?: unknown; reverb?: unknown; bass?: unknown };
  if (
    typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.5 || speed > VIDEO_SPEED_MAX ||
    typeof reverb !== "number" || !Number.isFinite(reverb) || reverb < 0 || reverb > 1 ||
    typeof bass !== "number" || !Number.isFinite(bass) || bass < 0 || bass > 1
  ) {
    return undefined;
  }
  return sanitizeRemix({ speed, reverb, bass });
}

/**
 * The bundle a paired device may pull, and the one this device's own page
 * adopts after a transfer.
 *
 * Two sources, in order. What this machine staged for sharing lives in memory
 * and wins, because it is the fresher intent. Failing that, whatever a
 * transfer pulled from another device is read back off disk - without it a
 * computer could receive keys and settings and then have nowhere to read them
 * from, which is why a pull from a phone arrived with no API keys at all.
 */
export async function GET(request: NextRequest) {
  if (!isHostRequest(request.cookies) && !(await readLanShareState()).enabled) {
    return NextResponse.json({ error: "Paylasim kapali." }, { status: 403, headers: NO_STORE });
  }
  // Two different questions share this route, and answering both with one
  // bundle was the bug: this device's own page kept getting its own staged
  // snapshot back - empty on a fresh machine - so a pulled bundle full of
  // keys, per-song remixes and play counts sat on disk and was never adopted.
  //
  // `?pulled=1` asks "what did another device give me", and only the pulled
  // file can answer that. Everything else is a paired device asking "what do
  // you have for me", where this device's own staging comes first and what it
  // received itself is the fallback, so a bundle can be passed along.
  const pulled = await readSharedSettings(MUSICS_DIR);
  if (request.nextUrl.searchParams.get("pulled") === "1") {
    return NextResponse.json({ bundle: pulled ?? null }, { headers: NO_STORE });
  }
  return NextResponse.json({ bundle: stagedSettings() ?? pulled ?? null }, { headers: NO_STORE });
}

/** Validated + capped to the top entries by the featured-list order. */
function cleanHistory(value: unknown): StagedBundle["history"] {
  if (!isRecord(value)) return undefined;
  const entries: Array<{ id: string; count: number; lastPlayed: number }> = [];
  for (const [id, raw] of Object.entries(value)) {
    if (!id || id.length > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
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
  Object.assign(bundle, cleanWrappedTransferFields(source));

  // Everything at its default and no key: there is nothing to hand over, which
  // is not an error. The earlier bundle goes too - it used to linger, so a key
  // removed on this computer still reached paired devices until a restart.
  if (Object.keys(bundle).length === 0) {
    clearStagedSettings();
    return NextResponse.json({ staged: false }, { headers: NO_STORE });
  }
  stageSettings(bundle);
  return NextResponse.json({ staged: true }, { headers: NO_STORE });
}
