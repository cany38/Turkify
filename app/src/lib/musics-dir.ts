import fs from "fs";
import path from "path";
import { resolveDataDir } from "./data-dir";
import { sanitizeDownloadFileName } from "./download-sanitizer";

/**
 * Single home for every music file: the `Musics` folder at the data root.
 *
 * Next runs from inside `app/`, the folder sits one level above. Both the
 * ready library tracks and every download land here; there is no other
 * audio folder.
 *
 * In the packaged desktop app the data root comes via `TURKIFY_DATA_DIR`
 * (same archive shown); unset changes nothing.
 *
 * Server side only: uses `fs`/`path`, must not enter the client bundle.
 */
export const MUSICS_DIR = path.join(resolveDataDir(), "Musics");

/** Avoids overwriting an existing file by walking " (2)", " (3)", onward. */
export async function uniqueTargetName(dir: string, desired: string): Promise<string> {
  const ext = path.extname(desired);
  const stem = desired.slice(0, desired.length - ext.length);
  let candidate = desired;
  for (let i = 2; i <= 500; i++) {
    try {
      await fs.promises.access(path.join(dir, candidate));
    } catch {
      return candidate; // missing, usable
    }
    candidate = `${stem} (${i})${ext}`;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/**
 * Windows device names stay reserved with an extension too ("NUL.opus"
 * resolves to the device, the shell can neither see nor delete the file).
 * A leading underscore keeps the name distinct and shell-safe.
 */
const WINDOWS_RESERVED_STEMS = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

function escapeReservedStem(stem: string): string {
  const head = stem.split(".", 1)[0].toLowerCase();
  if (WINDOWS_RESERVED_STEMS.has(head)) return `_${stem}`;
  return stem;
}

/** Truncates by code point so an emoji pair is never split in half. */
export function truncateCodePoints(value: string, maxLength: number): string {
  if (Array.from(value).length <= maxLength) return value;
  return Array.from(value).slice(0, maxLength).join("");
}

/** Windows drops trailing dots/spaces on create ("ad." lands as "ad"). */
function stripTrailingDots(value: string): string {
  // Leading dots too: a name starting with "." is a hidden file.
  return value.replace(/^[.\s]+|[.\s]+$/g, "");
}

/** Retries for an exclusive-claim open before giving up. */
const CLAIM_ATTEMPTS = 64;

/**
 * Opens `desired` (or its next free " (n)" variant) exclusively: the name
 * is claimed by the open itself, so a parallel writer holding the same
 * name loses here and walks to the next suffix instead of overwriting
 * or failing.
 */
export async function claimExclusiveFile(
  dir: string,
  desired: string,
): Promise<{ name: string; stream: fs.WriteStream }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const name = await uniqueTargetName(dir, desired);
    try {
      const stream = await new Promise<fs.WriteStream>((resolve, reject) => {
        const opened = fs.createWriteStream(path.join(dir, name), { flags: "wx" });
        opened.once("open", () => resolve(opened));
        opened.once("error", (err) => {
          opened.destroy();
          reject(err);
        });
      });
      return { name, stream };
    } catch (err) {
      lastError = err;
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Dosya adı ayrılamadı: ${desired}`);
}

/**
 * Moves `source` into `dir` under an atomically claimed name: the hard
 * link fails when the name is taken (the loser walks to the next suffix),
 * and the exclusive copy is the cross-device fallback.
 */
export async function moveClaimingName(source: string, dir: string, desired: string): Promise<string> {
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const name = await uniqueTargetName(dir, desired);
    const target = path.join(dir, name);
    let claimed = false;
    try {
      await fs.promises.link(source, target);
      claimed = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      if (code !== "EXDEV" && code !== "EPERM" && code !== "EOPNOTSUPP" && code !== "ENOTSUP") throw err;
      try {
        await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
        claimed = true;
      } catch (copyErr) {
        if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw copyErr;
      }
    }
    if (!claimed) continue;
    // The destination is ours now. A failure to remove the source must not
    // send the loop back to claim a second destination for the same bytes.
    await fs.promises.rm(source, { force: true }).catch(() => undefined);
    return name;
  }
  throw new Error(`Dosya adı ayrılamadı: ${desired}`);
}

/** Writes `data` into `dir` under an atomically claimed name, never overwriting. */
export async function writeFileClaimingName(
  dir: string,
  desired: string,
  data: Uint8Array,
): Promise<string> {
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const name = await uniqueTargetName(dir, desired);
    const target = path.join(dir, name);
    try {
      await fs.promises.writeFile(target, data, { flag: "wx" });
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      // "wx" creates the file before writing; a disk-full or I/O failure must
      // not leave a half-written cover behind for the list to show forever.
      await fs.promises.unlink(target).catch(() => undefined);
      throw err;
    }
  }
  throw new Error(`Dosya adı ayrılamadı: ${desired}`);
}

/**
 * Strips characters that are invalid on Windows from file names.
 *
 * The shared sanitizer enforces both the code-point limit and the UTF-8 byte
 * budget a 255-byte file system needs.
 */
export function sanitizeMusicFileName(value: string, maxLength = 80): string {
  return sanitizeDownloadFileName(value, maxLength);
}
