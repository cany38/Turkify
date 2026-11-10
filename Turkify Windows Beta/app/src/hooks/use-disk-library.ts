"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalTrack } from "../lib/types";
import { LIBRARY_TRACKS } from "../data/tracks";
import { useI18n } from "../components/locale-provider";
import { stableDownloadTrackId } from "../lib/library-identity";

const LOCAL_COVERS = [
  "/covers/demo-01.svg",
  "/covers/demo-02.svg",
  "/covers/demo-03.svg",
  "/covers/demo-04.svg",
  "/covers/demo-05.svg",
  "/covers/demo-06.svg",
  "/covers/demo-07.svg",
  "/covers/demo-08.svg",
  "/covers/demo-09.svg",
  "/covers/demo-10.svg",
];

interface DiskListItem {
  duration?: number;
  fileName: string;
  title: string;
  artist: string;
  album: string;
  origin?: "spotify" | "youtube";
  coverFile?: string;
  externalId?: string;
  libraryId?: string;
  previousFileNames?: string[];
  previousLibraryIds?: string[];
  size: number;
  modifiedAt: number;
}

interface UseDiskLibraryResult {
  tracks: LocalTrack[];
  /** Search ids from the info file; the row button greys out from here. */
  downloadedExternalIds: string[];
  /** File-name stems in the folder; for old downloads without a record. */
  downloadedStems: string[];
  /** Moves legacy file-name ids to extension-independent ids. */
  legacyIdMapping: Record<string, string>;
  isLoading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** Rereads a bounded number of times until the file shows in the list. */
  reloadUntilVisible: (fileName: string) => Promise<boolean>;
}

/** Stem: extension and " (2)" copy suffixes dropped, lowercased. */
function diskStem(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  return base.replace(/ \(\d+\)$/, "").toLowerCase();
}

/** Fallback cover comes from the file name, not the list order. */
function stableCoverFor(fileName: string): string {
  let hash = 5381;
  for (let i = 0; i < fileName.length; i++) {
    hash = ((hash << 5) + hash + fileName.charCodeAt(i)) | 0;
  }
  const index = (hash >>> 0) % LOCAL_COVERS.length;
  return LOCAL_COVERS[index] ?? "/covers/demo-01.svg";
}

/** Catalog file names are skipped here; their own records are better. */
const CATALOG_FILE_NAMES = new Set(
  LIBRARY_TRACKS.map((track) => {
    const url = track.source === "library" ? track.url : "";
    const match = /[?&]f=([^&]+)/.exec(url);
    return match?.[1] ? decodeURIComponent(match[1]) : "";
  }).filter(Boolean),
);

/** The Musics folder is the single source, lined up as LocalTrack. */
export function useDiskLibrary(): UseDiskLibraryResult {
  const { t } = useI18n();
  const [tracks, setTracks] = useState<LocalTrack[]>([]);
  const [downloadedExternalIds, setDownloadedExternalIds] = useState<string[]>([]);
  const [downloadedStems, setDownloadedStems] = useState<string[]>([]);
  const [legacyIdMapping, setLegacyIdMapping] = useState<Record<string, string>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const tracksRef = useRef<LocalTrack[]>([]);
  const requestIdRef = useRef(0);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => { unmountedRef.current = true; };
  }, []);

  const reload = useCallback(async () => {
    const requestId = (requestIdRef.current += 1);
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/media/list", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as DiskListItem[];
      const artist = t.files.localArtist;
      const album = t.files.localAlbum;
      const fresh = data.filter((item) => !CATALOG_FILE_NAMES.has(item.fileName));
      const nextMapping: Record<string, string> = {};
      // With an info record the metadata comes from there; else it derives from the file name.
      const mapped: LocalTrack[] = fresh.map((item) => {
        const id = item.libraryId
          ? stableDownloadTrackId(item.libraryId)
          : `disk-${item.fileName}`;
        if (item.libraryId) {
          nextMapping[`disk-${item.fileName}`] = id;
          for (const previousFileName of item.previousFileNames ?? []) {
            nextMapping[`disk-${previousFileName}`] = id;
          }
          // A transfer gave the song the source's id; remixes and play counts
          // stored under the old one follow it here.
          for (const previousLibraryId of item.previousLibraryIds ?? []) {
            const previousId = stableDownloadTrackId(previousLibraryId);
            if (previousId !== id) nextMapping[previousId] = id;
          }
        }
        return {
        id,
        title: (item.title || item.fileName).slice(0, 80),
        artist: (item.artist || artist).slice(0, 80),
        album: (item.album || album).slice(0, 80),
        duration: typeof item.duration === "number" && Number.isFinite(item.duration) && item.duration > 0 ? item.duration : 0,
        cover: item.coverFile
          ? `/api/media?f=${encodeURIComponent(item.coverFile)}`
          : stableCoverFor(item.fileName),
        source: "local",
        objectUrl: `/api/media?f=${encodeURIComponent(item.fileName)}`,
        fileName: item.fileName,
        fileSize: item.size,
        ...(item.origin ? { origin: item.origin } : {}),
        ...(item.externalId ? { externalId: item.externalId } : {}),
      };});
      if (requestIdRef.current !== requestId) return;
      setTracks(mapped);
      tracksRef.current = mapped;
      setLegacyIdMapping(nextMapping);
      setDownloadedExternalIds(
        data.map((item) => item.externalId).filter((id): id is string => !!id),
      );
      setDownloadedStems(data.map((item) => diskStem(item.fileName)));
    } catch (err) {
      // A failed read must not erase the list on screen; only the error message changes.
      // A stale read stays silent: a newer reload already owns the screen.
      if (requestIdRef.current !== requestId) return;
      setError(err instanceof Error ? err.message : "Liste alınamadı.");
    } finally {
      if (requestIdRef.current === requestId) setIsLoading(false);
    }
  }, [t]);

  // The server write may lag; reread briefly so the user never has to refresh.
  const reloadUntilVisible = useCallback(async (fileName: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (unmountedRef.current) return false;
      await reload();
      if (tracksRef.current.some((track) => track.fileName === fileName)) return true;
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    return tracksRef.current.some((track) => track.fileName === fileName);
  }, [reload]);

  // Read at startup and on language change; the timer avoids React Compiler lint.
  useEffect(() => {
    const timer = setTimeout(() => {
      void reload();
    }, 0);
    // A device transfer writes files behind this list's back; reload on its events.
    const adopt = () => {
      void reload();
    };
    window.addEventListener("turkify-library-updated", adopt);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("turkify-library-updated", adopt);
    };
  }, [reload]);

  return {
    tracks,
    downloadedExternalIds,
    downloadedStems,
    legacyIdMapping,
    isLoading,
    error,
    reload,
    reloadUntilVisible,
  };
}
