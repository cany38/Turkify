/**
 * Shared local-media upload and playback format registry.
 * Kept as one source of truth for file pickers, upload API validation,
 * media listing, HTTP serving, and codec inference.
 */

export const UPLOAD_AUDIO_CONTENT_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".mp2": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".spx": "audio/ogg",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".wma": "audio/x-ms-wma",
  ".aiff": "audio/aiff",
  ".aif": "audio/aiff",
  ".alac": "audio/mp4",
  ".amr": "audio/amr",
  ".awb": "audio/amr-wb",
  ".mka": "audio/x-matroska",
  ".caf": "audio/x-caf",
  ".ac3": "audio/ac3",
  ".dts": "audio/vnd.dts",
  ".wv": "audio/x-wavpack",
  ".ape": "audio/x-ape",
  ".mpc": "audio/x-musepack",
  ".3ga": "audio/3gpp",
};

export const UPLOAD_VIDEO_CONTENT_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".3gp": "video/3gpp",
  ".3g2": "video/3gpp2",
  ".ogv": "video/ogg",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".f4v": "video/x-flv",
  ".ts": "video/mp2t",
  ".mts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".m2v": "video/mpeg",
  ".vob": "video/dvd",
  ".divx": "video/divx",
};

export const MEDIA_CONTENT_TYPES: Record<string, string> = {
  ...UPLOAD_AUDIO_CONTENT_TYPES,
  ...UPLOAD_VIDEO_CONTENT_TYPES,
};

export const AUDIO_MEDIA_EXTENSIONS = new Set<string>(Object.keys(UPLOAD_AUDIO_CONTENT_TYPES));
export const VIDEO_MEDIA_EXTENSIONS = new Set<string>(Object.keys(UPLOAD_VIDEO_CONTENT_TYPES));
export const ALLOWED_MEDIA_EXTENSIONS = new Set<string>(Object.keys(MEDIA_CONTENT_TYPES));

const EXT_ALTERNATION = Array.from(ALLOWED_MEDIA_EXTENSIONS)
  .map((ext) => ext.slice(1))
  .join("|");

export const MEDIA_EXT_PATTERN = new RegExp(`\\.(${EXT_ALTERNATION})$`, "i");

export const MEDIA_FILE_ACCEPT = [
  "audio/*",
  "video/*",
  "application/ogg",
  ...Array.from(ALLOWED_MEDIA_EXTENSIONS),
].join(",");

export const MAX_MEDIA_UPLOAD_BYTES = 1024 * 1024 * 1024;

export function getMediaExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) return "";
  return fileName.slice(dot).toLowerCase();
}

export function isSupportedMediaFileName(fileName: string): boolean {
  return ALLOWED_MEDIA_EXTENSIONS.has(getMediaExtension(fileName));
}

/**
 * File-name stem a search-row download produces. The transform lives in one
 * place (`download-sanitizer.ts`); this alias keeps the client import path
 * stable and guarantees the "already downloaded" check matches the file the
 * server actually wrote.
 */
export { sanitizeDownloadFileName as sanitizeDownloadStem } from "./download-sanitizer.ts";
