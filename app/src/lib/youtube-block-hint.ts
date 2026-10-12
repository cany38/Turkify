/**
 * YouTube's bot check flags the connection's IP address, not the app, and no
 * yt-dlp client gets past it. A new address clears it; the UI says how.
 *
 * The Turkish phrases are the Android downloader's rewrites of the same
 * errors (turkify_downloader.py), which drop yt-dlp's own wording.
 */
const BLOCK_SIGNAL =
  /sign in to confirm|not a bot|too many requests|http error 429|geçici blokladı|hız limiti koydu/i;

export function isYoutubeBlockError(message: string | null | undefined): boolean {
  return Boolean(message) && BLOCK_SIGNAL.test(message as string);
}
