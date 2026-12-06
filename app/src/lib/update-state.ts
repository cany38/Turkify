"use client";

import type { UpdateStatus } from "./update";

export interface UpdateSnapshot {
  /** null until the native host marker was read on the client. */
  host: boolean | null;
  /** null until the first read; false when this package has no update route. */
  routePresent: boolean | null;
  status: UpdateStatus | null;
  checking: boolean;
  checked: boolean;
  error: string | null;
  /** The release page is being opened by the native side. */
  opening: boolean;
}

const INITIAL: UpdateSnapshot = {
  host: null,
  routePresent: null,
  status: null,
  checking: false,
  checked: false,
  error: null,
  opening: false,
};

let snapshot: UpdateSnapshot = INITIAL;
const listeners = new Set<() => void>();

export function emitUpdate(patch: Partial<UpdateSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

export function subscribeUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUpdateSnapshot(): UpdateSnapshot {
  return snapshot;
}

export function getServerUpdateSnapshot(): UpdateSnapshot {
  return INITIAL;
}