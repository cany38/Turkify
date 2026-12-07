/**
 * A single tracked timeout. Scheduling again replaces the previous callback,
 * and cancel() is idempotent, so callers can safely cancel on unmount or on a
 * newer user action without knowing whether a timer is pending.
 */
export interface TrackedTimeout {
  schedule(callback: () => void, delayMs: number): void;
  cancel(): void;
  readonly pending: boolean;
}

export function createTrackedTimeout<Handle>(
  setTimer: (callback: () => void, delayMs: number) => Handle,
  clearTimer: (handle: Handle) => void,
): TrackedTimeout {
  let handle: Handle | null = null;

  const cancel = (): void => {
    if (handle === null) return;
    clearTimer(handle);
    handle = null;
  };

  return {
    schedule(callback: () => void, delayMs: number): void {
      cancel();
      handle = setTimer(() => {
        handle = null;
        callback();
      }, delayMs);
    },
    cancel,
    get pending(): boolean {
      return handle !== null;
    },
  };
}