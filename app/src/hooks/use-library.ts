"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CreatePlaylistResult,
  ExternalTrack,
  LibraryState,
  Playlist,
  PlaylistMutationResult,
} from "../lib/types";
import { LIBRARY_STORAGE_KEY, loadLibrary, migrateLocalIdsToDisk, saveLibrary } from "../lib/storage";
import { sanitizePlaylistName } from "../lib/playlist-name";
import { toTurkishLower } from "../data/tracks";
import { useI18n } from "../components/locale-provider";
import { remapLibraryState } from "../lib/library-identity";
import { mergeLibraryChanges, remapServerBase, sameLibraryState, stripOversizedCovers } from "../lib/library-merge";
import { HISTORY_KEY, playlistHistoryKey } from "../lib/listening-history";

const initialState: LibraryState = { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] };

/** Why the last server save did not land; the notice maps it to a message. */
export type LibrarySaveError = "unreadable" | "tooLarge" | null;

/**
 * A save that landed but left something behind. The record is safe on the
 * server, so the notice maps it to an informational message, not an error.
 */
export type LibrarySaveNotice = "coverDropped" | null;

/**
 * Upper bound for a cover data URL. Matches the server's per-cover field
 * limit (`library-store.ts` MAX_COVER_LENGTH, 2 MB): a bigger cover is
 * dropped by the server (or rejected as an oversized body) and vanishes on
 * the next reload.
 */
const MAX_COVER_DATA_URL_LENGTH = 2 * 1024 * 1024;

/**
 * Upper bound for the whole save body. Matches the server's request limit
 * (`api/library/route.ts` MAX_BODY_BYTES, 8 MB); a body over it is a 413 that
 * repeats on every later save until the covers come off.
 */
const MAX_LIBRARY_BODY_BYTES = 8 * 1024 * 1024;

function normalizeName(name: string): string {
  return toTurkishLower(name.trim());
}

/** Whether any record worth migrating to the server exists yet. */
function hasLibraryContent(state: LibraryState): boolean {
  return (
    state.likedIds.length > 0 ||
    state.playlists.length > 0 ||
    state.removedTrackIds.length > 0 ||
    (state.externalTracks ?? []).length > 0
  );
}

/** `{ state, revision }` from a library answer; an older server has no revision. */
async function readLibraryAnswer(
  res: Response,
): Promise<{ state: LibraryState | null; revision: number | null } | null> {
  try {
    const data = (await res.json()) as { state?: LibraryState | null; revision?: unknown };
    return {
      state: data.state ?? null,
      revision: typeof data.revision === "number" ? data.revision : null,
    };
  } catch {
    return null;
  }
}

/**
 * The state another tab's `storage` write should put on this page, or null
 * when it changes nothing worth adopting.
 *
 * An empty record never replaces content this page holds: a fresh tab that
 * never reached the server writes one, and taking it would drop the library
 * the other tab is still showing. A real clear reaches the server and comes
 * back through the normal read, so ignoring it here loses nothing.
 */
export function storedLibraryUpdate(
  incoming: LibraryState | null,
  current: LibraryState,
): LibraryState | null {
  if (!incoming) return null;
  if (!hasLibraryContent(incoming) && hasLibraryContent(current)) return null;
  if (sameLibraryState(incoming, current)) return null;
  return incoming;
}

export function useLibrary() {
  const { t } = useI18n();
  const [likedIds, setLikedIds] = useState<string[]>(initialState.likedIds);
  const [playlists, setPlaylists] = useState<Playlist[]>(initialState.playlists);
  const [removedTrackIds, setRemovedTrackIds] = useState<string[]>(
    initialState.removedTrackIds,
  );
  const [externalTracks, setExternalTracks] = useState<ExternalTrack[]>(
    initialState.externalTracks,
  );
  const [hydrated, setHydrated] = useState(false);
  const serverSaveChainRef = useRef(Promise.resolve());
  // True once a full record shows on the server/migration path; stops an
  // empty snapshot from overwriting the full one.
  // Written only in async callbacks, read in the effect body.
  const serverHasContentRef = useRef(false);
  // Nothing goes to the server before it has answered once. A page that could
  // not read it at startup runs on its local copy, which may be older than
  // what another device or a transfer put there; pushing it used to overwrite
  // those likes and lists on the first change.
  const serverReadyRef = useRef(false);
  // Bumped when the server answers late and is empty, so the save effect
  // moves the local record up exactly as a first launch would.
  const [serverSaveNudge, setServerSaveNudge] = useState(0);
  // Set when a save cannot reach the server record (409 with no state, 503):
  // the local copy stays, the base revision is kept, and the next save
  // retries. Never silently dropped.
  const [librarySaveError, setLibrarySaveError] = useState<LibrarySaveError>(null);
  // A save that landed but dropped an oversized cover: the record is safe, so
  // this is information the user sees, never a failure.
  const [librarySaveNotice, setLibrarySaveNotice] = useState<LibrarySaveNotice>(null);
  // The server state this page last took over. Writing it straight back is an
  // echo, not a save, and an echo that lands after a transfer's merge put the
  // pre-merge library back over it.
  const adoptedRef = useRef<LibraryState | null>(null);
  // The server state and revision the next save builds on. A save names the
  // revision; when another device saved in between, the server says so and
  // this page folds its own changes into theirs instead of overwriting them.
  const serverBaseRef = useRef<{ state: LibraryState | null; revision: number | null }>({
    state: null,
    revision: null,
  });
  const likedIdsRef = useRef(likedIds);
  const playlistsRef = useRef(playlists);
  const removedTrackIdsRef = useRef(removedTrackIds);
  const externalTracksRef = useRef(externalTracks);

  useEffect(() => {
    likedIdsRef.current = likedIds;
    playlistsRef.current = playlists;
    removedTrackIdsRef.current = removedTrackIds;
    externalTracksRef.current = externalTracks;
  }, [likedIds, playlists, removedTrackIds, externalTracks]);

  const currentState = useCallback((): LibraryState => ({
    likedIds: likedIdsRef.current,
    playlists: playlistsRef.current,
    removedTrackIds: removedTrackIdsRef.current,
    externalTracks: externalTracksRef.current,
  }), []);

  /**
   * Takes over a server record that has content; the server is the source.
   * Changes this page made since its last sync are not dropped: they are
   * folded into the newer state, and only then is there anything to save.
   */
  const adoptServerState = useCallback((server: LibraryState, revision: number | null = null) => {
    const theirs: LibraryState = { ...server, externalTracks: server.externalTracks ?? [] };
    const base = serverReadyRef.current ? serverBaseRef.current.state : null;
    const local = currentState();
    const next = base && !sameLibraryState(base, local) ? mergeLibraryChanges(base, local, theirs) : theirs;
    serverHasContentRef.current = true;
    serverReadyRef.current = true;
    serverBaseRef.current = { state: theirs, revision };
    adoptedRef.current = next === theirs ? theirs : null;
    setLikedIds(next.likedIds);
    setPlaylists(next.playlists);
    setRemovedTrackIds(next.removedTrackIds);
    setExternalTracks(next.externalTracks);
    saveLibrary(next);
  }, [currentState]);

  // Read once on the client; never write before the read commits. Cancellable
  // async init, so a StrictMode replay never lets empty state crush the record.
  // The server file is the source: applied when present, otherwise the local
  // record moves up on first launch. No server contact means local continues.
  useEffect(() => {
    let cancelled = false;
    void migrateLocalIdsToDisk()
      .then(() => loadLibrary())
      .then(async (stored) => {
        if (cancelled) return;
        // The server file is the source; but "file exists" is not enough, it
        // must be full inside. Empty file + full local record = first
        // migration: local moves up, local is used.
        let server: LibraryState | null = null;
        // Only a read that answered may decide the server is empty; a failed
        // one (dev compile, a hiccup) is retried, never taken as "empty".
        let serverRead = false;
        let serverRevision: number | null = null;
        for (let attempt = 0; attempt < 3 && !serverRead && !cancelled; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
          try {
            // A request that never answers must not hold the library unhydrated.
            const res = await fetch("/api/library", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
            if (res.ok) {
              const answer = await readLibraryAnswer(res);
              if (answer) {
                server = answer.state;
                serverRevision = answer.revision;
                serverRead = true;
              }
            }
          } catch {
            // No server contact means local continues; music keeps playing.
          }
        }
        if (cancelled) return;
        const serverHas = server !== null && hasLibraryContent(server);
        const localHas = stored !== null && hasLibraryContent(stored);
        if (serverHas && server) {
          adoptServerState(server, serverRevision);
        } else {
          if (localHas && serverRead) {
            // Migration starts: full content on the way, drop the empty guard.
            serverHasContentRef.current = true;
            const migrated = await fetch("/api/library", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                state: stored,
                ...(serverRevision !== null ? { baseRevision: serverRevision } : {}),
              }),
            }).catch(() => null);
            const saved = migrated?.ok ? await readLibraryAnswer(migrated) : null;
            if (saved) serverBaseRef.current = { state: stored, revision: saved.revision };
          } else if (serverRead) {
            serverBaseRef.current = { state: server, revision: serverRevision };
          }
          serverReadyRef.current = serverRead;
          if (stored) {
            setLikedIds(stored.likedIds);
            setPlaylists(stored.playlists);
            setRemovedTrackIds(stored.removedTrackIds);
            setExternalTracks(stored.externalTracks ?? []);
          }
        }
        setHydrated(true);
        // The server never answered: keep asking, and decide exactly as above
        // once it does. Until then changes stay in the local copy only.
        while (!cancelled && !serverReadyRef.current) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          if (cancelled || serverReadyRef.current) return;
          try {
            const res = await fetch("/api/library", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
            if (!res.ok) continue;
            const answer = await readLibraryAnswer(res);
            if (!answer) continue;
            const late = answer.state;
            if (cancelled || serverReadyRef.current) return;
            if (late && hasLibraryContent(late)) {
              adoptServerState(late, answer.revision);
            } else {
              serverBaseRef.current = { state: late, revision: answer.revision };
              serverReadyRef.current = true;
              setServerSaveNudge((value) => value + 1);
            }
          } catch {
            // Still unreachable; the next round asks again.
          }
        }
      });
    return () => {
      cancelled = true;
    };
  }, [adoptServerState]);

  /**
   * Re-reads the library after a device transfer merged into it.
   *
   * The merge happens on the server, behind this page's back. Without this
   * the page would not only miss the likes and lists that arrived - its own
   * save, which runs on the next change, would push the pre-merge state
   * straight back over them. So this is as much about not losing the merge as
   * it is about showing it.
   *
   * Only a server record with content replaces what is on screen; an empty
   * read is ignored, exactly as at startup.
   */
  useEffect(() => {
    const adopt = () => {
      void (async () => {
        try {
          const res = await fetch("/api/library", { cache: "no-store" });
          if (!res.ok) return;
          const answer = await readLibraryAnswer(res);
          const server = answer?.state ?? null;
          if (!server || !hasLibraryContent(server)) return;
          adoptServerState(server, answer?.revision ?? null);
        } catch {
          // A failed read leaves the page as it was; the next one may work.
        }
      })();
    };
    window.addEventListener("turkify-library-updated", adopt);
    return () => window.removeEventListener("turkify-library-updated", adopt);
  }, [adoptServerState]);

  /**
   * Another tab's write reaches this one only through the `storage` event;
   * without it the tabs drift apart and the next save from either side pushes
   * its stale copy over the other's. Adopting the newer local record is enough
   * here: a write that truly races still goes through the server merge.
   */
  useEffect(() => {
    if (!hydrated) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== LIBRARY_STORAGE_KEY) return;
      const next = storedLibraryUpdate(loadLibrary(), currentState());
      if (!next) return;
      likedIdsRef.current = next.likedIds;
      playlistsRef.current = next.playlists;
      removedTrackIdsRef.current = next.removedTrackIds;
      externalTracksRef.current = next.externalTracks;
      setLikedIds(next.likedIds);
      setPlaylists(next.playlists);
      setRemovedTrackIds(next.removedTrackIds);
      setExternalTracks(next.externalTracks);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [hydrated, currentState]);

  // Never save empty state before the read commits (so user data survives).
  // The local backup always writes; the server file queues up, last state wins.
  // An empty snapshot never moves up unless a full record showed on the server
  // (an empty PUT from a fresh profile must not crush the full file).
  useEffect(() => {
    if (!hydrated) return;
    const snapshot: LibraryState = { likedIds, playlists, removedTrackIds, externalTracks };
    saveLibrary(snapshot);
    if (!serverReadyRef.current) return;
    const adopted = adoptedRef.current;
    if (
      adopted &&
      adopted.likedIds === likedIds &&
      adopted.playlists === playlists &&
      adopted.removedTrackIds === removedTrackIds &&
      adopted.externalTracks === externalTracks
    ) {
      return;
    }
    if (!hasLibraryContent(snapshot) && !serverHasContentRef.current) return;
    serverSaveChainRef.current = serverSaveChainRef.current
      .then(async () => {
        // The newest state goes, whichever change queued this save, and it
        // names the revision it builds on.
        const latest = currentState();
        const base = serverBaseRef.current;
        const encodeBody = (state: LibraryState): string =>
          JSON.stringify({
            state,
            ...(base.revision !== null ? { baseRevision: base.revision } : {}),
          });
        // A cover over the per-cover limit, or a body over the server's total
        // limit, would make the whole save fail with a 413; drop covers until
        // the encoded body fits.
        const { state: payload, dropped } = stripOversizedCovers(latest, {
          maxCoverLength: MAX_COVER_DATA_URL_LENGTH,
          maxBodyBytes: MAX_LIBRARY_BODY_BYTES,
          measureBody: (state) => new TextEncoder().encode(encodeBody(state)).length,
        });
        const res = await fetch("/api/library", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: encodeBody(payload),
        });
        if (res.status === 409) {
          // Another device saved first: take its state with this page's
          // changes folded in; the save that follows carries both.
          const answer = await readLibraryAnswer(res);
          if (answer?.state) {
            adoptServerState(answer.state, answer.revision);
            setLibrarySaveError(null);
            setLibrarySaveNotice(null);
          } else if (answer) {
            // No usable record on the server (missing or corrupt): build on
            // its revision and save again, so this page's library replaces
            // it instead of being dropped.
            serverBaseRef.current = { state: null, revision: answer.revision };
            setServerSaveNudge((value) => value + 1);
          }
          return;
        }
        if (res.status === 503) {
          // Server file unreadable: same as a stateless 409, keep base and retry later.
          setLibrarySaveError("unreadable");
          return;
        }
        if (res.status === 413) {
          // Request body over the server limit: keep the base and tell the
          // user; the next save retries. Oversized covers were stripped above.
          setLibrarySaveError("tooLarge");
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const answer = await readLibraryAnswer(res);
        if (answer) serverBaseRef.current = { state: payload, revision: answer.revision };
        setLibrarySaveError(null);
        setLibrarySaveNotice(dropped ? "coverDropped" : null);
      })
      .catch(() => undefined);
  }, [
    hydrated,
    likedIds,
    playlists,
    removedTrackIds,
    externalTracks,
    serverSaveNudge,
    currentState,
    adoptServerState,
  ]);

  const isLiked = useCallback(
    (id: string) => likedIds.includes(id),
    [likedIds],
  );

  const toggleLike = useCallback((id: string) => {
    setLikedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  /** Drops these likes and the stream copies kept for them. */
  const unlikeIds = useCallback((ids: string[]) => {
    setLikedIds((prev) => prev.filter((id) => !ids.includes(id)));
    setExternalTracks((prev) => prev.filter((t) => !ids.includes(t.id)));
  }, []);

  /**
   * Liking an undownloaded search hit: the id goes to likes, and a copy of
   * the card itself is kept so it can play in the Liked view. Unliking
   * deletes the copy too.
   */
  const toggleExternalLike = useCallback((track: ExternalTrack) => {
    const liked = likedIdsRef.current.includes(track.id);
    toggleLike(track.id);
    setExternalTracks((prev) =>
      liked
        ? prev.filter((t) => t.id !== track.id)
        : [...prev.filter((t) => t.id !== track.id), track],
    );
  }, [toggleLike]);

  const createPlaylist = useCallback(
    (rawName: string, cover?: string): CreatePlaylistResult => {
      const name = sanitizePlaylistName(rawName, "");
      if (name.length === 0) {
        return { ok: false, message: t.playlists.emptyName };
      }
      const normalized = normalizeName(name.slice(0, 60));
      const duplicate = playlists.some((p) => normalizeName(p.name) === normalized);
      if (duplicate) {
        return { ok: false, message: t.playlists.duplicateName };
      }
      // An oversized cover would blow the quota, so create coverless.
      const trimmedCover = cover && cover.length > 0 ? cover : undefined;
      const coverTooLarge =
        trimmedCover !== undefined &&
        trimmedCover.length > MAX_COVER_DATA_URL_LENGTH;
      const playlist: Playlist = {
        id: `pl-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        name: name.slice(0, 60),
        trackIds: [],
        createdAt: Date.now(),
        ...(trimmedCover !== undefined && !coverTooLarge
          ? { cover: trimmedCover }
          : {}),
      };
      setPlaylists((prev) => [...prev, playlist]);
      if (coverTooLarge) {
        return { ok: true, message: t.playlistPanel.coverTooLarge, playlist };
      }
      return { ok: true, message: t.playlists.created({ name: playlist.name }), playlist };
    },
    [playlists, t],
  );

  const deletePlaylist = useCallback((playlistId: string) => {
    setPlaylists((prev) => prev.filter((p) => p.id !== playlistId));
    // Drop the list's listening record too, so a future list reusing the id
    // does not inherit the old count.
    const key = playlistHistoryKey(playlistId);
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (raw) {
        const history = JSON.parse(raw) as Record<string, unknown>;
        if (history && typeof history === "object" && !Array.isArray(history) && key in history) {
          delete history[key];
          localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
        }
      }
    } catch {
      // History cleanup is best effort; it must not block the delete.
    }
    // The player keeps its own in-memory copy of the history and writes the
    // whole record back on the next track, which resurrects the key deleted
    // above. Tell it which list went away so it drops the same key.
    window.dispatchEvent(
      new CustomEvent("turkify-playlist-deleted", { detail: { playlistId } }),
    );
  }, []);

  const updatePlaylist = useCallback(
    (
      playlistId: string,
      patch: { name?: string; cover?: string; removeCover?: boolean },
    ): PlaylistMutationResult => {
      const target = playlists.find((p) => p.id === playlistId);
      if (!target) return { ok: false, message: t.playlists.notFound };
      let nextName = target.name;
      if (patch.name !== undefined) {
        const name = sanitizePlaylistName(patch.name, "");
        if (name.length === 0) return { ok: false, message: t.playlists.emptyName };
        const normalized = normalizeName(name);
        const duplicate = playlists.some(
          (p) => p.id !== playlistId && normalizeName(p.name) === normalized,
        );
        if (duplicate) return { ok: false, message: t.playlists.duplicateName };
        nextName = name;
      }
      let nextCover = target.cover;
      let coverTooLarge = false;
      if (patch.removeCover) {
        nextCover = undefined;
      } else if (patch.cover !== undefined) {
        if (patch.cover.length === 0) {
          nextCover = undefined;
        } else if (patch.cover.length > MAX_COVER_DATA_URL_LENGTH) {
          // The current image is kept; an info message returns.
          coverTooLarge = true;
        } else {
          nextCover = patch.cover;
        }
      }
      setPlaylists((prev) =>
        prev.map((p) =>
          p.id === playlistId ? { ...p, name: nextName, cover: nextCover } : p,
        ),
      );
      if (coverTooLarge) return { ok: true, message: t.playlistPanel.coverTooLarge };
      return { ok: true, message: t.playlistPanel.updated({ name: nextName }) };
    },
    [playlists, t],
  );

  const addTrackToPlaylist = useCallback(
    (playlistId: string, trackId: string): PlaylistMutationResult => {
      const target = playlists.find((p) => p.id === playlistId);
      if (!target) return { ok: false, message: t.playlists.notFound };
      if (target.trackIds.includes(trackId)) {
        return { ok: false, message: t.playlists.alreadyInList };
      }
      setPlaylists((prev) =>
        prev.map((p) =>
          p.id === playlistId ? { ...p, trackIds: [...p.trackIds, trackId] } : p,
        ),
      );
      return { ok: true, message: t.playlists.addedToList({ name: target.name }) };
    },
    [playlists, t],
  );

  const importSpotifyPlaylist = useCallback((name: string, cover: string | undefined, importedTracks: Playlist["importedTracks"], spotifyId: string) => {
    const existing = playlists.find((playlist) => playlist.spotifyId === spotifyId);
    // The source list may hold one track twice; the first wins so React keys never collide.
    const seen = new Set<string>();
    const uniqueImports = (importedTracks ?? []).filter((track) => {
      if (seen.has(track.id)) return false;
      seen.add(track.id);
      return true;
    });
    const trackIds = uniqueImports.map((track) => track.id);
    if (existing) {
      setPlaylists((prev) => prev.map((playlist) => playlist.id === existing.id ? { ...playlist, name, cover, trackIds, importedTracks: uniqueImports } : playlist));
      return existing.id;
    }
    const playlist: Playlist = { id: `pl-spotify-${spotifyId}`, name: name.trim().slice(0, 60), cover, trackIds, importedTracks: uniqueImports, spotifyId, createdAt: Date.now() };
    setPlaylists((prev) => [...prev, playlist]);
    return playlist.id;
  }, [playlists]);

  const importYoutubePlaylist = useCallback((name: string, cover: string | undefined, importedTracks: Playlist["importedTracks"], youtubeId: string) => {
    const existing = playlists.find((playlist) => playlist.youtubeId === youtubeId);
    // The source list may hold one track twice; the first wins so React keys never collide.
    const seen = new Set<string>();
    const uniqueImports = (importedTracks ?? []).filter((track) => {
      if (seen.has(track.id)) return false;
      seen.add(track.id);
      return true;
    });
    const trackIds = uniqueImports.map((track) => track.id);
    if (existing) {
      setPlaylists((prev) => prev.map((playlist) => playlist.id === existing.id ? { ...playlist, name, cover, trackIds, importedTracks: uniqueImports } : playlist));
      return existing.id;
    }
    const playlist: Playlist = { id: `pl-youtube-${youtubeId}`, name: name.trim().slice(0, 60), cover, trackIds, importedTracks: uniqueImports, youtubeId, createdAt: Date.now() };
    setPlaylists((prev) => [...prev, playlist]);
    return playlist.id;
  }, [playlists]);

  const removeTrackFromPlaylist = useCallback(
    (playlistId: string, trackId: string) => {
      setPlaylists((prev) =>
        prev.map((p) =>
          p.id === playlistId
            ? {
                ...p,
                trackIds: p.trackIds.filter((id) => id !== trackId),
                importedTracks: (p.importedTracks ?? []).filter(
                  (t) => t.id !== trackId,
                ),
              }
            : p,
        ),
      );
    },
    [],
  );

  /**
   * Adds an undownloaded search hit to a list: the record sits in
   * `importedTracks` with its metadata and plays via stream in the list view.
   * Download stays a separate step; adding never starts one.
   */
  const addExternalToPlaylist = useCallback(
    (playlistId: string, track: ExternalTrack): PlaylistMutationResult => {
      const target = playlists.find((p) => p.id === playlistId);
      if (!target) return { ok: false, message: t.playlists.notFound };
      if ((target.importedTracks ?? []).some((t) => t.id === track.id)) {
        return { ok: false, message: t.playlists.alreadyInList };
      }
      const entry =
        track.source === "youtube"
          ? {
              id: track.id,
              source: "youtube" as const,
              youtubeId: track.videoId,
              youtubeUrl: track.externalUrl,
              title: track.title,
              artist: track.artist,
              album: track.album,
              duration: track.duration,
              cover: track.cover,
              ...(track.podcast ? { podcast: true as const } : {}),
            }
          : {
              id: track.id,
              source: "spotify" as const,
              spotifyId: track.id.replace(/^spotify-/, ""),
              spotifyUrl: track.externalUrl,
              title: track.title,
              artist: track.artist,
              album: track.album,
              duration: track.duration,
              cover: track.cover,
            };
      setPlaylists((prev) =>
        prev.map((p) =>
          p.id === playlistId
            ? {
                ...p,
                // A bare external id left in trackIds never showed; the
                // imported entry replaces it.
                trackIds: p.trackIds.filter((id) => id !== track.id),
                importedTracks: [...(p.importedTracks ?? []), entry],
              }
            : p,
        ),
      );
      return { ok: true, message: t.playlists.addedToList({ name: target.name }) };
    },
    [playlists, t],
  );

  /** Deleting a local file leaves no broken records in playlists. */
  const detachTrackEverywhere = useCallback((trackId: string) => {
    setPlaylists((prev) =>
      prev.map((p) => ({
        ...p,
        trackIds: p.trackIds.filter((id) => id !== trackId),
      })),
    );
    setLikedIds((prev) => prev.filter((id) => id !== trackId));
  }, []);

  /** Carries like/list ties to the same record when a file extension changes. */
  const remapTrackIds = useCallback((mapping: Record<string, string>): boolean => {
    if (Object.keys(mapping).length === 0) return true;
    const next = remapLibraryState(
      {
        likedIds: likedIdsRef.current,
        playlists: playlistsRef.current,
        removedTrackIds: removedTrackIdsRef.current,
        externalTracks: externalTracksRef.current,
      },
      mapping,
    );
    if (!saveLibrary(next)) return false;
    likedIdsRef.current = next.likedIds;
    playlistsRef.current = next.playlists;
    removedTrackIdsRef.current = next.removedTrackIds;
    externalTracksRef.current = next.externalTracks;
    setLikedIds(next.likedIds);
    setPlaylists(next.playlists);
    setRemovedTrackIds(next.removedTrackIds);
    setExternalTracks(next.externalTracks);
    // The server base has to follow the remap: a later 409 would otherwise
    // merge against the pre-remap ids and read the rename as delete + add,
    // dropping changes this page made since it last saw the server.
    serverBaseRef.current = {
      ...serverBaseRef.current,
      state: remapServerBase(serverBaseRef.current.state, mapping),
    };
    return true;
  }, []);

  /** Hides a catalog record; never touches the physical audio file. */
  const removeLibraryTrack = useCallback((trackId: string) => {
    setRemovedTrackIds((prev) =>
      prev.includes(trackId) ? prev : [...prev, trackId],
    );
    setPlaylists((prev) =>
      prev.map((p) => ({
        ...p,
        trackIds: p.trackIds.filter((id) => id !== trackId),
      })),
    );
    setLikedIds((prev) => prev.filter((id) => id !== trackId));
  }, []);

  /** Clears the save-error notice once the UI has shown it. */
  const clearLibrarySaveError = useCallback(() => setLibrarySaveError(null), []);
  /** Clears the cover-dropped notice once the UI has shown it. */
  const clearLibrarySaveNotice = useCallback(() => setLibrarySaveNotice(null), []);

  return {
    likedIds,
    playlists,
    removedTrackIds,
    externalTracks,
    hydrated,
    librarySaveError,
    clearLibrarySaveError,
    librarySaveNotice,
    clearLibrarySaveNotice,
    isLiked,
    toggleLike,
    unlikeIds,
    toggleExternalLike,
    createPlaylist,
    deletePlaylist,
    updatePlaylist,
    addTrackToPlaylist,
    addExternalToPlaylist,
    importSpotifyPlaylist,
    importYoutubePlaylist,
    removeTrackFromPlaylist,
    detachTrackEverywhere,
    remapTrackIds,
    removeLibraryTrack,
  };
}
