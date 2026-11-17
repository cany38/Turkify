/**
 * A YouTube video id is always 11 characters of this alphabet. A bare token
 * is only read as an id at that length: anything shorter is a pasted song
 * title ("Kalben", "Bosver") and must be rejected, not searched for.
 */
const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Returns the video id for the supported YouTube watch/shorts/short-link forms. */
export function parseYoutubeVideoId(value: string): string | null {
  const raw = value.trim();
  if (!raw) return null;
  const candidate = YOUTUBE_VIDEO_ID.test(raw) ? raw : (() => {
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (host === "youtu.be") return url.pathname.split("/").filter(Boolean)[0] ?? null;
      if (host !== "youtube.com" && host !== "m.youtube.com" && host !== "music.youtube.com") return null;
      const queryId = url.searchParams.get("v");
      if (queryId) return queryId;
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] !== "shorts" && parts[0] !== "embed" && parts[0] !== "live") return null;
      // `embed/videoseries?list=...` is a playlist, not a video.
      const segment = parts[1] ?? null;
      return segment === "videoseries" ? null : segment;
    } catch {
      return null;
    }
  })();
  return candidate && YOUTUBE_VIDEO_ID.test(candidate) ? candidate : null;
}
