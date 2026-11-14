import path from "path";

/**
 * Uses `TURKIFY_DATA_DIR` when it points to an absolute path, otherwise the
 * project root above the server working directory. Server side only.
 */
export function resolveDataDir(cwd = process.cwd()): string {
  const override = process.env.TURKIFY_DATA_DIR;
  if (
    typeof override === "string" &&
    override.trim().length > 0 &&
    path.isAbsolute(override)
  ) {
    return path.normalize(override);
  }
  return path.resolve(cwd, "..");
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
