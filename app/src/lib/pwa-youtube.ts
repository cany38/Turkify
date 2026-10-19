import type { ExternalTrack, YoutubeKey } from "./types.ts";

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

export function isYoutubeVideoId(value: unknown): value is string {
  return typeof value === "string" && VIDEO_ID_PATTERN.test(value);
}

export async function resolvePwaVideo(
  track: ExternalTrack,
  youtubeKey: YoutubeKey | null,
  httpFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  if (track.source === "youtube") {
    if (!isYoutubeVideoId(track.videoId)) throw new Error("Invalid YouTube video id");
    return track.videoId;
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (youtubeKey?.apiKey) headers["x-youtube-api-key"] = youtubeKey.apiKey;
  const response = await httpFetch("/api/pwa/resolve", {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: track.title,
      artist: track.artist,
      duration: track.duration,
    }),
    signal,
  });
  const body = await response.json().catch(() => null) as { videoId?: unknown; error?: unknown } | null;
  if (!response.ok) {
    throw new Error(typeof body?.error === "string" ? body.error : `HTTP ${response.status}`);
  }
  if (!isYoutubeVideoId(body?.videoId)) throw new Error("Resolver returned an invalid video id");
  return body.videoId;
}
