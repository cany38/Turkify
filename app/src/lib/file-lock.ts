import fs from "node:fs/promises";
import path from "node:path";

export type FileLockOwner = "node" | "rust";

export interface FileLock {
  path: string;
  pid: number;
  owner: FileLockOwner;
  acquiredAt: number;
}

const STALE_AFTER_MS = 30_000;
const RETRY_DELAY_MS = 25;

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

function lockIsStale(record: FileLock): boolean {
  return !processIsAlive(record.pid) || Date.now() - record.acquiredAt > STALE_AFTER_MS;
}

async function reclaimStaleLock(lockPath: string): Promise<boolean> {
  let observed: Buffer;
  try {
    observed = await fs.readFile(lockPath);
  } catch {
    return false;
  }
  let stale = false;
  try {
    stale = lockIsStale(JSON.parse(observed.toString("utf8")) as FileLock);
  } catch {
    try {
      stale = Date.now() - (await fs.stat(lockPath)).mtimeMs > STALE_AFTER_MS;
    } catch {
      return false;
    }
  }
  if (!stale) return false;
  try {
    const current = await fs.readFile(lockPath);
    if (!current.equals(observed)) return false;
    await fs.unlink(lockPath);
    return true;
  } catch (error) {
    return errorCode(error) === "ENOENT";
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
      acquired = { path: lockPath, pid: process.pid, owner, acquiredAt: Date.now() };
      try {
        await handle.writeFile(JSON.stringify({
          pid: acquired.pid,
          owner: acquired.owner,
          acquiredAt: acquired.acquiredAt,
        }), "utf8");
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
      throw error;
    }
  }
}

export async function releaseFileLock(lock: FileLock): Promise<void> {
  let record: FileLock;
  try {
    record = JSON.parse(await fs.readFile(lock.path, "utf8")) as FileLock;
  } catch {
    return;
  }
  if (record.pid !== lock.pid || record.owner !== lock.owner || record.acquiredAt !== lock.acquiredAt) return;
  try {
    await fs.unlink(lock.path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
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
