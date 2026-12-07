export type DownloadPriority = "normal" | "codec";

export interface DownloadQueueTask<T = unknown> {
  id: string;
  priority: DownloadPriority;
  batchId?: string;
  run: (signal: AbortSignal) => Promise<T>;
  onTaskStart?: () => void;
  onTaskSettled?: (result: T | undefined, error?: unknown) => void;
}

export interface DownloadQueueBatch<T = unknown> {
  id: string;
  priority: DownloadPriority;
  tasks: Array<Omit<DownloadQueueTask<T>, "priority" | "batchId">>;
  onTaskStart?: (id: string) => void;
  onTaskSettled?: (id: string, result: T | undefined, error?: unknown) => void;
}

interface QueueEntry<T> extends DownloadQueueTask<T> {
  controller: AbortController;
  cancelled: boolean;
  resolve: (value: T | undefined) => void;
  reject: (error: unknown) => void;
  onTaskStart?: () => void;
  onTaskSettled?: (result: T | undefined, error?: unknown) => void;
}

export interface DownloadQueueOptions {
  gapMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

const defaultSleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * In-process media queue. It serializes provider work without persisting any
 * queue metadata, and gives codec retries priority over not-yet-started normal work.
 */
export class DownloadQueue {
  private readonly gapMs: number;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly pending: Array<QueueEntry<unknown>> = [];
  private active: QueueEntry<unknown> | null = null;
  private pumping = false;
  private lastFinishedAt: number | null = null;
  private paused = false;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private stopBatches = new Set<string>();

  constructor(options: DownloadQueueOptions = {}) {
    this.gapMs = options.gapMs ?? 5_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  enqueue<T>(task: DownloadQueueTask<T>): Promise<T | undefined> {
    if (this.hasId(task.id)) return Promise.resolve(undefined);

    let resolvePromise!: (value: T | undefined) => void;
    let rejectPromise!: (error: unknown) => void;
    const promise = new Promise<T | undefined>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const entry: QueueEntry<T> = {
      ...task,
      controller: new AbortController(),
      cancelled: false,
      resolve: resolvePromise,
      reject: rejectPromise,
    };
    this.pending.push(entry as QueueEntry<unknown>);
    this.pump();
    return promise;
  }

  enqueueBatch<T>(batch: DownloadQueueBatch<T>): Promise<Array<T | undefined>> {
    this.stopBatches.delete(batch.id);
    const promises = batch.tasks.map((task) => {
      const id = task.id;
      return this.enqueue<T>({
        ...task,
        id,
        priority: batch.priority,
        batchId: batch.id,
        onTaskStart: () => batch.onTaskStart?.(id),
        onTaskSettled: (result, error) => batch.onTaskSettled?.(id, result, error),
      });
    });
    return Promise.all(promises);
  }

  cancel(id: string): void {
    const queuedIndex = this.pending.findIndex((entry) => entry.id === id);
    if (queuedIndex >= 0) {
      const [entry] = this.pending.splice(queuedIndex, 1);
      if (entry) this.finishCancelled(entry);
      return;
    }
    if (this.active?.id === id) {
      this.active.cancelled = true;
      this.active.controller.abort();
    }
  }

  stopBatch(batchId: string): void {
    this.stopBatches.add(batchId);
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      const entry = this.pending[index];
      if (entry?.batchId !== batchId) continue;
      this.pending.splice(index, 1);
      this.finishCancelled(entry);
    }
    if (this.active?.batchId !== batchId) this.stopBatches.delete(batchId);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
    this.paused = false;
    this.pump();
  }

  pauseFor(milliseconds: number): void {
    this.pause();
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      this.resume();
    }, Math.max(0, milliseconds));
  }

  private hasId(id: string): boolean {
    return this.active?.id === id || this.pending.some((entry) => entry.id === id);
  }

  /** True while the id is queued or running; a second hook must not claim it. */
  has(id: string): boolean {
    return this.hasId(id);
  }

  private pickNext(): QueueEntry<unknown> | undefined {
    const codecIndex = this.pending.findIndex((entry) => entry.priority === "codec");
    const index = codecIndex >= 0 ? codecIndex : 0;
    return this.pending.splice(index, 1)[0];
  }

  private async waitForGap(): Promise<void> {
    if (this.lastFinishedAt === null) return;
    const remaining = this.gapMs - (this.now() - this.lastFinishedAt);
    if (remaining > 0) await this.sleep(remaining);
  }

  private pump(): void {
    if (this.pumping || this.active || this.paused || this.pending.length === 0) return;
    this.pumping = true;
    void this.runNext().finally(() => {
      this.pumping = false;
      this.pump();
    });
  }

  private async runNext(): Promise<void> {
    if (this.lastFinishedAt !== null) {
      await this.waitForGap();
      if (this.paused) return;
    }
    const entry = this.pickNext();
    if (!entry) return;
    this.active = entry;
    try {
      if (entry.cancelled || (entry.batchId && this.stopBatches.has(entry.batchId))) {
        this.finishCancelled(entry);
        return;
      }
      entry.onTaskStart?.();
      const result = await entry.run(entry.controller.signal);
      try {
        entry.onTaskSettled?.(result);
      } catch {
        // A consumer callback must never leave the queue promise pending.
      }
      entry.resolve(result);
    } catch (error) {
      const cancelled = entry.cancelled || entry.controller.signal.aborted;
      try {
        // A cancelled task is not a failure: the bulk summary asks
        // isCancelled() and must not count the aborted run as failed.
        entry.onTaskSettled?.(undefined, cancelled ? undefined : error);
      } catch {
        // The original failure still settles the caller below.
      }
      if (cancelled) entry.resolve(undefined);
      else entry.reject(error);
    } finally {
      this.lastFinishedAt = this.now();
      if (entry.batchId) this.stopBatches.delete(entry.batchId);
      this.active = null;
    }
  }

  private finishCancelled(entry: QueueEntry<unknown>): void {
    entry.cancelled = true;
    entry.controller.abort();
    try {
      entry.onTaskSettled?.(undefined);
    } catch {
      // Cancelling still resolves the queue entry.
    }
    entry.resolve(undefined);
  }
}

export const mediaDownloadQueue = new DownloadQueue();
