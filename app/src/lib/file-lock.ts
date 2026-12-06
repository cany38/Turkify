import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export type FileLockOwner = "node" | "rust";

export interface FileLock {
  path: string;
  pid: number;
  owner: FileLockOwner;
  acquiredAt: number;
  token: string;
  processStart: number;
}

interface LockRecord {
  pid: number;
  owner: FileLockOwner;
  acquiredAt: number;
  token?: string;
  processStart?: number;
}

const STALE_AFTER_MS = 30_000;
const RETRY_DELAY_MS = 25;
const PROCESS_START = Math.floor(Date.now() - process.uptime() * 1000);

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9-]{16,80}$/.test(value);
}

function recordToken(record: LockRecord): string | undefined {
  return validToken(record.token) ? record.token : undefined;
}

function sameOwner(record: LockRecord, lock: Pick<FileLock, "pid" | "owner" | "acquiredAt" | "token">): boolean {
  return (
    record.pid === lock.pid &&
    record.owner === lock.owner &&
    record.acquiredAt === lock.acquiredAt &&
    recordToken(record) === lock.token
  );
}

/**
 * A valid record is owned by a live process, not by a timestamp. The age check
 * only applies to legacy/corrupt records where liveness cannot be established.
 * This is what keeps a paused but live owner from losing its lock after 30s.
 */
function lockIsStale(record: LockRecord): boolean {
  if (!processIsAlive(record.pid)) return true;
  if (record.pid === process.pid && record.processStart !== undefined) {
    return record.processStart !== PROCESS_START;
  }
  return false;
}

function claimPathFor(lockPath: string, key: string): string {
  const safe = key.replace(/[^A-Za-z0-9-]/g, "").slice(0, 80);
  return `${lockPath}.reclaim-${safe || "legacy"}`;
}

function observedKey(observed: Buffer, record: LockRecord | null): string {
  const token = record ? recordToken(record) : undefined;
  if (token) return token;
  return createHash("sha256").update(observed).digest("hex").slice(0, 40);
}

async function readRecord(lockPath: string): Promise<{ raw: Buffer; record: LockRecord | null } | null> {
  let raw: Buffer;
  try {
    raw = await fs.readFile(lockPath);
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as Partial<LockRecord>;
    if (
      typeof parsed.pid === "number" &&
      (parsed.owner === "node" || parsed.owner === "rust") &&
      typeof parsed.acquiredAt === "number"
    ) {
      return {
        raw,
        record: {
          pid: parsed.pid,
          owner: parsed.owner,
          acquiredAt: parsed.acquiredAt,
          ...(validToken(parsed.token) ? { token: parsed.token } : {}),
          ...(typeof parsed.processStart === "number" ? { processStart: parsed.processStart } : {}),
        },
      };
    }
  } catch {
    // A partially written or corrupt lock has no owner identity.
  }
  return { raw, record: null };
}

/**
 * A generation claim serializes reclaim/release for one exact lock record.
 * Claim files are keyed by the owner token, so a paused reclaimer can never
 * take a claim on a newer lock generation and unlink it by mistake.
 */
async function acquireClaim(lockPath: string, key: string): Promise<string | null> {
  const claimPath = claimPathFor(lockPath, key);
  try {
    const handle = await fs.open(claimPath, "wx");
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, owner: "node", acquiredAt: Date.now(), token: randomUUID() }),
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    return claimPath;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return null;
    await fs.unlink(claimPath).catch(() => undefined);
    throw error;
  }
}

async function releaseClaim(claimPath: string | null): Promise<void> {
  if (!claimPath) return;
  await fs.unlink(claimPath).catch(() => undefined);
}

async function reclaimStaleLock(lockPath: string): Promise<boolean> {
  const observed = await readRecord(lockPath);
  if (!observed) return false;

  let stale = false;
  if (observed.record) {
    stale = lockIsStale(observed.record);
  } else {
    try {
      stale = Date.now() - (await fs.stat(lockPath)).mtimeMs > STALE_AFTER_MS;
    } catch {
      return false;
    }
  }
  if (!stale) return false;

  const claim = await acquireClaim(lockPath, observedKey(observed.raw, observed.record));
  if (!claim) return false;
  try {
    const current = await fs.readFile(lockPath).catch(() => null);
    if (!current || !current.equals(observed.raw)) return false;
    await fs.unlink(lockPath);
    return true;
  } catch (error) {
    return errorCode(error) === "ENOENT";
  } finally {
    await releaseClaim(claim);
  }
}

export async function acquireFileLock(
  target: string,
  owner: FileLockOwner,
  timeoutMs = 10_000,
): Promise<FileLock> {
  const lockPath = `${target}.lock`;
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const started = Date.now();
  for (;;) {
    let created = false;
    let acquired: FileLock | undefined;
    try {
      const handle = await fs.open(lockPath, "wx");
      created = true;
      acquired = {
        path: lockPath,
        pid: process.pid,
        owner,
        acquiredAt: Date.now(),
        token: randomUUID(),
        processStart: PROCESS_START,
      };
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: acquired.pid,
            owner: acquired.owner,
            acquiredAt: acquired.acquiredAt,
            token: acquired.token,
            processStart: acquired.processStart,
          }),
          "utf8",
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
      return acquired;
    } catch (error) {
      const code = errorCode(error);
      if (!created && (code === "EEXIST" || code === "EACCES" || code === "EPERM")) {
        if (await reclaimStaleLock(lockPath)) continue;
        if (Date.now() - started >= timeoutMs) {
          const timeout = new Error(`Dosya kilidi alinamadi: ${lockPath}`) as NodeJS.ErrnoException;
          timeout.code = "FILE_LOCK_TIMEOUT";
          throw timeout;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }
      if (acquired) await releaseFileLock(acquired).catch(() => undefined);
      if (created) await fs.unlink(lockPath).catch(() => undefined);
      throw error;
    }
  }
}

export async function releaseFileLock(lock: FileLock): Promise<void> {
  const observed = await readRecord(lock.path);
  if (!observed?.record || !sameOwner(observed.record, lock)) return;

  const claim = await acquireClaim(lock.path, lock.token);
  if (!claim) return;
  try {
    const current = await fs.readFile(lock.path).catch(() => null);
    if (!current || !current.equals(observed.raw)) return;
    await fs.unlink(lock.path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  } finally {
    await releaseClaim(claim);
  }
}

export async function withFileLock<T>(
  target: string,
  owner: FileLockOwner,
  run: () => Promise<T>,
): Promise<T> {
  const lock = await acquireFileLock(target, owner);
  try {
    return await run();
  } finally {
    await releaseFileLock(lock);
  }
}