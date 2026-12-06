"use client";

import type { InstallEvent, UpdateStatus } from "./update";

export interface InstallState {
  active: boolean;
  done: boolean;
  progress: InstallEvent | null;
  error: string | null;
  /** The system asks the user to allow this app to install packages. */
  permissionRequired?: boolean;
  /** Android opened the release/APK page in the system browser; the user
   * finishes the install there, so the app must not claim it started. */
  browserOpened?: boolean;
}

export interface UpdateSnapshot {
  /** null until the window marker was read on the client. */
  host: boolean | null;
  /** null until the first read; false when this build has no update route. */
  routePresent: boolean | null;
  status: UpdateStatus | null;
  checking: boolean;
  checked: boolean;
  error: string | null;
  install: InstallState;
}

const INITIAL: UpdateSnapshot = {
  host: null,
  routePresent: null,
  status: null,
  checking: false,
  checked: false,
  error: null,
  install: { active: false, done: false, progress: null, error: null },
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
