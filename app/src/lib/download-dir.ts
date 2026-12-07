import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { resolveDataDir } from "./data-dir";
import { withFileLock } from "./file-lock";

/**
 * Folder where remix downloads are written.
 *
 * `Musics` is the app's own archive and stays untouched. Remix output is
 * the user's own file: they pick where it lands, the choice is stored here
 * and never asked again.
 *
 * Server side only: uses `fs`/`os`, must not enter the client bundle.
 */
const CONFIG_FILE = path.join(resolveDataDir(), ".turkify-download-dir.json");

/** Used when nothing is chosen: the OS downloads folder. */
export function defaultDownloadDir(): string {
  return path.join(os.homedir(), "Downloads");
}

/**
 * Brings the user-typed path into acceptable shape.
 *
 * Non-absolute paths are rejected: a relative path resolves against the
 * server working directory and misses where the user expects. Null bytes
 * are undefined behavior in Windows/POSIX file APIs, also rejected.
 */
export function normalizeDownloadDirInput(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  // A UNC path (\\server\share) opens an SMB connection to a host the user
  // typed; an attacker can point it at their own machine and harvest the
  // NetNTLMv2 hash. The download folder must be a local path.
  if (/^[\\/]{2}/.test(trimmed)) return null;
  // On Windows `\folder` and `/folder` are drive-relative: `path.isAbsolute`
  // accepts them, but they resolve against whatever drive the server runs on,
  // not the one the user meant. Require an explicit drive letter there.
  if (process.platform === "win32" && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return null;
  if (!path.isAbsolute(trimmed)) return null;
  return path.normalize(trimmed);
}

export interface DownloadDirInfo {
  dir: string;
  /** true when the user picked it; false when showing the default. */
  custom: boolean;
}

export async function readDownloadDir(): Promise<DownloadDirInfo> {
  try {
    const raw = await fs.promises.readFile(CONFIG_FILE, "utf8");
    const parsed: unknown = JSON.parse(raw);
    const dir =
      typeof parsed === "object" && parsed !== null
        ? normalizeDownloadDirInput((parsed as Record<string, unknown>).dir)
        : null;
    if (dir) return { dir, custom: true };
  } catch {
    // No record or broken; fall back to the default.
  }
  return { dir: defaultDownloadDir(), custom: false };
}

/** Whether the folder is writable; or creatable when missing. */
export async function checkDownloadDir(dir: string): Promise<string | null> {
  try {
    const stat = await fs.promises.stat(dir);
    if (!stat.isDirectory()) return "Bu yol bir klasör değil.";
    await fs.promises.access(dir, fs.constants.W_OK);
    // W_OK only checks the read-only flag on Windows and passes protected
    // folders (the Windows and Program Files folders), so prove it with a real write.
    const probe = path.join(dir, `.turkify-write-test-${process.pid}-${randomUUID()}.tmp`);
    try {
      await fs.promises.writeFile(probe, "", { flag: "wx" });
    } finally {
      await fs.promises.unlink(probe).catch(() => undefined);
    }
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // mkdir success does not prove writability (a restrictive umask or ACL
      // can still produce a read-only folder): re-run the same stat/access/
      // write probe on the folder we just created.
      try {
        await fs.promises.mkdir(dir, { recursive: true });
      } catch {
        return "Klasör bulunamadı.";
      }
      return checkDownloadDir(dir);
    }
    if (code === "EACCES" || code === "EPERM") return "Bu klasöre yazma izni yok.";
    return "Klasöre erişilemedi.";
  }
}

export async function writeDownloadDir(dir: string): Promise<void> {
  return withFileLock(CONFIG_FILE, "node", () => writeDownloadDirUnlocked(dir));
}

async function writeDownloadDirUnlocked(dir: string): Promise<void> {
  // Write-then-rename: a reader never sees a half-written file, and a crash
  // mid-write leaves the previous choice intact.
  const temporary = `${CONFIG_FILE}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.promises.writeFile(temporary, JSON.stringify({ dir }, null, 2), "utf8");
    await fs.promises.rename(temporary, CONFIG_FILE);
  } finally {
    await fs.promises.unlink(temporary).catch(() => undefined);
  }
}
