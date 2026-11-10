/**
 * Signal for the backup-key notice.
 *
 * The keyless YouTube road (InnerTube) is the primary one; the key stored in
 * Settings is only dialled when that road throws or comes back empty. Both
 * search flows report that fallback here, so a single notice can say so
 * without a callback threaded through every component in between.
 */

let used = false;
const listeners = new Set<() => void>();

/** Records whether the last YouTube call had to fall back to the stored key. */
export function reportBackupKey(usedBackupKey: boolean): void {
  if (used === usedBackupKey) return;
  used = usedBackupKey;
  for (const listener of listeners) listener();
}

export function dismissBackupKeyNotice(): void {
  reportBackupKey(false);
}

export function subscribeBackupKey(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function backupKeyUsed(): boolean {
  return used;
}