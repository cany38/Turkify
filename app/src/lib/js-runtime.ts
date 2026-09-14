import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * yt-dlp needs a JavaScript runtime to solve YouTube's player challenges.
 * Without one some sources hand back no audio format at all.
 *
 * On Termux Deno is optional (no official aarch64 build in every setup), but
 * Node.js 22 is always there because the app itself runs on it. Passing that
 * Node explicitly is what keeps YouTube resolution working on Android; left
 * to itself yt-dlp does not reliably find the Termux Node binary.
 */

export function toolsDir(): string {
  return process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl");
}

function exists(candidate: string): boolean {
  try {
    return candidate.length > 0 && fs.existsSync(candidate);
  } catch {
    return false;
  }
}

/**
 * The `--js-runtimes` value for this device, or `null` when neither runtime
 * can be located (yt-dlp then falls back to its own discovery).
 *
 * `env` and `existsSync` are injectable so the choice can be tested without a
 * Termux device.
 */
export function resolveJsRuntime(
  options: {
    toolsDir?: string;
    execPath?: string;
    exists?: (candidate: string) => boolean;
  } = {},
): string | null {
  const dir = options.toolsDir ?? toolsDir();
  const has = options.exists ?? exists;
  const deno = path.join(dir, "deno");
  if (has(deno)) return `deno:${deno}`;
  // Fall back to the Node.js the server itself is running on.
  const node = options.execPath ?? process.execPath;
  if (node && has(node)) return `node:${node}`;
  return null;
}

/** Appends `--js-runtimes <value>` to a yt-dlp argument list when one resolves. */
export function pushJsRuntimeArgs(
  args: string[],
  options: Parameters<typeof resolveJsRuntime>[0] = {},
): string[] {
  try {
    const runtime = resolveJsRuntime(options);
    if (runtime) args.push("--js-runtimes", runtime);
  } catch {
    // A missing runtime must never stop the download attempt itself.
  }
  return args;
}
