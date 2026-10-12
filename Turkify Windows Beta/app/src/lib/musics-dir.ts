import fs from "fs";
import path from "path";
import { resolveDataDir } from "./data-dir";

/** Single home for every music file: the `Musics` folder at the data root. Server side only. */
export const MUSICS_DIR = path.join(resolveDataDir(), "Musics");

/** Avoids overwriting an existing file by walking " (2)", " (3)", onward. */
export async function uniqueTargetName(dir: string, desired: string): Promise<string> {
  const ext = path.extname(desired);
  const stem = desired.slice(0, desired.length - ext.length);
  let candidate = desired;
  for (let i = 2; i < 500; i++) {
    try {
      await fs.promises.access(path.join(dir, candidate));
    } catch {
      return candidate; // missing, usable
    }
    candidate = `${stem} (${i})${ext}`;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** Strips characters that are invalid on Windows; long names cut at a word boundary. */
export function sanitizeMusicFileName(value: string, maxLength = 80): string {
  const cleaned = value.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLength) return cleaned.length > 0 ? cleaned : "parca";
  const cut = cleaned.lastIndexOf(" ", maxLength);
  const sliced = (cut > 20 ? cleaned.slice(0, cut) : cleaned.slice(0, maxLength)).trim();
  return sliced.length > 0 ? sliced : "parca";
}
