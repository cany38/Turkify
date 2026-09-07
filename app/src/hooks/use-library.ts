"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  CreatePlaylistResult,
  LibraryState,
  Playlist,
  PlaylistMutationResult,
} from "../lib/types";
import { loadLibrary, saveLibrary } from "../lib/storage";
import { toTurkishLower } from "../data/tracks";

const initialState: LibraryState = { likedIds: [], playlists: [] };

function normalizeName(name: string): string {
  return toTurkishLower(name.trim());
}

export function useLibrary() {
  const [likedIds, setLikedIds] = useState<string[]>(initialState.likedIds);
  const [playlists, setPlaylists] = useState<Playlist[]>(initialState.playlists);
  const [hydrated, setHydrated] = useState(false);

  // Client'ta bir kez oku; okuma commitlenmeden yazma. Iptal edilebilir
  // async init, StrictMode replay'de bos state'in kaydi ezmesini onler.
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => loadLibrary())
      .then((stored) => {
        if (cancelled) return;
        if (stored) {
          setLikedIds(stored.likedIds);
          setPlaylists(stored.playlists);
        }
        setHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Okuma commitlenmeden bos state'i kaydetme (kullanici verisini ezmemek icin).
  useEffect(() => {
    if (!hydrated) return;
    saveLibrary({ likedIds, playlists });
  }, [hydrated, likedIds, playlists]);

  const isLiked = useCallback(
    (id: string) => likedIds.includes(id),
    [likedIds],
  );

  const toggleLike = useCallback((id: string) => {
    setLikedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  const createPlaylist = useCallback(
    (rawName: string): CreatePlaylistResult => {
      const name = rawName.trim();
      if (name.length === 0) {
        return { ok: false, message: "Liste adı boş olamaz." };
      }
      const normalized = normalizeName(name.slice(0, 60));
      const duplicate = playlists.some((p) => normalizeName(p.name) === normalized);
      if (duplicate) {
        return { ok: false, message: "Bu adda bir liste zaten var." };
      }
      const playlist: Playlist = {
        id: `pl-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        name: name.slice(0, 60),
        trackIds: [],
        createdAt: Date.now(),
      };
      setPlaylists((prev) => [...prev, playlist]);
      return { ok: true, message: `"${playlist.name}" oluşturuldu.`, playlist };
    },
    [playlists],
  );

  const deletePlaylist = useCallback((playlistId: string) => {
    setPlaylists((prev) => prev.filter((p) => p.id !== playlistId));
  }, []);

  const addTrackToPlaylist = useCallback(
    (playlistId: string, trackId: string): PlaylistMutationResult => {
      const target = playlists.find((p) => p.id === playlistId);
      if (!target) return { ok: false, message: "Liste bulunamadı." };
      if (target.trackIds.includes(trackId)) {
        return { ok: false, message: "Bu parça zaten listede." };
      }
      setPlaylists((prev) =>
        prev.map((p) =>
          p.id === playlistId ? { ...p, trackIds: [...p.trackIds, trackId] } : p,
        ),
      );
      return { ok: true, message: `"${target.name}" listesine eklendi.` };
    },
    [playlists],
  );

  const removeTrackFromPlaylist = useCallback(
    (playlistId: string, trackId: string) => {
      setPlaylists((prev) =>
        prev.map((p) =>
          p.id === playlistId
            ? { ...p, trackIds: p.trackIds.filter((id) => id !== trackId) }
            : p,
        ),
      );
    },
    [],
  );

  /** Lokal dosya silinince playlistlerde bozuk kayıt kalmasın. */
  const detachTrackEverywhere = useCallback((trackId: string) => {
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
    hydrated,
    isLiked,
    toggleLike,
    createPlaylist,
    deletePlaylist,
    addTrackToPlaylist,
    removeTrackFromPlaylist,
    detachTrackEverywhere,
  };
}
