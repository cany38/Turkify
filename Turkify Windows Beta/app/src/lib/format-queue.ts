import {
  buildFormatCacheKey,
  buildFormatSearchParams,
  type AudioFormat,
  type AudioFormatTarget,
} from "./audio-format";
import { storeFormatInfo, type FormatInfo } from "./format-info-cache";
import { waitForIdlePlayback } from "./playback-priority";

/**
 * Single, module-level queue. Only one format probe flies at a time, so
 * playback priority never breaks and everything cancels when the user taps
 * another track.
 *
 * If `MAX_PARALLEL` were per-run, several "single queues" would be born at
 * once; measurement showed that was what kept the machine busy. Here there
 * is truly one worker.
 */

interface QueueItem {
  key: string;
  target: AudioFormatTarget;
  format: AudioFormat;
}

interface QueueState {
  items: QueueItem[];
  controller: AbortController | null;
  running: boolean;
  /** Key being processed; the same key is never probed twice at once. */
  currentKey: string | null;
  /** No double probing of one key: finished ones are logged here. */
  completed: Set<string>;
  /** Waiters ready to consume the results. */
  subscribers: Map<
    string,
    { onResult: (key: string, info: FormatInfo | null) => void }[]
  >;
}

const state: QueueState = {
  items: [],
  controller: null,
  running: false,
  currentKey: null,
  completed: new Set<string>(),
  subscribers: new Map<string, { onResult: (key: string, info: FormatInfo | null) => void }[]>(),
};

function notifySubscribers(key: string, info: FormatInfo | null): void {
  const list = state.subscribers.get(key);
  if (!list) return;
  for (const subscriber of list) {
    try {
      subscriber.onResult(key, info);
    } catch {
      // ignore
    }
  }
}

function finishItem(key: string, info: FormatInfo | null): void {
  state.completed.add(key);
  if (info) {
    storeFormatInfo(key, info);
  }
  notifySubscribers(key, info);
}

async function runQueue(): Promise<void> {
  while (state.items.length > 0) {
    if (state.controller?.signal.aborted) break;
    const item = state.items.shift();
    if (!item) continue;

    const controller = new AbortController();
    state.controller = controller;
    state.currentKey = item.key;

    // No new badge probe while the playback source is resolving.
    await waitForIdlePlayback();
    if (controller.signal.aborted) {
      finishItem(item.key, null);
      continue;
    }

    try {
      const res = await fetch(`/api/format?${buildFormatSearchParams(item.format, item.target)}`, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        finishItem(item.key, null);
        continue;
      }
      if (!res.ok) {
        finishItem(item.key, null);
        continue;
      }
      const data = (await res.json()) as FormatInfo;
      finishItem(item.key, data);
    } catch {
      finishItem(item.key, null);
    } finally {
      if (state.currentKey === item.key) {
        state.currentKey = null;
      }
    }
  }
  state.running = false;
  state.controller = null;
  state.currentKey = null;
}

function ensureRunning(): void {
  if (state.running) return;
  state.running = true;
  void runQueue();
}

/**
 * Enqueues targets. Only one fetch runs at a time. Keys finished earlier
 * are never probed again.
 */
export function enqueueFormatProbes(
  targets: AudioFormatTarget[],
  format: AudioFormat,
  onResult: (key: string, info: FormatInfo | null) => void,
): void {
  const added: QueueItem[] = [];
  const existingQueueKeys = new Set(state.items.map((i) => i.key));
  existingQueueKeys.add(state.currentKey ?? "");
  for (const target of targets) {
    const key = buildFormatCacheKey(format, target);
    const entry = { onResult };
    const subscriberList = state.subscribers.get(key);
    if (subscriberList) {
      subscriberList.push(entry);
    } else {
      state.subscribers.set(key, [entry]);
    }
    if (state.completed.has(key)) {
      continue;
    }
    if (existingQueueKeys.has(key)) {
      // Visibility changed: reprioritize the queued one by moving it front.
      const index = state.items.findIndex((i) => i.key === key);
      if (index > 0) {
        const [item] = state.items.splice(index, 1);
        state.items.unshift(item);
      }
      continue;
    }
    added.push({ key, target, format });
  }

  if (added.length > 0) {
    // New ones to the front: probing starts in visible order.
    state.items.unshift(...added);
  }

  ensureRunning();
}

/** Cancels the ongoing probe and drains the queue. */
export function cancelAllFormatWork(): void {
  state.controller?.abort();
  state.controller = null;
  state.items = [];
}

/** Pending request count in the queue (test/observe). */
export function formatQueueSize(): number {
  return state.items.length;
}

/** Resets all queue state (test). */
export function resetFormatQueue(): void {
  state.controller?.abort();
  state.controller = null;
  state.items = [];
  state.running = false;
  state.currentKey = null;
  state.completed.clear();
  state.subscribers.clear();
}

/** Test/observe only: keys waiting in the queue. */
export function formatQueueKeys(): string[] {
  return state.items.map((i) => i.key);
}
