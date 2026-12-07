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
import {
  clearLocalProfileData,
  DATA_DELETE_CHANNEL,
  DATA_DELETE_STORAGE_KEY,
  isDataDeleteNotice,
  isOwnDataDeleteNotice,
  type DataDeleteNotice,
} from "../lib/data-delete";

export { DATA_DELETE_CHANNEL, DATA_DELETE_STORAGE_KEY } from "../lib/data-delete";
import { sanitizePlaylistName } from "../lib/playlist-name";
import { toTurkishLower } from "../data/tracks";
import { useI18n } from "../components/locale-provider";
import { remapLibraryState } from "../lib/library-identity";
import { mergeLibraryChanges, purgeTracksFromLibrary, remapServerBase, sameLibraryState, stripOversizedCovers } from "../lib/library-merge";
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

/** Bounds a save PUT so a hung server cannot block the save chain forever. */
export const LIBRARY_SAVE_TIMEOUT_MS = 10_000;

export function librarySaveSignal(
  source: AbortSignal,
  timeoutMs: number = LIBRARY_SAVE_TIMEOUT_MS,
): AbortSignal {
  if (typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.any([source, AbortSignal.timeout(timeoutMs)]);
  }
  // Older WebViews: the same contract by hand.
  const controller = new AbortController();
  const abort = () => controller.abort(source.reason);
  if (source.aborted) abort();
  else source.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Library save timed out", "TimeoutError"));
  }, timeoutMs);
  controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return controller.signal;
}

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
): Promise<{ state: LibraryState | null; revision: number | null; exists: boolean } | null> {
  try {
    const data = (await res.json()) as {
      state?: LibraryState | null;
      revision?: unknown;
      exists?: unknown;
    };
    const state = data.state ?? null;
    return {
      state,
      revision: typeof data.revision === "number" ? data.revision : null,
      exists: typeof data.exists === "boolean" ? data.exists : state !== null,
    };
  } catch {
    return null;
  }
}

function clearTimestamp(state: LibraryState | null | undefined): number {
  return typeof state?.clearedAt === "number" &&
    Number.isFinite(state.clearedAt) &&
    state.clearedAt > 0
    ? Math.floor(state.clearedAt)
    : 0;
}

/**
 * A missing server record normally means "first launch, upload the local
 * library". After an intentional delete that would resurrect the data, so a
 * local `clearedAt` tombstone (or an existing server record) blocks the upload.
 */
export function shouldUploadLocalLibrary(
  stored: LibraryState | null,
  serverExists: boolean,
): boolean {
  if (serverExists || !stored) return false;
  if (clearTimestamp(stored) > 0) return false;
  return hasLibraryContent(stored);
}

/**
 * Marks a local transition to an intentionally empty library. A fresh tab
 * never gets a marker, so its empty snapshot cannot masquerade as a clear.
 */
function withClearMarker(
  snapshot: LibraryState,
  base: LibraryState | null,
): LibraryState {
  if (clearTimestamp(snapshot) > 0) return snapshot;
  if (hasLibraryContent(snapshot)) {
    const inherited = clearTimestamp(base);
    return inherited > 0 ? { ...snapshot, clearedAt: inherited } : snapshot;
  }
  if (base && hasLibraryContent(base)) {
    return { ...snapshot, clearedAt: Date.now() };
  }
  const inherited = clearTimestamp(base);
  return inherited > 0 ? { ...snapshot, clearedAt: inherited } : snapshot;
}

/** Pure merge used by adoptServerState, exported for regression tests. */
export function mergeAdoptedLibraryState(
  local: LibraryState,
  server: LibraryState,
  base: LibraryState | null,
  preserveLocalChanges: boolean,
): LibraryState {
  const theirs: LibraryState = { ...server, externalTracks: server.externalTracks ?? [] };
  if (!preserveLocalChanges) return theirs;
  return mergeLibraryChanges(base, local, theirs);
}

/**
 * The state another tab's `storage` write should put on this page, or null
 * when it changes nothing worth adopting.
 *
 * Local edits are merged against the last server base instead of being
 * replaced by the incoming snapshot. An empty record without a tombstone is
 * ignored: a fresh tab that never reached the server must not clear this page.
 */
export function storedLibraryUpdate(
  incoming: LibraryState | null,
  current: LibraryState,
  base: LibraryState | null = null,
): LibraryState | null {
  if (!incoming) return null;
  if (!hasLibraryContent(incoming) && clearTimestamp(incoming) === 0) return null;
  const next = mergeLibraryChanges(base, current, incoming);
  if (sameLibraryState(next, current)) return null;
  return next;
}

/** Exact cross-tab data-delete contract used by the data-delete flow. */
export function isLibraryResetStorageEvent(
  key: string | null,
  newValue: string | null,
): boolean {
  return key === DATA_DELETE_STORAGE_KEY && newValue !== null;
}

export function isLibraryResetMessage(data: unknown): data is DataDeleteNotice {
  return isDataDeleteNotice(data);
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
  const [clearedAt, setClearedAt] = useState<number | undefined>(undefined);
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
  // Set only by user/local mutations. A stale localStorage snapshot must not
  // be treated as a dirty edit when the first server answer arrives.
  const localDirtyRef = useRef(false);
  // Set when another tab broadcasts the profile deletion; stops every save.
  const dataDeletedRef = useRef(false);
  const saveAbortRef = useRef<AbortController | null>(null);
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
  const clearedAtRef = useRef<number | undefined>(clearedAt);

  useEffect(() => {
    likedIdsRef.current = likedIds;
    playlistsRef.current = playlists;
    removedTrackIdsRef.current = removedTrackIds;
    externalTracksRef.current = externalTracks;
    clearedAtRef.current = clearedAt;
  }, [likedIds, playlists, removedTrackIds, externalTracks, clearedAt]);

  const currentState = useCallback((): LibraryState => ({
    likedIds: likedIdsRef.current,
    playlists: playlistsRef.current,
    removedTrackIds: removedTrackIdsRef.current,
    externalTracks: externalTracksRef.current,
    ...(clearedAtRef.current !== undefined ? { clearedAt: clearedAtRef.current } : {}),
  }), []);

  const applyState = useCallback((next: LibraryState) => {
    const normalized: LibraryState = {
      ...next,
      externalTracks: next.externalTracks ?? [],
    };
    likedIdsRef.current = normalized.likedIds;
    playlistsRef.current = normalized.playlists;
    removedTrackIdsRef.current = normalized.removedTrackIds;
    externalTracksRef.current = normalized.externalTracks;
    clearedAtRef.current = normalized.clearedAt;
    setLikedIds(normalized.likedIds);
    setPlaylists(normalized.playlists);
    setRemovedTrackIds(normalized.removedTrackIds);
    setExternalTracks(normalized.externalTracks);
    setClearedAt(normalized.clearedAt);
  }, []);

  /**
   * Takes over a server record. The server is the source unless this page has
   * local edits that never reached it; those edits are replayed through the
   * same null-base-aware merge used for cross-tab updates.
   */
  const adoptServerState = useCallback((server: LibraryState, revision: number | null = null) => {
    const theirs: LibraryState = { ...server, externalTracks: server.externalTracks ?? [] };
    const base = serverBaseRef.current.state;
    const local = currentState();
    const preserveLocal = localDirtyRef.current;
    const next = mergeAdoptedLibraryState(local, theirs, base, preserveLocal);
    const settled = sameLibraryState(next, theirs);
    serverHasContentRef.current = true;
    serverReadyRef.current = true;
    serverBaseRef.current = { state: theirs, revision };
    adoptedRef.current = settled ? theirs : null;
    if (!preserveLocal || settled) localDirtyRef.current = false;
    applyState(next);
    saveLibrary(next);
  }, [applyState, currentState]);

  // Read once on the client; never write before the read commits. Cancellable
  // async init, so a StrictMode replay never lets empty state crush the record.
  // The server file is the source when it exists (even when empty); a missing
  // file is the only first-migration case. No server contact means local
  // continues, and local edits are never written back without a base revision.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await migrateLocalIdsToDisk();
      const stored = await loadLibrary();
      if (cancelled) return;
      if (stored) applyState(stored);

      let server: LibraryState | null = null;
      let serverExists = false;
      let serverRead = false;
      let serverRevision: number | null = null;
      for (let attempt = 0; attempt < 3 && !serverRead && !cancelled; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
        try {
          // A request that never answers must not hold the library unhydrated.
          const res = await fetch("/api/library", {
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
          });
          if (res.ok) {
            const answer = await readLibraryAnswer(res);
            if (answer) {
              server = answer.state;
              serverExists = answer.exists;
              serverRevision = answer.revision;
              serverRead = true;
            }
          }
        } catch {
          // No server contact means local continues; music keeps playing.
        }
      }
      if (cancelled) return;

      const localHas = stored !== null && hasLibraryContent(stored);
      if (serverRead && serverExists && server) {
        // A valid empty record is still an existing server state. It must not
        // be mistaken for a first migration and overwritten by stale local data.
        adoptServerState(server, serverRevision);
      } else if (serverRead && !serverExists) {
        // Missing file: seed the base before migration so every later write
        // carries a revision, even when the migration itself fails.
        serverBaseRef.current = { state: null, revision: serverRevision };
        if (shouldUploadLocalLibrary(stored, serverExists)) {
          const migrated = await fetch("/api/library", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              state: stored,
              ...(serverRevision !== null ? { baseRevision: serverRevision } : {}),
            }),
            signal: AbortSignal.timeout(10_000),
          }).catch(() => null);
          if (!migrated || migrated.status >= 500) {
            setLibrarySaveError("unreadable");
          } else if (migrated.status === 413) {
            setLibrarySaveError("tooLarge");
          }
          if (migrated?.status === 409) {
            const conflict = await readLibraryAnswer(migrated);
            if (conflict?.state && conflict.exists) {
              adoptServerState(conflict.state, conflict.revision);
            } else if (conflict) {
              serverBaseRef.current = { state: null, revision: conflict.revision };
            }
          } else {
            const saved = migrated?.ok ? await readLibraryAnswer(migrated) : null;
            if (saved?.state && saved.exists) {
              serverBaseRef.current = { state: saved.state, revision: saved.revision };
              serverHasContentRef.current = true;
              adoptedRef.current = sameLibraryState(saved.state, currentState())
                ? saved.state
                : null;
              serverReadyRef.current = true;
            }
          }
          // A failed PUT deliberately leaves serverReady=false. The polling
          // loop below retries the read; the next save uses the base revision
          // captured above and can never be an unconditional overwrite.
        } else {
          serverReadyRef.current = true;
        }
      }

      setHydrated(true);
      // The server never answered: keep asking, and decide exactly as above
      // once it does. Until then changes stay in the local copy only.
      while (!cancelled && !serverReadyRef.current) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        if (cancelled || serverReadyRef.current) return;
        try {
          const res = await fetch("/api/library", {
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) continue;
          const answer = await readLibraryAnswer(res);
          if (!answer) continue;
          if (cancelled || serverReadyRef.current) return;
          if (answer.exists && answer.state) {
            adoptServerState(answer.state, answer.revision);
          } else if (!answer.exists) {
            serverBaseRef.current = { state: null, revision: answer.revision };
            serverReadyRef.current = true;
            setServerSaveNudge((value) => value + 1);
          }
        } catch {
          // Still unreachable; the next round asks again.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [adoptServerState, applyState, currentState]);

  /**
   * Re-reads the library after a device transfer merged into it.
   *
   * The merge happens on the server, behind this page's back. Without this
   * the page would not only miss the likes and lists that arrived - its own
   * save, which runs on the next change, would push the pre-merge state
   * straight back over them. So this is as much about not losing the merge as
   * it is about showing it.
   *
   * A valid server record is adopted even when empty; an unreadable one is
   * ignored, exactly as at startup.
   */
  useEffect(() => {
    const adopt = () => {
      void (async () => {
        try {
          const res = await fetch("/api/library", { cache: "no-store" });
          if (!res.ok) return;
          const answer = await readLibraryAnswer(res);
          if (!answer?.exists || !answer.state) return;
          adoptServerState(answer.state, answer.revision);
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
      const base = serverBaseRef.current.state;
      const next = storedLibraryUpdate(loadLibrary(), currentState(), base);
      if (!next) return;
      // The incoming snapshot and this page's unsaved edits are merged first;
      // the save effect then sends the combined state with the server base.
      applyState(next);
      const emptyBase: LibraryState = {
        likedIds: [],
        playlists: [],
        removedTrackIds: [],
        externalTracks: [],
      };
      if (!sameLibraryState(next, base ?? emptyBase)) localDirtyRef.current = true;
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [hydrated, currentState, applyState]);

  /**
   * Cross-tab profile deletion. The data-delete flow broadcasts on a dedicated
   * channel (and a storage key); once it arrives no save may leave this tab.
   */
  useEffect(() => {
    // `reload` is false only for this page's own failed delete: the dialog
    // has to stay up with its error. Writes stop and the tombstone is set
    // either way, because a 500 may still have removed the server record and
    // a later reload must not re-upload the library into it. When the record
    // survived, the next load adopts it and the tombstone is moot.
    const reset = (reload: boolean) => {
      if (dataDeletedRef.current) return;
      dataDeletedRef.current = true;
      saveAbortRef.current?.abort();
      serverReadyRef.current = false;
      localDirtyRef.current = false;
      const at = Date.now();
      clearLocalProfileData(window.localStorage, at);
      if (!reload) return;
      applyState({ ...initialState, clearedAt: at });
      window.location.reload();
    };
    const onStorage = (event: StorageEvent) => {
      if (isLibraryResetStorageEvent(event.key, event.newValue)) reset(true);
    };
    window.addEventListener("storage", onStorage);
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(DATA_DELETE_CHANNEL);
        channel.onmessage = (event) => {
          if (isLibraryResetMessage(event.data)) {
            reset(!(isOwnDataDeleteNotice(event.data) && event.data.ok === false));
          }
        };
      }
    } catch {
      // BroadcastChannel unavailable: the storage event remains as fallback.
    }
    return () => {
      window.removeEventListener("storage", onStorage);
      channel?.close();
    };
  }, [applyState]);

  // Never save empty state before the read commits (so user data survives).
  // The local backup always writes; the server file queues up, last state wins.
  // An empty snapshot only moves up when it carries an explicit clear marker
  // or the server already has a record (a fresh profile cannot crush one).
  useEffect(() => {
    if (!hydrated || dataDeletedRef.current) return;
    const rawSnapshot: LibraryState = {
      likedIds,
      playlists,
      removedTrackIds,
      externalTracks,
      ...(clearedAt !== undefined ? { clearedAt } : {}),
    };
    const snapshot = withClearMarker(rawSnapshot, serverBaseRef.current.state);
    if (snapshot.clearedAt !== clearedAtRef.current) {
      clearedAtRef.current = snapshot.clearedAt;
      setClearedAt(snapshot.clearedAt);
    }
    saveLibrary(snapshot);
    if (!serverReadyRef.current) return;
    const adopted = adoptedRef.current;
    if (
      adopted &&
      adopted.likedIds === likedIds &&
      adopted.playlists === playlists &&
      adopted.removedTrackIds === removedTrackIds &&
      adopted.externalTracks === externalTracks &&
      clearTimestamp(adopted) === clearTimestamp(snapshot)
    ) {
      return;
    }
    if (!hasLibraryContent(snapshot) && !serverHasContentRef.current) return;
    serverSaveChainRef.current = serverSaveChainRef.current
      .then(async () => {
        if (dataDeletedRef.current) return;
        // The newest state goes, whichever change queued this save, and it
        // names the revision it builds on. Once a revision is known it is
        // never dropped: an unconditional write could clobber another device.
        const base = serverBaseRef.current;
        const latest = withClearMarker(currentState(), base.state);
        if (latest.clearedAt !== clearedAtRef.current) {
          clearedAtRef.current = latest.clearedAt;
          setClearedAt(latest.clearedAt);
        }
        if (base.revision === null) {
          setLibrarySaveError("unreadable");
          return;
        }
        const encodeBody = (state: LibraryState): string =>
          JSON.stringify({ state, baseRevision: base.revision });
        // A cover over the per-cover limit, or a body over the server's total
        // limit, would make the whole save fail with a 413; drop covers until
        // the encoded body fits.
        const { state: payload, dropped } = stripOversizedCovers(latest, {
          maxCoverLength: MAX_COVER_DATA_URL_LENGTH,
          maxBodyBytes: MAX_LIBRARY_BODY_BYTES,
          measureBody: (state) => new TextEncoder().encode(encodeBody(state)).length,
        });
        const controller = new AbortController();
        saveAbortRef.current = controller;
        let res: Response;
        try {
          res = await fetch("/api/library", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: encodeBody(payload),
            // A hung server would otherwise hold the save chain forever; on
            // timeout the fetch rejects, the catch below reports it and the
            // next queued save runs.
            signal: librarySaveSignal(controller.signal),
          });
        } finally {
          if (saveAbortRef.current === controller) saveAbortRef.current = null;
        }
        if (dataDeletedRef.current) return;
        if (res.status === 409) {
          // Another device saved first: take its state with this page's
          // changes folded in; the save that follows carries both.
          const answer = await readLibraryAnswer(res);
          if (answer?.exists && answer.state) {
            adoptServerState(answer.state, answer.revision);
            setLibrarySaveError(null);
            setLibrarySaveNotice(null);
          } else if (answer && !answer.exists) {
            serverBaseRef.current = { state: null, revision: answer.revision };
            setServerSaveNudge((value) => value + 1);
          } else {
            setLibrarySaveError("unreadable");
          }
          return;
        }
        if (res.status === 503) {
          // Server file unreadable: keep the base and retry later.
          setLibrarySaveError("unreadable");
          return;
        }
        if (res.status === 413) {
          // Request body over the server limit: keep the base and tell the
          // user; the next save retries. Oversized covers were stripped above.
          setLibrarySaveError("tooLarge");
          return;
        }
        if (res.status >= 500) {
          setLibrarySaveError("unreadable");
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const answer = await readLibraryAnswer(res);
        if (!answer?.state) {
          setLibrarySaveError("unreadable");
          return;
        }
        serverBaseRef.current = { state: payload, revision: answer.revision };
        serverHasContentRef.current = true;
        if (!dropped && sameLibraryState(currentState(), payload)) {
          localDirtyRef.current = false;
        }
        setLibrarySaveError(null);
        setLibrarySaveNotice(dropped ? "coverDropped" : null);
      })
      .catch(() => {
        if (!dataDeletedRef.current) setLibrarySaveError("unreadable");
      });
  }, [
    hydrated,
    likedIds,
    playlists,
    removedTrackIds,
    externalTracks,
    clearedAt,
    serverSaveNudge,
    currentState,
    adoptServerState,
  ]);

  const isLiked = useCallback(
    (id: string) => likedIds.includes(id),
    [likedIds],
  );

  const toggleLike = useCallback((id: string) => {
    localDirtyRef.current = true;
    setLikedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  /** Drops these likes and the stream copies kept for them. */
  const unlikeIds = useCallback((ids: string[]) => {
    localDirtyRef.current = true;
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
      localDirtyRef.current = true;
      setPlaylists((prev) => [...prev, playlist]);
      if (coverTooLarge) {
        return { ok: true, message: t.playlistPanel.coverTooLarge, playlist };
      }
      return { ok: true, message: t.playlists.created({ name: playlist.name }), playlist };
    },
    [playlists, t],
  );

  const deletePlaylist = useCallback((playlistId: string) => {
    localDirtyRef.current = true;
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
      localDirtyRef.current = true;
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
      localDirtyRef.current = true;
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
      localDirtyRef.current = true;
      setPlaylists((prev) => prev.map((playlist) => playlist.id === existing.id ? { ...playlist, name, cover, trackIds, importedTracks: uniqueImports } : playlist));
      return existing.id;
    }
    const playlist: Playlist = { id: `pl-spotify-${spotifyId}`, name: name.trim().slice(0, 60), cover, trackIds, importedTracks: uniqueImports, spotifyId, createdAt: Date.now() };
    localDirtyRef.current = true;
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
      localDirtyRef.current = true;
      setPlaylists((prev) => prev.map((playlist) => playlist.id === existing.id ? { ...playlist, name, cover, trackIds, importedTracks: uniqueImports } : playlist));
      return existing.id;
    }
    const playlist: Playlist = { id: `pl-youtube-${youtubeId}`, name: name.trim().slice(0, 60), cover, trackIds, importedTracks: uniqueImports, youtubeId, createdAt: Date.now() };
    localDirtyRef.current = true;
    setPlaylists((prev) => [...prev, playlist]);
    return playlist.id;
  }, [playlists]);

  const removeTrackFromPlaylist = useCallback(
    (playlistId: string, trackId: string) => {
      localDirtyRef.current = true;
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
      localDirtyRef.current = true;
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
    localDirtyRef.current = true;
    setPlaylists((prev) =>
      prev.map((p) => ({
        ...p,
        trackIds: p.trackIds.filter((id) => id !== trackId),
      })),
    );
    setLikedIds((prev) => prev.filter((id) => id !== trackId));
  }, []);

  /**
   * Removes a track and any caller-provided aliases from likes, stream copies,
   * every playlist and imported-track entry, and records the ids in
   * `removedTrackIds` so catalog/legacy merges cannot bring them back.
   */
  const purgeTrackEverywhere = useCallback((trackIds: string[]) => {
    const ids = Array.from(new Set(trackIds.filter((id) => id.length > 0)));
    if (ids.length === 0) return;
    const next = purgeTracksFromLibrary(currentState(), ids);
    localDirtyRef.current = true;
    applyState(next);
  }, [applyState, currentState]);

  /** Carries like/list ties to the same record when a file extension changes. */
  const remapTrackIds = useCallback((mapping: Record<string, string>): boolean => {
    if (Object.keys(mapping).length === 0) return true;
    const next = remapLibraryState(
      {
        likedIds: likedIdsRef.current,
        playlists: playlistsRef.current,
        removedTrackIds: removedTrackIdsRef.current,
        externalTracks: externalTracksRef.current,
        ...(clearedAtRef.current !== undefined ? { clearedAt: clearedAtRef.current } : {}),
      },
      mapping,
    );
    const persisted = saveLibrary(next);
    localDirtyRef.current = true;
    likedIdsRef.current = next.likedIds;
    playlistsRef.current = next.playlists;
    removedTrackIdsRef.current = next.removedTrackIds;
    externalTracksRef.current = next.externalTracks;
    clearedAtRef.current = next.clearedAt;
    setLikedIds(next.likedIds);
    setPlaylists(next.playlists);
    setRemovedTrackIds(next.removedTrackIds);
    setExternalTracks(next.externalTracks);
    setClearedAt(next.clearedAt);
    // The server base has to follow the remap: a later 409 would otherwise
    // merge against the pre-remap ids and read the rename as delete + add,
    // dropping changes this page made since it last saw the server.
    serverBaseRef.current = {
      ...serverBaseRef.current,
      state: remapServerBase(serverBaseRef.current.state, mapping),
    };
    return persisted;
  }, []);

  /** Hides a catalog record; never touches the physical audio file. */
  const removeLibraryTrack = useCallback((trackId: string) => {
    localDirtyRef.current = true;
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
    purgeTrackEverywhere,
    remapTrackIds,
    removeLibraryTrack,
  };
}
