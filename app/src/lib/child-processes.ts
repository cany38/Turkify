import { spawnSync, type ChildProcess } from "node:child_process";

/**
 * Registry of living helper processes.
 *
 * Why it exists: measurement showed that when the client drops the
 * connection, the server's `python`/`yt-dlp`/`spotdl` process does not die.
 * One codec probe spawns 7 processes, and 15 seconds after the connection
 * closed they were all still alive. Trusting `request.signal` is not enough.
 *
 * So processes are registered with their purpose: when the user taps a
 * track, the playback end kills every cosmetic ("badge") process directly.
 * The user's rule is simple: whatever is running gets dropped on tap.
 *
 * The registry lives on `globalThis` so the trail of running processes
 * survives module reload in dev mode.
 */

export type ChildPurpose = "badge" | "playback" | "download" | "playlist";

interface Entry {
  child: ChildProcess;
  purpose: ChildPurpose;
}

const registryGlobal = globalThis as typeof globalThis & {
  __turkifyChildRegistry?: Map<number, Entry>;
  __turkifyChildSeq?: number;
};
const registry = (registryGlobal.__turkifyChildRegistry ??= new Map<number, Entry>());

function nextId(): number {
  const current = registryGlobal.__turkifyChildSeq ?? 0;
  registryGlobal.__turkifyChildSeq = current + 1;
  return current;
}

/**
 * Registers the process. The returned function drops the record; it must be
 * called when the process ends, or the registry bloats with dead processes.
 */
export function registerChild(child: ChildProcess, purpose: ChildPurpose): () => void {
  const id = nextId();
  registry.set(id, { child, purpose });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    registry.delete(id);
  };
}

/**
 * Kills the process together with whatever it spawned.
 *
 * Why the whole tree: `child.kill()` only signals the direct child. A helper
 * started through a `cmd.exe` shim survives the shim, and measurement showed
 * the counter still holding a stray process after a plain kill. On Windows
 * `taskkill /T /F` walks the tree, which is what the launcher's own `Durdur`
 * path already does; on POSIX the child is spawned `detached` and
 * `kill(-pid)` reaches yt-dlp's ffmpeg children as well.
 */
export function killChildTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (pid == null) {
    try {
      child.kill();
    } catch {
      // The process may already be dead; the record is cleaned up on `close`.
    }
    return;
  }
  if (process.platform === "win32") {
    try {
      const result = spawnSync("taskkill.exe", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
      if (!result.error && result.status === 0) return;
      // taskkill missing, denied or failed: fall through to the plain signal.
    } catch {
      // spawnSync itself failed: fall through to the plain signal too.
    }
  } else {
    try {
      // The child is spawned `detached`, so it leads its own process group:
      // the negative pid reaches yt-dlp's ffmpeg children too.
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // ESRCH: the group is already gone, or the child led no group.
    }
  }
  try {
    child.kill();
  } catch {
    // The process may already be dead; the record is cleaned up on `close`.
  }
}

/**
 * Kills every process with the given purpose and returns how many it killed.
 * The record is not deleted here: when the process emits `close` it calls
 * its own release function and cleans up, so there is no double-delete race.
 */
export function killByPurpose(purpose: ChildPurpose): number {
  let killed = 0;
  for (const entry of registry.values()) {
    if (entry.purpose !== purpose) continue;
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue;
    killChildTree(entry.child);
    killed += 1;
  }
  return killed;
}

/**
 * Kills everything still registered and returns how many it killed. Used by
 * the shutdown route: `process.exit` leaves the helpers orphaned otherwise,
 * and they keep holding sockets after the server is gone.
 */
export function killAllChildren(): number {
  let killed = 0;
  for (const entry of registry.values()) {
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue;
    killChildTree(entry.child);
    killed += 1;
  }
  return killed;
}

/** Observation/testing only: live process count by purpose. */
export function countByPurpose(purpose: ChildPurpose): number {
  let total = 0;
  for (const entry of registry.values()) {
    if (entry.purpose === purpose) total += 1;
  }
  return total;
}

/** Testing only: drains the registry. Does not kill processes. */
export function resetChildRegistry(): void {
  registry.clear();
}
