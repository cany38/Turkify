export type NativeMediaAction = "play" | "pause" | "next" | "previous" | "seek" | "like";

interface CryptoLike {
  randomUUID?: () => string;
}

interface TransferLike {
  id?: unknown;
  state?: unknown;
}

interface RemixLike {
  speed?: unknown;
  reverb?: unknown;
  bass?: unknown;
}

export type SettingsAdoptionResult =
  | { ok: true; message: null }
  | { ok: false; message: string };

let fallbackSequence = 0;

export function createPlaybackAudioContext<T>(
  AudioContextCtor: new (options?: AudioContextOptions) => T,
): T {
  return new AudioContextCtor({ latencyHint: "playback" });
}

export function createProgressId(
  cryptoLike: CryptoLike | undefined = globalThis.crypto,
  now: () => number = Date.now,
  random: () => number = Math.random,
): string {
  if (typeof cryptoLike?.randomUUID === "function") {
    try {
      return cryptoLike.randomUUID();
    } catch {
      // A broken WebView implementation must still allow a local progress id.
    }
  }

  fallbackSequence += 1;
  const entropy = Math.floor(Math.max(0, random()) * Number.MAX_SAFE_INTEGER).toString(36);
  return `fallback-${Math.max(0, Math.floor(now()))}-${entropy}-${fallbackSequence}`;
}

export function readNativeMediaAction(value: unknown): NativeMediaAction | null {
  if (!value || typeof value !== "object") return null;
  const action = (value as { action?: unknown }).action;
  return action === "play" || action === "pause" || action === "next" || action === "previous" || action === "seek" || action === "like"
    ? action
    : null;
}

export function readNativeMediaSeekSeconds(value: unknown): number | null {
  if (!value || typeof value !== "object") return null;
  const detail = value as { action?: unknown; seconds?: unknown };
  if (detail.action !== "seek" || typeof detail.seconds !== "number") return null;
  return Number.isFinite(detail.seconds) && detail.seconds >= 0 ? detail.seconds : null;
}

export function completedTransferAnnouncementKey(job: TransferLike | null | undefined): string | null {
  if (!job || job.state !== "done" || typeof job.id !== "string") return null;
  const id = job.id.trim();
  return id || null;
}

export function readSettingsAdoptionResult(value: unknown): SettingsAdoptionResult | null {
  if (!value || typeof value !== "object") return null;
  const detail = value as { ok?: unknown; message?: unknown };
  if (detail.ok === true) return { ok: true, message: null };
  if (detail.ok !== false || typeof detail.message !== "string") return null;
  const message = detail.message.trim();
  return message ? { ok: false, message: message.slice(0, 400) } : null;
}

export function shouldRestoreDirectPlayback(
  graphActive: boolean,
  remix: RemixLike,
  eq: readonly unknown[],
): boolean {
  if (!graphActive) return false;
  const reverb = typeof remix.reverb === "number" && Number.isFinite(remix.reverb) ? remix.reverb : 0;
  const bass = typeof remix.bass === "number" && Number.isFinite(remix.bass) ? remix.bass : 0;
  const neutralEq = eq.length === 8 && eq.every((value) => typeof value === "number" && Math.abs(value) < 0.001);
  return Math.abs(reverb) < 0.001 && Math.abs(bass) < 0.001 && neutralEq;
}
