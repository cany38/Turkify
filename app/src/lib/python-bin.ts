/**
 * The interpreter to run the bundled Python scripts with.
 *
 * `TURKIFY_PYTHON` names it outright when set; otherwise `python`, the name
 * the Android runtime provides. Server side only: spawns a process.
 */
export function pythonBin(): string {
  return process.env.TURKIFY_PYTHON?.trim() || "python";
}
