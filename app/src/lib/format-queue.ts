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

interface Subscriber {
  onResult: (key: string, info: FormatInfo | null) => void;
}

interface QueueState {
  items: QueueItem[];
  controller: AbortController | null;
  running: boolean;
  /** Key being processed; the same key is never probed twice at once. */
  currentKey: string | null;
  /** Bumped on cancel so a stale probe cannot touch a new subscriber. */
  generation: number;
  /**
   * No double probing of one key: every answered key lands here with its
   * outcome, `null` included. An aborted probe lands nowhere, which is what
   * keeps it retryable instead of pinned to "no result" for the session.
   */
  results: Map<string, FormatInfo | null>;
  /** Waiters ready to consume the results; one shot, they leave on notify. */
  subscribers: Map<string, Subscriber[]>;
  /**
   * The server switched badges off after YouTube's bot check (429): nothing
   * is asked for before this time, and the queue resumes on its own then.
   */
  pausedUntil: number;
  resumeTimer: ReturnType<typeof setTimeout> | null;
  /** A remembered unknown result gets one fresh probe per session, never two. */
  retriedKeys: Set<string>;
}

/** When the server names no wait, and the bounds on the one it names. */
const DEFAULT_PAUSE_MS = 5 * 60 * 1000;
const MIN_PAUSE_MS = 60 * 1000;
const MAX_PAUSE_MS = 30 * 60 * 1000;

/** Bounded like the persisted cache, so a long session cannot grow forever. */
const MAX_REMEMBERED_RESULTS = 500;

const state: QueueState = {
  items: [],
  controller: null,
  running: false,
  currentKey: null,
  generation: 0,
  results: new Map<string, FormatInfo | null>(),
  subscribers: new Map<string, Subscriber[]>(),
  pausedUntil: 0,
  resumeTimer: null,
  retriedKeys: new Set<string>(),
};

function notifySubscribers(key: string, info: FormatInfo | null): void {
  const list = state.subscribers.get(key);
  if (!list) return;
  // One shot: waiters are dropped the moment they get their answer. Leaving
  // them here is what piled up a dead setter per row, per finished probe.
  state.subscribers.delete(key);
  for (const subscriber of list) {
    try {
      subscriber.onResult(key, info);
    } catch {
      // ignore
    }
  }
}

/** Drops the waiters of work that will never produce an answer. */
function forgetSubscribers(key: string): void {
  state.subscribers.delete(key);
}

function removeSubscriber(key: string, subscriber: Subscriber): void {
  const list = state.subscribers.get(key);
  if (!list) return;
  const remaining = list.filter((entry) => entry !== subscriber);
  if (remaining.length > 0) state.subscribers.set(key, remaining);
  else state.subscribers.delete(key);
}

function rememberResult(key: string, info: FormatInfo | null): void {
  state.results.delete(key);
  state.results.set(key, info);
  while (state.results.size > MAX_REMEMBERED_RESULTS) {
    const oldest = state.results.keys().next().value;
    if (oldest === undefined) break;
    state.results.delete(oldest);
  }
}

function finishItem(key: string, info: FormatInfo | null, generation: number): void {
  if (generation !== state.generation) return;
  rememberResult(key, info);
  if (info) {
    storeFormatInfo(key, info);
  }
  notifySubscribers(key, info);
}

/**
 * The user tapped another track, so this probe was cut off before it could
 * answer. Reporting `null` here would pin the row's badge to "unknown" for
 * the whole session, so the key stays probeable and nobody is notified.
 */
function abandonItem(key: string, generation: number): void {
  if (generation !== state.generation) return;
  forgetSubscribers(key);
}

async function runQueue(generation: number): Promise<void> {
  while (state.items.length > 0) {
    if (generation !== state.generation) return;
    const item = state.items.shift();
    if (!item) continue;

    const controller = new AbortController();
    state.controller = controller;
    state.currentKey = item.key;

    // No new badge probe while the playback source is resolving.
    await waitForIdlePlayback();
    if (generation !== state.generation || controller.signal.aborted) {
      abandonItem(item.key, generation);
      continue;
    }

    try {
      const res = await fetch(`/api/format?${buildFormatSearchParams(item.format, item.target)}`, {
        signal: controller.signal,
      });
      if (generation !== state.generation || controller.signal.aborted) {
        abandonItem(item.key, generation);
        continue;
      }
      if (res.status === 429) {
        // Badges are off server side. The row goes back to the front, keeps
        // its waiters and is asked again once the pause is over - it is not
        // answered "unknown" for the rest of the session.
        const pause = await readPauseMs(res);
        if (generation !== state.generation || controller.signal.aborted) {
          abandonItem(item.key, generation);
          continue;
        }
        state.pausedUntil = Date.now() + pause;
        state.items.unshift(item);
        break;
      }
      if (!res.ok) {
        finishItem(item.key, null, generation);
        continue;
      }
      const data = (await res.json()) as FormatInfo;
      if (generation !== state.generation || controller.signal.aborted) {
        abandonItem(item.key, generation);
        continue;
      }
      finishItem(item.key, data, generation);
    } catch {
      if (generation !== state.generation || controller.signal.aborted) {
        abandonItem(item.key, generation);
        continue;
      }
      finishItem(item.key, null, generation);
    } finally {
      if (generation === state.generation && state.currentKey === item.key) {
        state.currentKey = null;
      }
    }
  }
  if (generation !== state.generation) return;
  state.running = false;
  state.controller = null;
  state.currentKey = null;
  // Stopped by a pause with rows still waiting: arm the resume.
  if (state.items.length > 0 && state.pausedUntil > Date.now()) ensureRunning();
}

async function readPauseMs(res: Response): Promise<number> {
  const data = (await res.json().catch(() => null)) as { retryAfterMs?: unknown } | null;
  const named = typeof data?.retryAfterMs === "number" ? data.retryAfterMs : DEFAULT_PAUSE_MS;
  return Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, named));
}

function ensureRunning(): void {
  const wait = state.pausedUntil - Date.now();
  if (wait > 0) {
    state.resumeTimer ??= setTimeout(() => {
      state.resumeTimer = null;
      ensureRunning();
    }, wait);
    return;
  }
  if (state.running) return;
  state.running = true;
  void runQueue(state.generation);
}

/**
 * Enqueues targets. Only one fetch runs at a time. Keys answered earlier are
 * never probed again, and the returned function drops this round's waiters so
 * an unmounted list leaves no setter behind in this module.
 */
export function enqueueFormatProbes(
  targets: AudioFormatTarget[],
  format: AudioFormat,
  onResult: (key: string, info: FormatInfo | null) => void,
): () => void {
  const registered: { key: string; subscriber: Subscriber }[] = [];
  const registeredKeys = new Set<string>();
  const itemByKey = new Map(state.items.map((item) => [item.key, item]));
  const priority: QueueItem[] = [];
  const priorityKeys = new Set<string>();
  const queuedKeys = new Set(state.items.map((i) => i.key));
  if (state.currentKey) queuedKeys.add(state.currentKey);

  for (const target of targets) {
    const key = buildFormatCacheKey(format, target);

    if (state.results.has(key)) {
      const remembered = state.results.get(key)!;
      if (remembered !== null && remembered.bitrate !== null) {
        // A measured answer stays answered: replying again would only spend quota.
        queuedKeys.add(key);
        continue;
      }
      if (state.retriedKeys.has(key)) {
        // One retry per session is enough even when the value stays unknown.
        // Deliver it synchronously so the batch cannot wait forever.
        queuedKeys.add(key);
        onResult(key, remembered);
        continue;
      }
      // Unknown answers are retried once, unlike measured answers.
      state.retriedKeys.add(key);
      state.results.delete(key);
    }

    if (!registeredKeys.has(key)) {
      const subscriber: Subscriber = { onResult };
      registered.push({ key, subscriber });
      registeredKeys.add(key);
      const subscriberList = state.subscribers.get(key);
      if (subscriberList) {
        subscriberList.push(subscriber);
      } else {
        state.subscribers.set(key, [subscriber]);
      }
    }

    if (priorityKeys.has(key)) continue;
    const existing = itemByKey.get(key);
    if (existing) {
      priority.push(existing);
      priorityKeys.add(key);
      continue;
    }
    if (state.currentKey === key) {
      // The in-flight probe will answer this subscriber; it cannot be moved.
      priorityKeys.add(key);
      continue;
    }
    if (queuedKeys.has(key)) continue;
    queuedKeys.add(key);
    priority.push({ key, target, format });
    priorityKeys.add(key);
  }

  if (priority.length > 0) {
    // Move existing rows and add new ones as one block, so the visible order
    // is exactly the order the caller asked for. Moving them one by one with
    // unshift reversed the target list.
    const rest = state.items.filter((item) => !priorityKeys.has(item.key));
    state.items = [...priority, ...rest];
  }

  ensureRunning();

  return () => {
    for (const { key, subscriber } of registered) {
      removeSubscriber(key, subscriber);
    }
  };
}

/**
 * Drops rows that are still queued but no mounted list waits on any more. A
 * list that unmounted or scrolled away must not keep spending the server's
 * badge quota, nor hold the single worker while the rows now on screen wait.
 * The row in flight is already out of `items`, and a row another mounted list
 * still waits on keeps its subscriber, so neither is touched.
 */
export function dequeueUnwantedFormatProbes(): void {
  if (state.items.length === 0) return;
  state.items = state.items.filter((item) => {
    const waiters = state.subscribers.get(item.key);
    return waiters !== undefined && waiters.length > 0;
  });
}

/** Bumped whenever the queue is drained, so hooks can re-ask for their rows. */
let cancelRevision = 0;
const cancelListeners = new Set<() => void>();

/** Registers a listener called after `cancelAllFormatWork` drains the queue. */
export function subscribeFormatQueueCancel(listener: () => void): () => void {
  cancelListeners.add(listener);
  return () => {
    cancelListeners.delete(listener);
  };
}

/** Monotonic count of queue drains; a change means rows must be re-enqueued. */
export function formatQueueCancelRevision(): number {
  return cancelRevision;
}

/** Cancels the ongoing probe and drains the queue. */
export function cancelAllFormatWork(): void {
  // Invalidate the in-flight probe before touching its waiters: an old
  // continuation must not delete subscribers registered by a later enqueue.
  state.generation += 1;
  const currentKey = state.currentKey;
  state.controller?.abort();
  state.controller = null;
  state.currentKey = null;
  state.running = false;
  if (currentKey) forgetSubscribers(currentKey);
  // Drained rows never report back, so their waiters go with the items.
  for (const item of state.items) {
    forgetSubscribers(item.key);
  }
  state.items = [];
  // Waiting rows were never answered, so their lists must ask again: bump
  // the revision and let them re-enqueue their visible rows.
  cancelRevision += 1;
  for (const listener of cancelListeners) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

/**
 * Outcome this session already has for one key, `undefined` when the key was
 * never probed. Callers read it while rendering, so a result that landed
 * while nobody was waiting still shows up instead of being lost.
 */
export function readFormatQueueResult(key: string): FormatInfo | null | undefined {
  return state.results.get(key);
}

/** Pending request count in the queue (test/observe). */
export function formatQueueSize(): number {
  return state.items.length;
}

/** Resets all queue state (test). */
export function resetFormatQueue(): void {
  if (state.resumeTimer) clearTimeout(state.resumeTimer);
  state.resumeTimer = null;
  state.pausedUntil = 0;
  state.generation += 1;
  state.controller?.abort();
  state.controller = null;
  state.items = [];
  state.running = false;
  state.currentKey = null;
  state.results.clear();
  state.retriedKeys.clear();
  state.subscribers.clear();
}

/** Test/observe only: keys waiting in the queue. */
export function formatQueueKeys(): string[] {
  return state.items.map((i) => i.key);
}
