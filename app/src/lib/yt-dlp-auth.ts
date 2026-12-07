import fs from "fs";
import path from "path";
import { resolveDataDir } from "./data-dir";

/**
 * The two answers to YouTube's sign-in wall, in one place.
 *
 * Since 2026 YouTube answers a growing share of anonymous requests with
 * "Please sign in" (bot mitigation) or "Sign in to confirm your age"
 * (age-restricted videos). Both look like a broken extractor from the app's
 * side, and neither is: the first is answered by asking through the embedded
 * player, the second needs a real session.
 *
 * So: a cookies file the user exports once, and an embedded-player fallback
 * for the videos that only need the milder answer.
 */

/** `cookies.txt` in the app's data folder, or whatever TURKIFY_COOKIES names. */
export const COOKIES_FILE_NAME = "cookies.txt";

/**
 * The Netscape-format cookies file yt-dlp should use, or null.
 *
 * Checked in this order: `TURKIFY_COOKIES` (an explicit path), then
 * `cookies.txt` in the data folder. A missing, unreadable, or empty file is not
 * an error - it falls back to null so anonymous extraction continues.
 */
export function cookiesFilePath(): string | null {
  const override = process.env.TURKIFY_COOKIES?.trim();
  if (override && fs.existsSync(override)) {
    try {
      const stat = fs.statSync(override);
      if (stat.isFile() && stat.size > 0) {
        fs.accessSync(override, fs.constants.R_OK);
        return override;
      }
    } catch {
      // Unreadable or empty
    }
  }
  const candidate = path.join(resolveDataDir(), COOKIES_FILE_NAME);
  if (fs.existsSync(candidate)) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.size > 0) {
        fs.accessSync(candidate, fs.constants.R_OK);
        return candidate;
      }
    } catch {
      // Unreadable or empty
    }
  }
  return null;
}

/** Appends `--cookies` when the user supplied a valid readable file. Returns whether it did. */
export function pushCookies(args: string[]): boolean {
  const file = cookiesFilePath();
  if (!file) return false;
  args.push("--cookies", file);
  return true;
}

/**
 * Detects whether yt-dlp failed because of an invalid, malformed, or unreadable cookies file.
 */
export function isCookieError(output: string): boolean {
  return (
    /cookie/i.test(output) &&
    /invalid|corrupt|error|fail|cannot read|unable to (?:read|parse|load)|syntax|format|malformed|empty|permission denied/i.test(
      output,
    )
  );
}

/**
 * The player client tried when the default one is refused.
 *
 * `web_embedded` answers the "Please sign in. This helps protect our
 * community." wall that the normal clients hit. It is deliberately a
 * fallback and never the first choice: forced on every request it drops the
 * native Opus stream for a good share of videos ("Requested format is not
 * available"), so the default client keeps first refusal.
 */
export const FALLBACK_PLAYER_CLIENTS = "web_embedded";

/** Appends the embedded-player extractor argument. */
export function pushFallbackClients(args: string[]): void {
  args.push("--extractor-args", `youtube:player_client=${FALLBACK_PLAYER_CLIENTS}`);
}

/**
 * YouTube wants a signed-in session for this video.
 *
 * Covers both walls: the bot mitigation ("Please sign in", "Sign in to
 * confirm you're not a bot") and the age gate ("Sign in to confirm your
 * age"). The embedded fallback clears the first; only cookies clear the
 * second.
 */
export function isSignInRequired(output: string): boolean {
  return /please sign in|sign in to confirm|not a bot|confirm your age/i.test(output);
}

/** The age gate specifically: no player client gets past it, only a session. */
export function isAgeRestricted(output: string): boolean {
  return /confirm your age|age.?restricted/i.test(output);
}

/**
 * The arguments that list the uploads of a query, skipping the ones yt-dlp
 * cannot open.
 *
 * The age gate cannot be answered without a session, so the next road is the
 * next upload of the same song. `--ignore-errors` lets a locked entry pass
 * instead of stopping the search at it, and `--print id` keeps the run to a
 * list of ids - nothing is downloaded here.
 */
export function alternateSearchArgs(query: string): string[] | null {
  const cleaned = query.trim().slice(0, 200);
  if (cleaned.length < 2) return null;
  return ["--ignore-errors", "--print", "id", `ytsearch5:${cleaned}`];
}

/** The first video id printed by an `alternateSearchArgs` run. */
export function firstVideoId(stdout: string): string | null {
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^[A-Za-z0-9_-]{6,20}$/.test(l));
  return line ?? null;
}

/**
 * The wall in the app's own words, or null when it is not a wall.
 *
 * yt-dlp's own text is written for someone at a command line: it names
 * `--cookies-from-browser`, a road this app does not take, and it buries the
 * one fact that matters behind a paragraph. The two walls are also different
 * problems - one is the connection, the other is the video - so they get
 * different sentences.
 */
export function friendlyYoutubeError(output: string): string | null {
  if (isCookieError(output)) {
    return "YouTube cookies dosyası okunamadı veya biçimi bozuk. Anonim modda tekrar deneniyor.";
  }
  if (isAgeRestricted(output)) {
    return "Bu parça YouTube'da yaş kısıtına takıldı ve başka bir yüklemesi bulunamadı.";
  }
  if (isSignInRequired(output)) {
    return "YouTube bu bağlantıyı geçici olarak engelledi. Modemi kapatıp 1-2 dakika bekleyip tekrar dene.";
  }
  return null;
}
