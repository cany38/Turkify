import { spawnSync } from "node:child_process";

/**
 * The interpreter to run the bundled Python scripts with.
 *
 * `TURKIFY_PYTHON` names it outright when set. Otherwise Windows and the
 * packaged installs ship a `python`; on Linux and macOS only `python3` exists
 * on plenty of distros. Probing once and remembering the answer keeps the
 * callers from having to care which platform they are on.
 *
 * Server side only: spawns a process.
 */
let cached: string | null = null;

function runs(command: string): boolean {
  try {
    const probe = spawnSync(command, ["--version"], { windowsHide: true });
    return probe.status === 0;
  } catch {
    return false;
  }
}

export function pythonBin(): string {
  const override = process.env.TURKIFY_PYTHON?.trim();
  if (override) return override;
  if (cached) return cached;
  // "python" first: a venv on Windows is the one people actually create.
  cached = runs("python") ? "python" : "python3";
  return cached;
}
