import type { ExternalTrack, LibraryState, Playlist } from "./types.ts";
import {
  PWA_MAX_AUDIO_BYTES,
  createStableId,
  pwaAudioRepository,
  type PwaAudioRecord,
  type PwaTrackMeta,
} from "./pwa-audio-store.ts";
import { remapWrappedTransferIds } from "./wrapped-transfer.ts";

/**
 * Reads the file a computer makes with Settings → Devices → "Send to iPhone"
 * (the desktop packages' `transfer-archive.ts` writes it).
 *
 * The paired-device pull cannot work here: this PWA is served over HTTPS and
 * Safari refuses requests to the computer's plain-http LAN address. The same
 * data therefore arrives as one tar file through AirDrop or Files.
 *
 * What happens to it:
 *  - songs and covers go into IndexedDB. Blob slices of the picked file are
 *    stored directly, so a multi-gigabyte archive is never read into memory.
 *  - each song keeps the computer's `libraryId`, so the computer's likes and
 *    playlists point at the same tracks here. Ids that still differ (catalog
 *    tracks, a phone copy imported by hand earlier) are mapped.
 *  - likes and playlists are union-merged into this phone's record; nothing
 *    already on the phone is dropped.
 *  - keys and settings are left under `PWA_TRANSFER_SETTINGS_KEY`; the local
 *    API serves them as `/api/device-keys`, and the app's existing adoption
 *    pass fills only this phone's blanks.
 *
 * Importing the same file again is safe: songs already here are updated in
 * place, and an import that stopped halfway continues where it left off.
 */

export const TRANSFER_ARCHIVE_FORMAT = "turkify-transfer";
export const TRANSFER_ARCHIVE_VERSION = 1;
export const TRANSFER_MANIFEST_ENTRY = "turkify-transfer.json";
export const PWA_TRANSFER_SETTINGS_KEY = "turkify:pwa-transfer-settings:v1";

const LIBRARY_STORAGE_KEY = "turkify:library:v1";
const BLOCK = 512;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_COVER_BYTES = 5 * 1024 * 1024;
const MAX_LIKED_IDS = 5_000;
const MAX_REMOVED_IDS = 5_000;
const MAX_PLAYLISTS = 200;
const MAX_TRACK_IDS_PER_PLAYLIST = 2_000;
const MAX_EXTERNAL_TRACKS = 2_000;
const MAX_ID_LENGTH = 512;
const MAX_TEXT_LENGTH = 200;

// The archive carries video podcasts too, so the map covers both containers.
// `.webm` is listed once as audio (it plays either way).
const MEDIA_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
};
const COVER_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/** The picked file is not a readable Turkify transfer archive. */
export class TransferArchiveError extends Error {}

export interface TransferImportRepository {
  list(): Promise<PwaAudioRecord[]>;
  put(record: PwaAudioRecord): Promise<void>;
}

export interface TransferImportStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface TransferImportProgress {
  done: number;
  total: number;
}

export interface TransferImportOptions {
  repository?: TransferImportRepository;
  storage?: TransferImportStorage;
  onProgress?: (progress: TransferImportProgress) => void;
  now?: () => number;
}

export interface TransferImportResult {
  added: number;
  updated: number;
  skipped: number;
  covers: number;
  likes: number;
  playlists: number;
  settings: boolean;
  libraryError: boolean;
}

interface ArchiveEntry {
  offset: number;
  size: number;
}

interface ManifestTrack {
  trackId: string;
  entry: string;
  fileName: string;
  meta: PwaTrackMeta;
  cover?: { entry: string; fileName: string };
}

interface TransferManifest {
  tracks: ManifestTrack[];
  library: LibraryState | null;
  settings: Record<string, unknown> | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot <= 0 ? "" : fileName.slice(dot).toLowerCase();
}

function isPlainName(value: unknown, types: Record<string, string>): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 240 &&
    !value.startsWith(".") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    types[extensionOf(value)] !== undefined
  );
}

function text(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_TEXT_LENGTH) : "";
}

function cleanId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id && id.length <= MAX_ID_LENGTH && !id.startsWith("blob:") ? id : null;
}

function cleanIdList(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const id = cleanId(item);
    if (id) out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

function cleanLibrary(value: unknown): LibraryState | null {
  if (!isRecord(value)) return null;
  const playlists: Playlist[] = [];
  if (Array.isArray(value.playlists)) {
    for (const item of value.playlists) {
      if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
      if (typeof item.createdAt !== "number" || !Array.isArray(item.trackIds)) continue;
      const id = cleanId(item.id);
      if (!id) continue;
      playlists.push({
        ...(item as unknown as Playlist),
        id,
        name: item.name.trim().slice(0, 60),
        trackIds: cleanIdList(item.trackIds, MAX_TRACK_IDS_PER_PLAYLIST),
      });
      if (playlists.length >= MAX_PLAYLISTS) break;
    }
  }
  const externalTracks = Array.isArray(value.externalTracks)
    ? value.externalTracks
        .filter((item): item is ExternalTrack =>
          isRecord(item) &&
          (item.source === "spotify" || item.source === "youtube") &&
          typeof item.id === "string" &&
          item.id.length > 0)
        .slice(0, MAX_EXTERNAL_TRACKS)
    : [];
  return {
    likedIds: cleanIdList(value.likedIds, MAX_LIKED_IDS),
    playlists,
    removedTrackIds: cleanIdList(value.removedTrackIds, MAX_REMOVED_IDS),
    externalTracks,
  };
}

function cleanMeta(track: Record<string, unknown>, fileName: string): PwaTrackMeta {
  const dot = fileName.lastIndexOf(".");
  const meta: PwaTrackMeta = {
    title: text(track.title) || (dot > 0 ? fileName.slice(0, dot) : fileName).slice(0, 80),
    artist: text(track.artist),
    album: text(track.album),
    duration: typeof track.duration === "number" && Number.isFinite(track.duration) && track.duration > 0
      ? track.duration
      : 0,
  };
  if (track.origin === "spotify" || track.origin === "youtube") meta.origin = track.origin;
  if (
    typeof track.externalId === "string" &&
    track.externalId.length > 0 &&
    track.externalId.length <= 120 &&
    !/[\\/]/.test(track.externalId)
  ) {
    meta.externalId = track.externalId;
  }
  if (typeof track.libraryId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(track.libraryId)) {
    meta.libraryId = track.libraryId;
  }
  if (Array.isArray(track.previousFileNames)) {
    const names = track.previousFileNames
      .filter((name): name is string =>
        typeof name === "string" && name.length > 0 && !name.startsWith(".") && !/[\\/]/.test(name))
      .slice(0, 50);
    if (names.length > 0) meta.previousFileNames = names;
  }
  return meta;
}

function invalidArchive(): TransferArchiveError {
  return new TransferArchiveError("Not a Turkify transfer archive.");
}

function cleanManifest(value: unknown): TransferManifest {
  if (
    !isRecord(value) ||
    value.format !== TRANSFER_ARCHIVE_FORMAT ||
    value.version !== TRANSFER_ARCHIVE_VERSION ||
    !Array.isArray(value.tracks)
  ) {
    throw invalidArchive();
  }
  const tracks: ManifestTrack[] = [];
  for (const item of value.tracks) {
    if (!isRecord(item) || typeof item.entry !== "string") continue;
    const fileName = item.fileName;
    if (!isPlainName(fileName, MEDIA_TYPES)) continue;
    const rawCover = isRecord(item.cover) ? item.cover : null;
    const coverName = rawCover?.fileName;
    const cover = rawCover && typeof rawCover.entry === "string" && isPlainName(coverName, COVER_TYPES)
      ? { entry: rawCover.entry, fileName: coverName }
      : undefined;
    const meta = cleanMeta(item, fileName);
    const fallbackId = meta.libraryId ? `download-${meta.libraryId}` : `disk-${fileName}`;
    tracks.push({
      trackId: cleanId(item.trackId) ?? fallbackId,
      entry: item.entry,
      fileName,
      meta,
      ...(cover ? { cover } : {}),
    });
  }
  return {
    tracks,
    library: cleanLibrary(value.library),
    settings: isRecord(value.settings) ? value.settings : null,
  };
}

function headerText(header: Uint8Array, start: number, length: number): string {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  return new TextDecoder().decode(end < 0 ? field : field.subarray(0, end));
}

/** Indexes the tar by reading only its 512-byte headers. */
export async function readTransferArchiveIndex(archive: Blob): Promise<Map<string, ArchiveEntry>> {
  const entries = new Map<string, ArchiveEntry>();
  let offset = 0;
  while (offset + BLOCK <= archive.size) {
    const header = new Uint8Array(await archive.slice(offset, offset + BLOCK).arrayBuffer());
    if (header.every((byte) => byte === 0)) break;
    let checksum = 0;
    for (let index = 0; index < BLOCK; index += 1) {
      checksum += index >= 148 && index < 156 ? 0x20 : header[index] ?? 0;
    }
    const sizeText = headerText(header, 124, 12).trim();
    const size = /^[0-7]+$/.test(sizeText) ? parseInt(sizeText, 8) : Number.NaN;
    const name = headerText(header, 0, 100);
    if (checksum !== parseInt(headerText(header, 148, 8).trim(), 8) || !Number.isFinite(size) || !name) {
      throw invalidArchive();
    }
    const dataOffset = offset + BLOCK;
    if (dataOffset + size > archive.size) {
      throw new TransferArchiveError("The transfer archive is incomplete.");
    }
    const type = header[156];
    if (type === 0x30 || type === 0) entries.set(name, { offset: dataOffset, size });
    offset = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
  }
  return entries;
}

/** The id this phone's library gives a record; must match `/api/media/list` + `useDiskLibrary`. */
export function pwaTrackId(record: Pick<PwaAudioRecord, "id" | "fileName" | "meta">): string {
  if (!record.meta) return `download-${record.id}`;
  return record.meta.libraryId ? `download-${record.meta.libraryId}` : `disk-${record.fileName}`;
}

function transferIdentity(meta: PwaTrackMeta | undefined): string | null {
  if (!meta?.externalId) return null;
  return `${meta.origin ?? ""}|${meta.externalId}`.toLocaleLowerCase("en-US");
}

function appendIds(out: string[], seen: Set<string>, ids: string[], mapping: Record<string, string>, cap: number): void {
  for (const raw of ids) {
    if (out.length >= cap) break;
    const id = mapping[raw] ?? raw;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
}

function mergeIds(
  local: string[],
  remote: string[],
  localMapping: Record<string, string>,
  remoteMapping: Record<string, string>,
  cap: number,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  appendIds(out, seen, local, localMapping, cap);
  appendIds(out, seen, remote, remoteMapping, cap);
  return out;
}

/**
 * Union merge with the paired-device pull's rules: nothing on the phone is
 * dropped and the phone's order comes first; a playlist on both sides (same
 * id or name) gains the computer's missing tracks; a computer-only playlist
 * is adopted whole.
 */
export function mergeTransferLibrary(
  local: LibraryState | null,
  remote: LibraryState | null,
  localMapping: Record<string, string> = {},
  remoteMapping: Record<string, string> = {},
): LibraryState {
  const empty: LibraryState = { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] };
  const base = local ?? empty;
  const incoming = remote ?? empty;

  const playlists: Playlist[] = base.playlists.map((playlist) => ({
    ...playlist,
    trackIds: mergeIds(playlist.trackIds, [], localMapping, {}, MAX_TRACK_IDS_PER_PLAYLIST),
  }));
  for (const playlist of incoming.playlists) {
    const trackIds = mergeIds([], playlist.trackIds, {}, remoteMapping, MAX_TRACK_IDS_PER_PLAYLIST);
    const target = playlists.find((candidate) => candidate.id === playlist.id || candidate.name === playlist.name);
    if (target) {
      target.trackIds = mergeIds(target.trackIds, trackIds, {}, {}, MAX_TRACK_IDS_PER_PLAYLIST);
    } else if (playlists.length < MAX_PLAYLISTS) {
      playlists.push({ ...playlist, trackIds });
    }
  }

  const externalTracks: ExternalTrack[] = [];
  const seenExternal = new Set<string>();
  for (const track of [...base.externalTracks, ...incoming.externalTracks]) {
    const key = `${track.source}|${track.id}`;
    if (seenExternal.has(key)) continue;
    seenExternal.add(key);
    externalTracks.push(track);
    if (externalTracks.length >= MAX_EXTERNAL_TRACKS) break;
  }

  return {
    likedIds: mergeIds(base.likedIds, incoming.likedIds, localMapping, remoteMapping, MAX_LIKED_IDS),
    playlists,
    removedTrackIds: mergeIds(base.removedTrackIds, incoming.removedTrackIds, localMapping, remoteMapping, MAX_REMOVED_IDS),
    externalTracks,
  };
}

function readLocalLibrary(storage: TransferImportStorage): LibraryState | null {
  try {
    const raw = storage.getItem(LIBRARY_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && parsed.version === 1 ? cleanLibrary(parsed) : null;
  } catch {
    return null;
  }
}

function remapKeys(record: Record<string, unknown>, mapping: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [mapping[key] ?? key, value]));
}

export async function importTransferArchive(
  archive: Blob,
  options: TransferImportOptions = {},
): Promise<TransferImportResult> {
  const repository = options.repository ?? pwaAudioRepository;
  const storage = options.storage ?? window.localStorage;
  const now = options.now ?? Date.now;

  const index = await readTransferArchiveIndex(archive);
  const manifestEntry = index.get(TRANSFER_MANIFEST_ENTRY);
  if (!manifestEntry || manifestEntry.size > MAX_MANIFEST_BYTES) throw invalidArchive();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await archive.slice(manifestEntry.offset, manifestEntry.offset + manifestEntry.size).text());
  } catch {
    throw invalidArchive();
  }
  const manifest = cleanManifest(parsed);

  const result: TransferImportResult = {
    added: 0,
    updated: 0,
    skipped: 0,
    covers: 0,
    likes: manifest.library?.likedIds.length ?? 0,
    playlists: manifest.library?.playlists.length ?? 0,
    settings: false,
    libraryError: false,
  };
  const byName = new Map(
    (await repository.list()).map((record) => [record.fileName.toLocaleLowerCase("en-US"), record]),
  );
  const byIdentity = new Map<string, PwaAudioRecord>();
  const byLibraryId = new Map<string, PwaAudioRecord>();
  for (const record of byName.values()) {
    const identity = transferIdentity(record.meta);
    if (identity) byIdentity.set(identity, record);
    if (record.meta?.libraryId) byLibraryId.set(record.meta.libraryId, record);
  }
  const seenIncoming = new Set<string>();
  // Old phone id -> new phone id (a hand-imported copy that now gains the computer's id).
  const localMapping: Record<string, string> = {};
  // Computer id -> phone id (catalog tracks, a differently cased existing file).
  const remoteMapping: Record<string, string> = {};
  const total = manifest.tracks.length;
  options.onProgress?.({ done: 0, total });

  for (const [position, track] of manifest.tracks.entries()) {
    const identity = transferIdentity(track.meta);
    if (identity && seenIncoming.has(identity)) {
      result.skipped += 1;
      options.onProgress?.({ done: position + 1, total });
      continue;
    }
    if (identity) seenIncoming.add(identity);
    const audio = index.get(track.entry);
    if (!audio || audio.size === 0 || audio.size > PWA_MAX_AUDIO_BYTES) {
      result.skipped += 1;
    } else {
      const coverEntry = track.cover ? index.get(track.cover.entry) : undefined;
      const cover = track.cover && coverEntry && coverEntry.size > 0 && coverEntry.size <= MAX_COVER_BYTES
        ? archive.slice(coverEntry.offset, coverEntry.offset + coverEntry.size, COVER_TYPES[extensionOf(track.cover.fileName)])
        : undefined;
      const key = track.fileName.toLocaleLowerCase("en-US");
      const current = (identity && byIdentity.get(identity))
        ?? (track.meta.libraryId ? byLibraryId.get(track.meta.libraryId) : undefined)
        ?? byName.get(key);
      const stamp = now();
      const coverFields = cover ? { cover, coverUpdatedAt: stamp } : {};
      const record: PwaAudioRecord = current
        ? { ...current, meta: track.meta, ...coverFields }
        : {
            id: createStableId(),
            fileName: track.fileName,
            blob: archive.slice(audio.offset, audio.offset + audio.size, MEDIA_TYPES[extensionOf(track.fileName)]),
            size: audio.size,
            modifiedAt: stamp,
            meta: track.meta,
            ...coverFields,
          };
      await repository.put(record);
      byName.set(key, record);
      if (identity) byIdentity.set(identity, record);
      if (record.meta?.libraryId) byLibraryId.set(record.meta.libraryId, record);
      if (current) {
        result.updated += 1;
        const before = pwaTrackId(current);
        if (before !== pwaTrackId(record)) localMapping[before] = pwaTrackId(record);
      } else {
        result.added += 1;
      }
      if (cover) result.covers += 1;
      if (track.trackId !== pwaTrackId(record)) remoteMapping[track.trackId] = pwaTrackId(record);
    }
    options.onProgress?.({ done: position + 1, total });
  }

  const merged = mergeTransferLibrary(readLocalLibrary(storage), manifest.library, localMapping, remoteMapping);
  try {
    storage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify({ version: 1, ...merged }));
  } catch {
    result.libraryError = true;
  }

  if (manifest.settings && Object.keys(manifest.settings).length > 0) {
    const bundle: Record<string, unknown> = { ...manifest.settings };
    if (isRecord(bundle.history)) bundle.history = remapKeys(bundle.history, remoteMapping);
    if (isRecord(bundle.trackRemix)) bundle.trackRemix = remapKeys(bundle.trackRemix, remoteMapping);
    Object.assign(bundle, remapWrappedTransferIds(bundle, remoteMapping, now()));
    try {
      storage.setItem(PWA_TRANSFER_SETTINGS_KEY, JSON.stringify(bundle));
      result.settings = true;
    } catch {
      result.libraryError = true;
    }
  }
  return result;
}
