import {
  WRAPPED_AGE_KEY,
  WRAPPED_META_CACHE_KEY,
  WRAPPED_YEARLY_KEY,
  parseWrappedYearly,
  type WrappedYearlyRecord,
  type WrappedYearlyStore,
  type WrappedYearlyTrack,
} from "./wrapped";
import {
  WRAPPED_META_TTL_MS,
  readMetaCache,
  type WrappedMetaCache,
} from "./wrapped-meta";

/** The Wrapped stores share the bounded settings packet used by every transfer path. */
export interface WrappedTransferFields {
  wrappedYearly?: WrappedYearlyStore;
  wrappedAge?: Record<string, number>;
  wrappedMetaCache?: WrappedMetaCache;
}

export interface WrappedTransferStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface WrappedAdoptionOptions {
  mapping?: Readonly<Record<string, string>>;
  now?: number;
}

export const MAX_WRAPPED_TRANSFER_YEARS = 10;
export const MAX_WRAPPED_TRACKS_PER_YEAR = 5_000;
export const MAX_WRAPPED_AGE_ENTRIES = 100;
export const MAX_WRAPPED_META_ENTRIES = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capYearly(store: WrappedYearlyStore): WrappedYearlyStore {
  const out: WrappedYearlyStore = {};
  const years = Object.keys(store).sort((a, b) => Number(b) - Number(a)).slice(0, MAX_WRAPPED_TRANSFER_YEARS);
  for (const year of years) {
    const record = store[year];
    if (!record) continue;
    const tracks = Object.entries(record.tracks)
      .filter(([id]) => id && id.length <= 512 && !id.startsWith("blob:"))
      .sort(([, a], [, b]) =>
        b.lastPlayed - a.lastPlayed || b.plays - a.plays || b.seconds - a.seconds)
      .slice(0, MAX_WRAPPED_TRACKS_PER_YEAR);
    out[year] = { ...record, tracks: Object.fromEntries(tracks) };
  }
  return out;
}

function cleanYearly(value: unknown): WrappedYearlyStore | undefined {
  const cleaned = capYearly(parseWrappedYearly(value));
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanAges(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value)
    .filter((entry): entry is [string, number] =>
      /^\d{4}$/.test(entry[0]) &&
      typeof entry[1] === "number" &&
      Number.isFinite(entry[1]) &&
      entry[1] >= 0 &&
      entry[1] <= 150)
    .map(([year, age]): [string, number] => [year, Math.round(age)])
    .sort(([a], [b]) => Number(b) - Number(a))
    .slice(0, MAX_WRAPPED_AGE_ENTRIES);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function cleanMeta(value: unknown, now: number): WrappedMetaCache | undefined {
  try {
    const cache = readMetaCache(JSON.stringify(value), now);
    const entries = Object.entries(cache.entries)
      .filter(([, entry]) => {
        const age = now - entry.fetchedAt;
        return age >= -5 * 60 * 1_000 && age < WRAPPED_META_TTL_MS;
      })
      .sort(([, a], [, b]) => b.fetchedAt - a.fetchedAt)
      .slice(0, MAX_WRAPPED_META_ENTRIES);
    return entries.length > 0 ? { version: 1, entries: Object.fromEntries(entries) } : undefined;
  } catch {
    return undefined;
  }
}

/** Validates and bounds untrusted packet data before it crosses a device boundary. */
export function cleanWrappedTransferFields(input: unknown, now = Date.now()): WrappedTransferFields {
  if (!isRecord(input)) return {};
  const wrappedYearly = cleanYearly(input.wrappedYearly);
  const wrappedAge = cleanAges(input.wrappedAge);
  const wrappedMetaCache = cleanMeta(input.wrappedMetaCache, now);
  return {
    ...(wrappedYearly ? { wrappedYearly } : {}),
    ...(wrappedAge ? { wrappedAge } : {}),
    ...(wrappedMetaCache ? { wrappedMetaCache } : {}),
  };
}

function storedJson(storage: WrappedTransferStorage, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

export function readWrappedTransferFields(
  storage: WrappedTransferStorage,
  now = Date.now(),
): WrappedTransferFields {
  return cleanWrappedTransferFields({
    wrappedYearly: storedJson(storage, WRAPPED_YEARLY_KEY),
    wrappedAge: storedJson(storage, WRAPPED_AGE_KEY),
    wrappedMetaCache: storedJson(storage, WRAPPED_META_CACHE_KEY),
  }, now);
}

/**
 * Local adoption must not inherit packet limits: the user's own yearly store
 * can legitimately hold more years/tracks than a transfer is allowed to carry.
 */
function readLocalWrappedFields(
  storage: WrappedTransferStorage,
  now: number,
): WrappedTransferFields {
  const wrappedYearly = parseWrappedYearly(storedJson(storage, WRAPPED_YEARLY_KEY));
  const wrappedAge = cleanAges(storedJson(storage, WRAPPED_AGE_KEY));
  const wrappedMetaCache = cleanMeta(storedJson(storage, WRAPPED_META_CACHE_KEY), now);
  return {
    ...(Object.keys(wrappedYearly).length > 0 ? { wrappedYearly } : {}),
    ...(wrappedAge ? { wrappedAge } : {}),
    ...(wrappedMetaCache ? { wrappedMetaCache } : {}),
  };
}

function mergeTrack(local: WrappedYearlyTrack, remote: WrappedYearlyTrack): WrappedYearlyTrack {
  const localIsNewer = local.lastPlayed > remote.lastPlayed;
  const older = localIsNewer ? remote : local;
  const newer = localIsNewer ? local : remote;
  return {
    ...older,
    ...newer,
    plays: Math.max(local.plays, remote.plays),
    seconds: Math.max(local.seconds, remote.seconds),
    lastPlayed: Math.max(local.lastPlayed, remote.lastPlayed),
  };
}

/** Two different ids that remap to one song are distinct listens, not snapshots. */
function mergeRemappedTrack(local: WrappedYearlyTrack, remote: WrappedYearlyTrack): WrappedYearlyTrack {
  return {
    ...mergeTrack(local, remote),
    plays: local.plays + remote.plays,
    seconds: local.seconds + remote.seconds,
  };
}

function mergeYearlyRecord(local: WrappedYearlyRecord, remote: WrappedYearlyRecord): WrappedYearlyRecord {
  const tracks = { ...local.tracks };
  for (const [id, track] of Object.entries(remote.tracks)) {
    tracks[id] = tracks[id] ? mergeTrack(tracks[id], track) : track;
  }
  return {
    tracks,
    nonMusicSeconds: Math.max(local.nonMusicSeconds, remote.nonMusicSeconds),
    hours: local.hours.map((value, index) => Math.max(value, remote.hours[index] ?? 0)),
    months: local.months.map((value, index) => Math.max(value, remote.months[index] ?? 0)),
  };
}

function mergeYearly(
  local: WrappedYearlyStore,
  remote: WrappedYearlyStore,
  bounded: boolean,
): WrappedYearlyStore {
  const merged = { ...local };
  for (const [year, record] of Object.entries(remote)) {
    merged[year] = merged[year] ? mergeYearlyRecord(merged[year], record) : record;
  }
  return bounded ? capYearly(merged) : merged;
}

function mergeMeta(local: WrappedMetaCache, remote: WrappedMetaCache, now: number): WrappedMetaCache | undefined {
  const entries = { ...local.entries };
  for (const [key, entry] of Object.entries(remote.entries)) {
    const current = entries[key];
    if (!current || entry.fetchedAt >= current.fetchedAt) entries[key] = entry;
  }
  return cleanMeta({ version: 1, entries }, now);
}

function mergeCleanWrappedFields(
  local: WrappedTransferFields,
  remote: WrappedTransferFields,
  now: number,
  boundedYearly: boolean,
): WrappedTransferFields {
  const wrappedYearly = local.wrappedYearly || remote.wrappedYearly
    ? mergeYearly(local.wrappedYearly ?? {}, remote.wrappedYearly ?? {}, boundedYearly)
    : undefined;
  const wrappedAge = cleanAges({ ...local.wrappedAge, ...remote.wrappedAge });
  const wrappedMetaCache = local.wrappedMetaCache || remote.wrappedMetaCache
    ? mergeMeta(
        local.wrappedMetaCache ?? { version: 1, entries: {} },
        remote.wrappedMetaCache ?? { version: 1, entries: {} },
        now,
      )
    : undefined;
  return {
    ...(wrappedYearly && Object.keys(wrappedYearly).length > 0 ? { wrappedYearly } : {}),
    ...(wrappedAge ? { wrappedAge } : {}),
    ...(wrappedMetaCache ? { wrappedMetaCache } : {}),
  };
}

/**
 * Cumulative snapshots merge by maxima, never by addition. Receiving the same
 * packet twice therefore cannot inflate plays, seconds or hour/month buckets.
 */
export function mergeWrappedTransferFields(
  localInput: unknown,
  remoteInput: unknown,
  now = Date.now(),
): WrappedTransferFields {
  const local = cleanWrappedTransferFields(localInput, now);
  const remote = cleanWrappedTransferFields(remoteInput, now);
  return mergeCleanWrappedFields(local, remote, now, true);
}

/** Applies the same id-remapping rule as listening history before yearly records merge. */
export function remapWrappedTransferIds(
  input: unknown,
  mapping: Readonly<Record<string, string>>,
  now = Date.now(),
): WrappedTransferFields {
  const cleaned = cleanWrappedTransferFields(input, now);
  if (!cleaned.wrappedYearly) return cleaned;
  const remapped: WrappedYearlyStore = {};
  for (const [year, record] of Object.entries(cleaned.wrappedYearly)) {
    const tracks: Record<string, WrappedYearlyTrack> = {};
    for (const [id, track] of Object.entries(record.tracks)) {
      const target = mapping[id] ?? id;
      tracks[target] = tracks[target] ? mergeRemappedTrack(tracks[target], track) : track;
    }
    remapped[year] = { ...record, tracks };
  }
  return { ...cleaned, wrappedYearly: capYearly(remapped) };
}

/** Merges a packet into browser storage; only fields present in the packet are written. */
export function adoptWrappedTransferFields(
  input: unknown,
  storage: WrappedTransferStorage,
  options: WrappedAdoptionOptions = {},
): boolean {
  const now = options.now ?? Date.now();
  const incoming = remapWrappedTransferIds(input, options.mapping ?? {}, now);
  const present = (Object.keys(incoming) as Array<keyof WrappedTransferFields>)
    .filter((key) => incoming[key] !== undefined);
  if (present.length === 0) return true;
  const merged = mergeCleanWrappedFields(
    readLocalWrappedFields(storage, now),
    incoming,
    now,
    false,
  );
  let complete = true;
  for (const key of present) {
    const storageKey = key === "wrappedYearly"
      ? WRAPPED_YEARLY_KEY
      : key === "wrappedAge"
        ? WRAPPED_AGE_KEY
        : WRAPPED_META_CACHE_KEY;
    try {
      storage.setItem(storageKey, JSON.stringify(merged[key]));
    } catch {
      complete = false;
    }
  }
  return complete;
}
