import path from "path";
import os from "os";

/**
 * Uses `TURKIFY_DATA_DIR` when it points to an absolute path, otherwise the
 * user's Library/Application Support/Turkify folder. Server side only.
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
