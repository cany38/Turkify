import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Pulling music from the main device onto this one.
 *
 * This runs server to server: the sub device's own Turkify asks the main
 * device for its track list and writes the missing files straight into its
 * `Musics` folder. Nothing passes through a browser, so there is no memory
 * limit, no tab to keep open and no CORS in the way.
 *
 * Once a file is here, this device plays it with the main device switched
 * off - which is the whole point of the exercise.
 */

export interface RemoteTrack {
  fileName: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
}

export interface TransferJob {
  id: string;
  deviceUrl: string;
  state: "running" | "done" | "error" | "cancelled";
  total: number;
  copied: number;
  skipped: number;
  failed: number;
  currentFile: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

/** Audio only; the main device also keeps covers and bookkeeping files. */
const ALLOWED_EXT = new Set([
  ".mp3",
  ".m4a",
  ".opus",
  ".ogg",
  ".oga",
  ".webm",
  ".wav",
  ".flac",
  ".aac",
]);

const MAX_FILE_BYTES = 200 * 1024 * 1024;

/**
 * A remote file name may not escape the Musics folder or hide as a dotfile.
 * The name comes from another machine, so it is treated as untrusted input
 * even though that machine is one the user paired with.
 */
export function safeTransferName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 255) return null;
  if (trimmed.startsWith(".")) return null;
  // Reject any path structure outright rather than trying to strip it.
  if (/[\\/]/.test(trimmed) || trimmed.includes("\0")) return null;
  if (trimmed === "." || trimmed === "..") return null;
  const ext = path.extname(trimmed).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) return null;
  return trimmed;
}

/** Names already on this device, so the same track is not fetched twice. */
export async function localFileNames(musicsDir: string): Promise<Set<string>> {
  try {
    const entries = await fs.readdir(musicsDir, { withFileTypes: true });
    return new Set(
      entries.filter((e) => e.isFile()).map((e) => e.name.toLowerCase()),
    );
  } catch {
    return new Set();
  }
}

/**
 * Which of the remote tracks this device still needs.
 *
 * Comparison is by file name: the main device names a file from its title and
 * artist, so the same download lands under the same name on both machines.
 * Track ids cannot be used - they are random per machine.
 */
export function pendingTransfers(
  remote: RemoteTrack[],
  local: Set<string>,
): RemoteTrack[] {
  const seen = new Set<string>();
  const out: RemoteTrack[] = [];
  for (const track of remote) {
    const name = safeTransferName(track.fileName);
    if (!name) continue;
    const key = name.toLowerCase();
    if (local.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...track, fileName: name });
  }
  return out;
}

export interface TransferDeps {
  musicsDir: string;
  fetchImpl?: typeof fetch;
}

/** Shared registry so a transfer survives the request that started it. */
const jobGlobal = globalThis as typeof globalThis & {
  __turkifyTransferJobs?: Map<string, TransferJob>;
  __turkifyTransferAborts?: Map<string, AbortController>;
};
export const transferJobs = (jobGlobal.__turkifyTransferJobs ??= new Map<string, TransferJob>());
const transferAborts = (jobGlobal.__turkifyTransferAborts ??= new Map<string, AbortController>());

/**
 * Claims the single transfer slot, or returns null when one is already
 * running. Synchronous on purpose: the check and the claim must happen in one
 * turn of the event loop, or two requests arriving together both pass the
 * check and start copying the same files over each other.
 */
export function reserveTransfer(deviceUrl: string): string | null {
  for (const job of transferJobs.values()) {
    if (job.state === "running") return null;
  }
  const id = randomUUID();
  transferJobs.set(id, {
    id,
    deviceUrl,
    state: "running",
    total: 0,
    copied: 0,
    skipped: 0,
    failed: 0,
    currentFile: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  });
  return id;
}

/** Gives the slot back when the caller decides not to start after all. */
export function releaseTransfer(id: string, error: string | null = null): void {
  const job = transferJobs.get(id);
  if (!job) return;
  job.state = error ? "error" : "cancelled";
  job.error = error;
  job.finishedAt = Date.now();
}

export function runningTransfer(): TransferJob | null {
  for (const job of transferJobs.values()) {
    if (job.state === "running") return job;
  }
  return null;
}

export function cancelTransfer(id: string): boolean {
  const controller = transferAborts.get(id);
  if (!controller) return false;
  controller.abort();
  return true;
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { Cookie: `turkify_lan=${token}` } : {};
}

/**
 * Reads the main device's track list. Anything that is not a plain object
 * with a usable file name is dropped rather than trusted.
 */
export async function fetchRemoteTracks(
  deviceUrl: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RemoteTrack[]> {
  const response = await fetchImpl(`${deviceUrl}/api/media/list`, {
    headers: authHeaders(token),
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Ana cihaz reddetti. Cihazi eslesme adresiyle yeniden ekle."
        : `Ana cihaz listeyi vermedi (HTTP ${response.status}).`,
    );
  }
  const data: unknown = await response.json();
  if (!Array.isArray(data)) throw new Error("Ana cihaz beklenmeyen bir liste dondu.");
  const out: RemoteTrack[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const fileName = safeTransferName(record.fileName);
    if (!fileName) continue;
    out.push({
      fileName,
      title: typeof record.title === "string" ? record.title : undefined,
      artist: typeof record.artist === "string" ? record.artist : undefined,
      album: typeof record.album === "string" ? record.album : undefined,
      duration: typeof record.duration === "number" ? record.duration : undefined,
    });
  }
  return out;
}

/**
 * Copies one file down. Writes to a temporary name and renames on success, so
 * an interrupted transfer never leaves a half track that looks playable.
 */
async function copyOne(
  deviceUrl: string,
  token: string | undefined,
  track: RemoteTrack,
  deps: Required<Pick<TransferDeps, "musicsDir">> & { fetchImpl: typeof fetch },
  signal: AbortSignal,
): Promise<void> {
  const response = await deps.fetchImpl(
    `${deviceUrl}/api/media?f=${encodeURIComponent(track.fileName)}`,
    { headers: authHeaders(token), cache: "no-store", signal },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
    throw new Error("Dosya cok buyuk.");
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength === 0) throw new Error("Bos dosya.");
  if (buffer.byteLength > MAX_FILE_BYTES) throw new Error("Dosya cok buyuk.");

  await fs.mkdir(deps.musicsDir, { recursive: true });
  const target = path.join(deps.musicsDir, track.fileName);
  // Unique per attempt: a second writer on the same temporary name would
  // interleave bytes and then rename the result over the real file.
  const temporary = `${target}.part-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, buffer);
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Starts a transfer and returns its job straight away; the copying continues
 * in the background and the caller polls for progress.
 */
export function startTransfer(
  id: string,
  deviceUrl: string,
  token: string | undefined,
  deps: TransferDeps,
): TransferJob {
  const fetchImpl = deps.fetchImpl ?? fetch;
  // The slot was claimed by `reserveTransfer`; adopt that record so the job
  // the caller already saw keeps its identity.
  const job: TransferJob = transferJobs.get(id) ?? {
    id,
    deviceUrl,
    state: "running",
    total: 0,
    copied: 0,
    skipped: 0,
    failed: 0,
    currentFile: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  job.state = "running";
  job.deviceUrl = deviceUrl;
  transferJobs.set(id, job);
  const controller = new AbortController();
  transferAborts.set(id, controller);

  void (async () => {
    try {
      const remote = await fetchRemoteTracks(deviceUrl, token, fetchImpl, controller.signal);
      const local = await localFileNames(deps.musicsDir);
      const pending = pendingTransfers(remote, local);
      job.skipped = remote.length - pending.length;
      job.total = pending.length;
      for (const track of pending) {
        if (controller.signal.aborted) {
          job.state = "cancelled";
          break;
        }
        job.currentFile = track.title ?? track.fileName;
        try {
          await copyOne(deviceUrl, token, track, { musicsDir: deps.musicsDir, fetchImpl }, controller.signal);
          job.copied += 1;
        } catch (error) {
          if (controller.signal.aborted) {
            job.state = "cancelled";
            break;
          }
          // One bad track must not end the whole transfer.
          job.failed += 1;
          void error;
        }
      }
      if (job.state === "running") job.state = "done";
    } catch (error) {
      job.state = controller.signal.aborted ? "cancelled" : "error";
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      job.currentFile = null;
      job.finishedAt = Date.now();
      transferAborts.delete(id);
    }
  })();

  return job;
}
