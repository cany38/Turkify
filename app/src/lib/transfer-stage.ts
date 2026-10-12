import type { AudioFormat } from "./audio-format";
import type { EqSettings, RemixSettings, TrackRemixMap } from "./audio-effects";
import type { YoutubeKey } from "./types";

export interface TransferStageSnapshot {
  youtube: YoutubeKey | null;
  audioFormat: AudioFormat;
  eq: EqSettings;
  remix: RemixSettings;
  trackRemix: TrackRemixMap;
}

export type TransferStageHistory = Record<string, { count: number; lastPlayed: number }>;

export async function stageTransferSnapshot(
  snapshot: TransferStageSnapshot,
  history: TransferStageHistory,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const response = await fetcher("/api/device-keys", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state: { ...snapshot, history } }),
  });
  const data = (await response.json()) as { staged?: boolean; error?: string };
  // `staged: false` is a valid answer: nothing on this device differs from the
  // defaults, so there is nothing to hand over.
  if (!response.ok) {
    throw new Error(data.error || "Transfer settings could not be staged.");
  }
}
