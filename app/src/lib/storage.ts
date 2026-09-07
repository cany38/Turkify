import type { LibraryState, Playlist } from "./types";

export const LIBRARY_STORAGE_KEY = "turkify:library:v1";
export const LIBRARY_STORAGE_VERSION = 1;

interface StoredLibrary {
  version: number;
  likedIds: string[];
  playlists: Playlist[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isPlaylist(value: unknown): value is Playlist {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    Array.isArray(v.trackIds) &&
    (v.trackIds as unknown[]).every((t) => typeof t === "string") &&
    typeof v.createdAt === "number"
  );
}

/** Lokal (oturumluk) id'ler kalıcı kayda yazılmaz. */
export function isPersistableTrackId(id: string): boolean {
  return !id.startsWith("local-") && !id.startsWith("blob:");
}

function sanitize(input: LibraryState): StoredLibrary {
  const likedIds = input.likedIds.filter(
    (id) => typeof id === "string" && isPersistableTrackId(id),
  );
  const playlists = input.playlists
    .filter((p) => isPlaylist(p))
    .map((p) => ({
      ...p,
      name: p.name.trim().slice(0, 60),
      trackIds: p.trackIds.filter(
        (id) => typeof id === "string" && isPersistableTrackId(id),
      ),
    }));
  return { version: LIBRARY_STORAGE_VERSION, likedIds, playlists };
}

export function loadLibrary(): LibraryState | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const raw = window.localStorage.getItem(LIBRARY_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== LIBRARY_STORAGE_VERSION) return null;
    const likedIds = isStringArray(obj.likedIds) ? obj.likedIds : [];
    const playlists = Array.isArray(obj.playlists)
      ? (obj.playlists as unknown[]).filter(isPlaylist)
      : [];
    const cleaned = sanitize({ likedIds, playlists });
    return { likedIds: cleaned.likedIds, playlists: cleaned.playlists };
  } catch {
    // Bozuk kayıt uygulamayı çökertmesin; yok say.
    return null;
  }
}

export function saveLibrary(state: LibraryState): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    const payload = sanitize(state);
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    // Kota dolması / erişim engeli sessizce yok sayılır.
    return false;
  }
}
