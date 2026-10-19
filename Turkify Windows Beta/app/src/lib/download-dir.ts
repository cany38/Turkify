import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { resolveDataDir } from "./data-dir";

/** Folder where remix downloads are written; `Musics` is the app's own archive and stays untouched. Server side only. */
const CONFIG_FILE = path.join(resolveDataDir(), ".turkify-download-dir.json");

/** Used when nothing is chosen: the OS downloads folder. */
export function defaultDownloadDir(): string {
  return path.join(os.homedir(), "Downloads");
}

/** Brings the user-typed path into acceptable shape; non-absolute paths and null bytes are rejected. */
export function normalizeDownloadDirInput(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!trimmed || trimmed.includes("\0")) return null;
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
    if (code === "ENOENT") return "Klasör bulunamadı.";
    if (code === "EACCES" || code === "EPERM") return "Bu klasöre yazma izni yok.";
    return "Klasöre erişilemedi.";
  }
}

export async function writeDownloadDir(dir: string): Promise<void> {
  await fs.promises.writeFile(CONFIG_FILE, JSON.stringify({ dir }, null, 2), "utf8");
}
