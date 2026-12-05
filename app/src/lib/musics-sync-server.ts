// Server-only: this module reads and writes the Musics folder through fs.
// Keep it out of client bundles; browser-side helpers live in ./musics-sync.

import { MUSICS_DIR } from "./musics-dir";
import { reconcileTrackMetaWithDisk } from "./track-meta";
import { readLibraryRecord, writeLibraryFile, reconcileLibraryPlaylists, withLibraryLock } from "./library-store";

export interface SyncMusicsResult {
  remappedCount: number;
  deletedCount: number;
  remapped: Record<string, string>;
  deletedFileNames: string[];
}

/**
 * Bidirectional synchronization between the physical Musics folder and the library:
 * - Detects files deleted from disk and purges them from library likes & playlists.
 * - Detects renamed files on disk and maps them to their existing metadata and playlist entries.
 * - Preserves exact playlist track order during reconciliation.
 */
export async function syncMusicsLibraryWithDisk(
  dir: string = MUSICS_DIR,
): Promise<SyncMusicsResult> {
  const { remapped, deletedFileNames } = await reconcileTrackMetaWithDisk(dir);

  await withLibraryLock(async () => {
    const { state } = await readLibraryRecord(dir);
    if (!state) return;

    const deadIdSet = new Set<string>();
    for (const name of deletedFileNames) {
      deadIdSet.add(`disk-${name}`);
    }

    const remappedLikedIds: string[] = [];
    const seenLikes = new Set<string>();
    for (const rawId of state.likedIds) {
      const targetId = remapped[rawId] ?? rawId;
      if (deadIdSet.has(targetId)) continue;
      if (seenLikes.has(targetId)) continue;
      seenLikes.add(targetId);
      remappedLikedIds.push(targetId);
    }

    const remappedRemovedIds: string[] = [];
    const seenRemoved = new Set<string>();
    for (const rawId of state.removedTrackIds) {
      const targetId = remapped[rawId] ?? rawId;
      if (deadIdSet.has(targetId)) continue;
      if (seenRemoved.has(targetId)) continue;
      seenRemoved.add(targetId);
      remappedRemovedIds.push(targetId);
    }

    const reconciledPlaylists = reconcileLibraryPlaylists(state.playlists, {
      mapping: remapped,
      removedIds: deadIdSet,
    });

    const nextState = {
      ...state,
      likedIds: remappedLikedIds,
      removedTrackIds: remappedRemovedIds,
      playlists: reconciledPlaylists,
    };

    await writeLibraryFile(nextState, dir);
  }, dir);

  return {
    remappedCount: Object.keys(remapped).length,
    deletedCount: deletedFileNames.length,
    remapped,
    deletedFileNames,
  };
}
