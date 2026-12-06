export const DOWNLOAD_WARNING_THRESHOLD = 700;
export const DOWNLOAD_WARNING_LIMIT = 800;
export const DOWNLOAD_WINDOW_MS = 60 * 60 * 1000;
export const DOWNLOAD_RATE_WARNING_STORAGE_KEY = "turkify:download-rate-warning:v1";

export interface DownloadRateWarningState {
  downloads: number[];
  lastWarningAt: number | null;
  activeWarning: { shownAt: number; count: number } | null;
}

export function initialDownloadRateWarningState(): DownloadRateWarningState {
  return { downloads: [], lastWarningAt: null, activeWarning: null };
}

function pruneDownloads(downloads: number[], now: number): number[] {
  const cutoff = now - DOWNLOAD_WINDOW_MS;
  return downloads.filter((timestamp) => Number.isFinite(timestamp) && timestamp > cutoff && timestamp <= now);
}

function canOpenWarning(state: DownloadRateWarningState, now: number, count: number): boolean {
  const lastWarningAt = state.lastWarningAt;
  const elapsed = lastWarningAt === null
    || !Number.isFinite(lastWarningAt)
    || lastWarningAt > now
    || now - lastWarningAt >= DOWNLOAD_WINDOW_MS;
  return (
    count > DOWNLOAD_WARNING_THRESHOLD &&
    state.activeWarning === null &&
    elapsed
  );
}

export function getDownloadCount(state: DownloadRateWarningState, now: number): number {
  return pruneDownloads(state.downloads, now).length;
}

export function refreshDownloadRateWarning(
  state: DownloadRateWarningState,
  now: number,
): DownloadRateWarningState {
  const downloads = pruneDownloads(state.downloads, now);
  const count = downloads.length;
  if (!canOpenWarning(state, now, count)) return { ...state, downloads };
  return {
    downloads,
    lastWarningAt: now,
    activeWarning: { shownAt: now, count },
  };
}

export function recordSuccessfulDownload(
  state: DownloadRateWarningState,
  now: number,
): DownloadRateWarningState {
  return refreshDownloadRateWarning(
    { ...state, downloads: [...state.downloads, now] },
    now,
  );
}

export function dismissDownloadRateWarning(
  state: DownloadRateWarningState,
): DownloadRateWarningState {
  return { ...state, activeWarning: null };
}

function parseState(value: unknown): DownloadRateWarningState {
  if (typeof value !== "object" || value === null) return initialDownloadRateWarningState();
  const record = value as Record<string, unknown>;
  const downloads = Array.isArray(record.downloads)
    ? record.downloads.filter((timestamp): timestamp is number => typeof timestamp === "number")
    : [];
  const lastWarningAt = typeof record.lastWarningAt === "number" ? record.lastWarningAt : null;
  const rawActive = record.activeWarning;
  const activeWarning =
    typeof rawActive === "object" && rawActive !== null &&
    typeof (rawActive as Record<string, unknown>).shownAt === "number" &&
    typeof (rawActive as Record<string, unknown>).count === "number"
      ? {
          shownAt: (rawActive as Record<string, number>).shownAt,
          count: (rawActive as Record<string, number>).count,
        }
      : null;
  return { downloads, lastWarningAt, activeWarning };
}

export function loadDownloadRateWarningState(now = Date.now()): DownloadRateWarningState {
  if (typeof window === "undefined" || !("localStorage" in window)) return initialDownloadRateWarningState();
  try {
    const raw = window.localStorage.getItem(DOWNLOAD_RATE_WARNING_STORAGE_KEY);
    return refreshDownloadRateWarning(parseState(raw ? JSON.parse(raw) : null), now);
  } catch {
    return initialDownloadRateWarningState();
  }
}

export function saveDownloadRateWarningState(state: DownloadRateWarningState): void {
  if (typeof window === "undefined" || !("localStorage" in window)) return;
  try {
    window.localStorage.setItem(DOWNLOAD_RATE_WARNING_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Keep the in-memory warning when storage is unavailable.
  }
}
