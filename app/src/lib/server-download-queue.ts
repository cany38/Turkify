export type ServerDownloadPriority = "normal" | "codec";

export const YOUTUBE_ENFORCEMENT_CODE = "YOUTUBE_ENFORCEMENT";

export class YoutubeEnforcementError extends Error {
  readonly code = YOUTUBE_ENFORCEMENT_CODE;

  constructor() {
    super("YouTube geçici olarak doğrulama istiyor.");
    this.name = "YoutubeEnforcementError";
  }
}

export function isYoutubeEnforcementError(error: unknown): boolean {
  return error instanceof YoutubeEnforcementError ||
    (typeof error === "object" && error !== null &&
      "code" in error && error.code === YOUTUBE_ENFORCEMENT_CODE);
}

export interface ServerDownloadQueueOptions {
  gapMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

interface WaitingSlot {
  priority: ServerDownloadPriority;
  signal?: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
}

const sleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/** Process-local provider gate for every server-side media path. */
export class DownloadServerQueue {
  private readonly gapMs: number;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly pending: WaitingSlot[] = [];
  private active = false;
  private paused = false;
  private pumping = false;
  private lastFinishedAt: number | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: ServerDownloadQueueOptions = {}) {
    this.gapMs = options.gapMs ?? 5_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleep;
  }

  acquire(priority: ServerDownloadPriority = "normal", signal?: AbortSignal): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Download cancelled", "AbortError"));
        return;
      }
      const slot: WaitingSlot = { priority, signal, resolve, reject };
      this.pending.push(slot);
      // A cancel while waiting leaves the line at once; it used to wait for
      // its turn first, holding the request open all that time.
      signal?.addEventListener("abort", () => {
        const index = this.pending.indexOf(slot);
        if (index < 0) return;
        this.pending.splice(index, 1);
        reject(new DOMException("Download cancelled", "AbortError"));
      }, { once: true });
      this.pump();
    });
  }

  async run<T>(
    priority: ServerDownloadPriority,
    action: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const release = await this.acquire(priority, signal);
    try {
      return await action();
    } finally {
      release();
    }
  }

  pauseFor(milliseconds: number): void {
    this.paused = true;
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      this.paused = false;
      this.pump();
    }, Math.max(0, milliseconds));
  }

  private pickNext(): WaitingSlot | undefined {
    const codecIndex = this.pending.findIndex((entry) => entry.priority === "codec");
    return this.pending.splice(codecIndex >= 0 ? codecIndex : 0, 1)[0];
  }

  private async waitForGap(): Promise<void> {
    if (this.lastFinishedAt === null) return;
    const remaining = this.gapMs - (this.now() - this.lastFinishedAt);
    if (remaining <= 0) return;
    await this.sleep(remaining);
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
    const slot = this.pickNext();
    if (!slot) return;
    this.active = true;
    try {
      if (slot.signal?.aborted) throw new DOMException("Download cancelled", "AbortError");
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.active = false;
        this.lastFinishedAt = this.now();
        this.pump();
      };
      if (slot.signal) {
        slot.signal.addEventListener("abort", () => release(), { once: true });
      }
      slot.resolve(release);
      return;
    } catch (error) {
      slot.reject(error);
      this.active = false;
      this.pump();
    }
  }
}

const globalQueue = globalThis as typeof globalThis & { __turkifyServerDownloadQueue?: DownloadServerQueue };
export const serverDownloadQueue = globalQueue.__turkifyServerDownloadQueue ??= new DownloadServerQueue();

export function acquireServerDownloadSlot(
  priority: ServerDownloadPriority,
  signal?: AbortSignal,
): Promise<() => void> {
  return serverDownloadQueue.acquire(priority, signal);
}

export function runWithServerDownloadSlot<T>(
  priority: ServerDownloadPriority,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return serverDownloadQueue.run(priority, action, signal);
}

export function isYoutubeEnforcementSignal(output: string): boolean {
  const lower = output.toLowerCase();
  // A bare "429" also shows up in progress lines ("429.0KiB/s", "429 bytes",
  // "duration: 429"); only an HTTP/status/error context is a real rate-limit
  // signal, the same bound the bot check uses in youtube-cooldown.
  // Progress and "[download] Destination: ..." lines can also contain a
  // user's title ("Rate Limit.m4a"); keep the text markers inside error,
  // warning, HTTP, or extractor lines so a file name is never a bot wall.
  const context = lower
    .split(/\r?\n/)
    .filter(
      (line) =>
        /^\s*(?:error|warning)\s*:/.test(line) ||
        /https?:|status(?:\s+code)?|\[youtube\]/.test(line),
    )
    .join("\n");
  return /(?:http(?:\s+error)?|status(?:\s+code)?|code|error|returned)\s*:?\s*429\b/.test(context) ||
    /http\s+error\s+403/.test(context) ||
    /sign in to confirm|not a bot|too many requests|rate limit/.test(context);
}
