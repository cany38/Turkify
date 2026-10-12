"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CreatePlaylistResult,
  ExternalTrack,
  LibraryState,
  Playlist,
  PlaylistMutationResult,
} from "../lib/types";
import { loadLibrary, migrateLocalIdsToDisk, saveLibrary } from "../lib/storage";
import { toTurkishLower } from "../data/tracks";
import { useI18n } from "../components/locale-provider";
import { remapLibraryState } from "../lib/library-identity";

const initialState: LibraryState = { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] };

/** Upper bound for cover data URLs: 50 MB (the server file carries it). */
const MAX_COVER_DATA_URL_LENGTH = 50 * 1024 * 1024;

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
        for (let attempt = 0; attempt < 3 && !serverRead && !cancelled; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
          try {
            // A request that never answers must not hold the library unhydrated.
            const res = await fetch("/api/library", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
            if (res.ok) {
              server = ((await res.json()) as { state?: LibraryState | null }).state ?? null;
              serverRead = true;
            }
          } catch {
            // No server contact means local continues; music keeps playing.
          }
        }
        if (cancelled) return;
        const serverHas = server !== null && hasLibraryContent(server);
        const localHas = stored !== null && hasLibraryContent(stored);
        if (serverHas && server) {
          serverHasContentRef.current = true;
          setLikedIds(server.likedIds);
          setPlaylists(server.playlists);
          setRemovedTrackIds(server.removedTrackIds);
          setExternalTracks(server.externalTracks ?? []);
          saveLibrary(server);
        } else {
          if (localHas && serverRead) {
            // Migration starts: full content on the way, drop the empty guard.
            serverHasContentRef.current = true;
            await fetch("/api/library", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ state: stored }),
            }).catch(() => undefined);
          }
          if (stored) {
            setLikedIds(stored.likedIds);
            setPlaylists(stored.playlists);
            setRemovedTrackIds(stored.removedTrackIds);
            setExternalTracks(stored.externalTracks ?? []);
          }
        }
        setHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // A finished device transfer merges the main device's likes and playlists
  // into the server file behind this page's back. The server file is the
  // source, so when the transfer announces itself, adopt what is there now.
  useEffect(() => {
    if (!hydrated) return;
    const adopt = async () => {
      try {
        const res = await fetch("/api/library", { cache: "no-store" });
        if (!res.ok) return;
        const server = ((await res.json()) as { state?: LibraryState | null }).state ?? null;
        if (!server || !hasLibraryContent(server)) return;
        setLikedIds(server.likedIds);
        setPlaylists(server.playlists);
        setRemovedTrackIds(server.removedTrackIds);
        setExternalTracks(server.externalTracks ?? []);
        saveLibrary(server);
      } catch {
        // The next transfer announces itself again; nothing to recover here.
      }
    };
    window.addEventListener("turkify-library-updated", adopt);
    return () => window.removeEventListener("turkify-library-updated", adopt);
  }, [hydrated]);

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
          const server = ((await res.json()) as { state?: LibraryState | null }).state ?? null;
          if (!server || !hasLibraryContent(server)) return;
          serverHasContentRef.current = true;
          setLikedIds(server.likedIds);
          setPlaylists(server.playlists);
          setRemovedTrackIds(server.removedTrackIds);
          setExternalTracks(server.externalTracks ?? []);
          saveLibrary(server);
        } catch {
          // A failed read leaves the page as it was; the next one may work.
        }
      })();
    };
    window.addEventListener("turkify-library-updated", adopt);
    return () => window.removeEventListener("turkify-library-updated", adopt);
  }, []);

  // Never save empty state before the read commits (so user data survives).
  // The local backup always writes; the server file queues up, last state wins.
  // An empty snapshot never moves up unless a full record showed on the server
  // (an empty PUT from a fresh profile must not crush the full file).
  useEffect(() => {
    if (!hydrated) return;
    const snapshot: LibraryState = { likedIds, playlists, removedTrackIds, externalTracks };
    saveLibrary(snapshot);
    if (!hasLibraryContent(snapshot) && !serverHasContentRef.current) return;
    serverSaveChainRef.current = serverSaveChainRef.current
      .then(async () => {
        const res = await fetch("/api/library", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: snapshot }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
      .catch(() => undefined);
  }, [hydrated, likedIds, playlists, removedTrackIds, externalTracks]);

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
      const name = rawName.trim();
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
        const name = patch.name.trim().slice(0, 60);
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

  return {
    likedIds,
    playlists,
    removedTrackIds,
    externalTracks,
    hydrated,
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
