import { NextRequest, NextResponse } from "next/server";

import { cleanTrackRemixMap, isDefaultEq, isDefaultRemix, sanitizeEq, sanitizeRemix } from "../../../lib/audio-effects";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { isHostRequest } from "../../../lib/host-access";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { VIDEO_SPEED_MAX } from "../../../lib/podcast";
import { clearStagedSettings, stageSettings, stagedSettings, type StagedBundle } from "../../../lib/staged-settings";
import { readSharedSettings } from "../../../lib/transfer";
import { cleanWrappedTransferFields } from "../../../lib/wrapped-transfer";
import { isValidYoutubeKey } from "../../../lib/youtube-key";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Settings staging for device transfer. Keys and settings live only in this
 * device's browser, so every open Turkify page stages a validated copy here
 * (PUT, host-only) and keeps it current. GET serves this device's own web UI.
 *
 * Two slots, in the desktop's order. What this device staged for sharing wins,
 * because it is the fresher intent; failing that, whatever a transfer pulled
 * from another device is read back off disk - without it a device could
 * receive keys and settings and then have nowhere to read them from.
 *
 * `?pulled=1` asks "what did another device give me", and only the pulled file
 * can answer that. Everything else is the device's own offer, falling back to
 * what it received so a bundle can be passed along. Memory only: it lasts
 * until the process stops.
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

export async function GET(request: NextRequest) {
  // Host rights cover this device's own page. Without them the caller is a
  // paired device, and the bundle is still only what this device chose to
  // offer; iOS keeps no LAN share switch, so the host check is the whole gate.
  if (!isHostRequest(request.cookies)) {
    return NextResponse.json({ error: "Paylasim kapali." }, { status: 403, headers: NO_STORE });
  }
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
  // Only an explicit choice is staged. `parseAudioFormat` answers "opus" for an
  // absent field, and staging that would hand a paired device a format the user
  // never picked - and would keep an empty bundle from ever clearing.
  if (source.audioFormat === "aac" || source.audioFormat === "opus") {
    bundle.audioFormat = source.audioFormat;
  }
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
  // removed on this device still reached paired devices until a restart.
  if (Object.keys(bundle).length === 0) {
    clearStagedSettings();
    return NextResponse.json({ staged: false }, { headers: NO_STORE });
  }
  stageSettings(bundle);
  return NextResponse.json({ staged: true }, { headers: NO_STORE });
}
