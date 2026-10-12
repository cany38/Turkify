import type { ChildProcess } from "node:child_process";

/** Registry of living helper processes: a dropped connection leaves them alive, so a tap kills every cosmetic one. */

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

/** Registers the process; the returned function must be called when it ends, or dead processes bloat the registry. */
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

/** Kills every process with the given purpose; the record cleans itself up on `close`. */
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
