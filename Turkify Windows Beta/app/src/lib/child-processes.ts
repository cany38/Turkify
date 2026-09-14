import type { ChildProcess } from "node:child_process";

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

export type ChildPurpose = "badge" | "playback" | "download";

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
 * Kills every process with the given purpose and returns how many it killed.
 * The record is not deleted here: when the process emits `close` it calls
 * its own release function and cleans up, so there is no double-delete race.
 */
export function killByPurpose(purpose: ChildPurpose): number {
  let killed = 0;
  for (const entry of registry.values()) {
    if (entry.purpose !== purpose) continue;
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue;
    try {
      entry.child.kill();
      killed += 1;
    } catch {
      // The process may already be dead; the record is cleaned up on `close`.
    }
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
