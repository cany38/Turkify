import path from "path";
import os from "os";

/**
 * Uses `TURKIFY_DATA_DIR` when it points to an absolute path, otherwise the
 * platform default (`~/.local/share/Turkify` on Linux, `%APPDATA%/Turkify`
 * on Windows, `~/Library/Application Support/Turkify` on macOS).
 * Server side only.
 */
export function resolveDataDir(): string {
  const override = process.env.TURKIFY_DATA_DIR;
  if (
    typeof override === "string" &&
    override.trim().length > 0 &&
    path.isAbsolute(override)
  ) {
    return path.normalize(override);
  }
  if (process.platform === "win32") {
    const base = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(base, "Turkify");
  }
  if (process.platform === "linux") {
    const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(base, "Turkify");
  }
  return path.join(os.homedir(), "Library", "Application Support", "Turkify");
}

/** Resolves the folder holding the `scripts/*.py` helpers. */
export function resolveScriptsDir(cwd = process.cwd()): string {
  const override = process.env.TURKIFY_SCRIPTS_DIR;
  if (
    typeof override === "string" &&
    override.trim().length > 0 &&
    path.isAbsolute(override)
  ) {
    return path.normalize(override);
  }
  return path.resolve(cwd, "scripts");
}
