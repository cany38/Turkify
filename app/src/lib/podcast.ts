import type { AudioFormat } from "./audio-format";
import { AUDIO_MEDIA_EXTENSIONS, getMediaExtension, VIDEO_MEDIA_EXTENSIONS } from "./media-formats";

/**
 * Podcast download quality.
 *
 * `"audio"` keeps the plain music road (best opus/aac audio, no video).
 * A number is a video download capped at that height in pixels; the audio
 * track is still the same lossless opus/aac stream the music downloads use.
 */
export type PodcastQuality = "audio" | "144" | "360" | "480" | "720" | "1080";

export const PODCAST_QUALITY_STORAGE_KEY = "turkify:podcast-quality:v1";
export const DEFAULT_PODCAST_QUALITY: PodcastQuality = "audio";

/** The picker order: audio first, then the video heights low to high. */
export const PODCAST_QUALITIES: PodcastQuality[] = ["audio", "144", "360", "480", "720", "1080"];

export function parsePodcastQuality(value: unknown): PodcastQuality | null {
  if (value === "audio" || value === "144" || value === "360" || value === "480" || value === "720" || value === "1080") {
    return value;
  }
  return null;
}

/** True for anything that downloads a video file. */
export function isVideoQuality(quality: PodcastQuality): boolean {
  return quality !== "audio";
}

/** Height in pixels of a video quality; 0 for audio. */
export function podcastQualityHeight(quality: PodcastQuality): number {
  return quality === "audio" ? 0 : Number.parseInt(quality, 10);
}

/** Last quality the user picked; the next podcast download defaults to it. */
export function readStoredPodcastQuality(): PodcastQuality {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return DEFAULT_PODCAST_QUALITY;
    return parsePodcastQuality(window.localStorage.getItem(PODCAST_QUALITY_STORAGE_KEY)) ?? DEFAULT_PODCAST_QUALITY;
  } catch {
    return DEFAULT_PODCAST_QUALITY;
  }
}

export function writeStoredPodcastQuality(quality: PodcastQuality): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(PODCAST_QUALITY_STORAGE_KEY, quality);
    return true;
  } catch {
    return false;
  }
}

/**
 * yt-dlp format expression for a video download.
 *
 * The container follows the audio codec preference so the audio stream is
 * copied, never re-encoded: webm for opus, mp4 for aac. Each expression
 * falls back to a looser pick when the preferred container is missing, so a
 * video that only ships one flavour still downloads.
 */
export function getYtDlpVideoSelector(height: number, codec: AudioFormat): string {
  const h = Math.max(144, Math.round(height));
  if (codec === "opus") {
    return [
      `bv*[height<=${h}][ext=webm]+ba[ext=webm]`,
      `bv*[height<=${h}][ext=webm]+ba[acodec=opus]`,
      `bv*[height<=${h}]+ba[ext=webm]`,
      `b[height<=${h}][ext=webm]`,
      `bv*[height<=${h}]+ba`,
      `b[height<=${h}]`,
    ].join("/");
  }
  return [
    `bv*[height<=${h}][ext=mp4]+ba[ext=m4a]`,
    `bv*[height<=${h}]+ba[ext=m4a]`,
    `b[height<=${h}][ext=mp4]`,
    `bv*[height<=${h}]+ba`,
    `b[height<=${h}]`,
  ].join("/");
}

/** Merge container that keeps the preferred audio codec untouched. */
export function getVideoMergeContainer(codec: AudioFormat): "webm" | "mp4" {
  return codec === "opus" ? "webm" : "mp4";
}

/**
 * yt-dlp format expression for a video *stream* (no download).
 *
 * The picture is all that is needed here: the sound already comes from the
 * separate audio stream, and the dock's video element stays muted. A
 * video-only DASH flavour is therefore preferred - it is the only way to get
 * a true 480p, since YouTube rarely ships 480p as one muxed file. The muxed
 * picks stay as a last resort for the rare video without a video-only track.
 */
export function getYtDlpVideoStreamSelector(height: number): string {
  const h = Math.max(144, Math.round(height));
  return [`bv*[height<=${h}]`, `b[height<=${h}]`, `bv*`, `b`].join("/");
}

/** Height a streamed (not downloaded) video podcast opens at. */
export const DEFAULT_STREAM_VIDEO_HEIGHT = 480;

/**
 * Containers a video can land as.
 *
 * Deliberately the set `/api/media` serves and a WebView can decode. The
 * wider list once advertised containers Chromium has no decoder for (avi,
 * wmv, flv, ts, mpg, vob…): a row appeared in the library and then refused
 * to play, which reads as a broken song rather than an unsupported file.
 */
export const VIDEO_EXTENSIONS = [
  ".mp4",
  ".m4v",
  ".webm",
  ".mkv",
  ".mov",
] as const;

/** True when a file name ends in a video container the app can carry. */
export function isVideoFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (VIDEO_EXTENSIONS.some((extension) => lower.endsWith(extension))) return true;
  return VIDEO_MEDIA_EXTENSIONS.has(getMediaExtension(lower));
}

/**
 * True when a track carries a picture: a podcast, or a video the user added.
 * The two are told apart from a song by nothing but this flag, so every
 * video-only behaviour asks it rather than guessing from the file name.
 *
 * A container extension is only a fallback. Some containers (notably .webm)
 * hold audio-only downloads too, and an explicit audio-only signal must win
 * over the name.
 */
export function isVideoTrack(track: unknown): boolean {
  if (typeof track !== "object" || track === null) return false;
  const t = track as {
    podcast?: unknown;
    hasVideo?: unknown;
    videoHeight?: unknown;
    fileName?: unknown;
    source?: unknown;
  };
  if (t.podcast === true || t.hasVideo === true) return true;
  if (typeof t.videoHeight === "number" && t.videoHeight > 0) return true;
  // An explicit false is a known audio-only file; the container cannot
  // override the metadata. Catalog/external rows are audio unless they carry
  // video metadata above.
  if (t.hasVideo === false) return false;
  if (t.source === "library" || t.source === "spotify" || t.source === "youtube") return false;
  if (typeof t.fileName !== "string") return false;
  const extension = getMediaExtension(t.fileName);
  // .webm is both an audio (Opus) and a video container, so the extension
  // alone says nothing. Only containers that cannot hold the audio-only
  // downloads count as video on their own.
  return VIDEO_MEDIA_EXTENSIONS.has(extension) && !AUDIO_MEDIA_EXTENSIONS.has(extension);
}

/** How fast a song may play; the slider's ceiling, unchanged for music. */
export const SONG_SPEED_MAX = 1.5;
/**
 * How fast a video may play. The picture follows the sound at any rate, so
 * only the sound's own limits apply; the song ceiling above stays as it was.
 */
export const VIDEO_SPEED_MAX = 2;

/** Applies the music speed ceiling at track start; videos keep their own rate. */
export function capSongPlaybackSpeed<T extends { speed: number }>(remix: T, track: unknown): T {
  return isVideoTrack(track) || remix.speed <= SONG_SPEED_MAX
    ? remix
    : { ...remix, speed: SONG_SPEED_MAX };
}
