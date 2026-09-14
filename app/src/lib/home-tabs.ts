import type { Track } from "./types";

export type HomeTab = "liked" | "all";

/**
 * Picks the tracks to show on the home page by tab.
 *
 * `likedTracks` is already resolved from both local and external records;
 * choosing it here keeps downloaded and stream-only likes visible together.
 */
export function selectHomeTracks(
  allTracks: Track[],
  likedTracks: Track[],
  tab: HomeTab,
): Track[] {
  if (tab === "all") return allTracks;
  return likedTracks;
}
