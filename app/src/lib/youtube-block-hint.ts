/**
 * YouTube's bot check flags the connection's IP address, not the app, and no
 * yt-dlp client gets past it. A new address clears it; the UI says how.
 *
 * The Turkish phrases are the Android downloader's rewrites of the same
 * errors (turkify_downloader.py), which drop yt-dlp's own wording.
 */
const BLOCK_SIGNAL =
  /sign in to confirm|not a bot|too many requests|http error 429|geçici blokladı|hız limiti koydu/i;

/**
 * The age gate is not the bot check, and telling someone to restart their
 * modem over it sends them the wrong way. Both errors open with "Sign in to
 * confirm", so the gate is tested first and the hint stays off for it.
 */
const AGE_GATE_SIGNAL = /confirm your age|age.?restricted/i;

export function isYoutubeBlockError(message: string | null | undefined): boolean {
  if (!message) return false;
  if (AGE_GATE_SIGNAL.test(message)) return false;
  return BLOCK_SIGNAL.test(message);
}
