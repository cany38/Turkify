import type { Track } from "./types";

export type HomeTab = "liked" | "all";

/** Picks the tracks to show on the home page by tab. */
export function selectHomeTracks(
  allTracks: Track[],
  likedTracks: Track[],
  tab: HomeTab,
): Track[] {
  if (tab === "all") return allTracks;
  return likedTracks;
}
