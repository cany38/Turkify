/** Seconds before the end of a song at which the next remote track is resolved. */
export const PREFETCH_LEAD_SECONDS = 20;
/** The song must have played this long before its successor is prefetched. */
export const PREFETCH_MIN_PLAYED_SECONDS = 5;

/** True in the last stretch of a song, once enough of it has played. */
export function shouldPrefetchNext(position: number, duration: number): boolean {
  if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return false;
  const remaining = duration - position;
  return (
    remaining > 0 &&
    remaining <= PREFETCH_LEAD_SECONDS &&
    position >= PREFETCH_MIN_PLAYED_SECONDS
  );
}

/** The query of a remote `/api/stream` address; null for local files and anything else. */
export function prefetchQuery(url: string | undefined): string | null {
  if (!url || !url.startsWith("/api/stream")) return null;
  const index = url.indexOf("?");
  return index >= 0 ? url.slice(index + 1) : null;
}
