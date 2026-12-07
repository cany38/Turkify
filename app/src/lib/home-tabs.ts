import type { Track } from "./types";
import { isVideoTrack } from "./podcast";

export type HomeTab = "liked" | "all";

/**
 * Picks the tracks to show on the home page by tab.
 *
 * `likedTracks` is already resolved from both local and external records;
 * choosing it here keeps downloaded and stream-only likes visible together.
 *
 * The all tab lists songs only: podcasts and videos live on the Podcasts page.
 */
export function selectHomeTracks(
  allTracks: Track[],
  likedTracks: Track[],
  tab: HomeTab,
): Track[] {
  if (tab === "all") return allTracks.filter((track) => !isVideoTrack(track));
  return likedTracks;
}
