package com.cany38.turkify;

/**
 * Process-wide provider gate. Codec retries/migrations are allowed to pass
 * before waiting normal downloads, while the active provider call is never
 * interrupted.
 */
final class TurkifyDownloadGate {
    private static final Object LOCK = new Object();
    private static final long GAP_MS = 5_000L;
    private static final long ENFORCEMENT_COOLDOWN_MS = 60_000L;
    private static final java.util.ArrayList<Waiter> WAITING = new java.util.ArrayList<>();
    private static final java.util.HashSet<String> RESERVED_EXTERNAL_IDS = new java.util.HashSet<>();
    private static boolean active;
    private static long lastFinishedAt;
    private static long pausedUntil;

    private TurkifyDownloadGate() {}

    static Lease acquire(boolean codec) throws InterruptedException {
        return acquire(codec, false);
    }

    static Lease acquire(boolean codec, boolean fromCache) throws InterruptedException {
        Waiter waiter = new Waiter(codec);
        synchronized (LOCK) {
            WAITING.add(waiter);
            try {
                for (;;) {
                    long now = android.os.SystemClock.elapsedRealtime();
                    long gapReadyAt = fromCache || lastFinishedAt == 0L ? 0L : lastFinishedAt + GAP_MS;
                    long readyAt = Math.max(gapReadyAt, pausedUntil);
                    if (!active && now >= readyAt && isNext(waiter)) {
                        WAITING.remove(waiter);
                        active = true;
                        return new Lease();
                    }
                    long waitMs = active ? 0L : Math.max(0L, readyAt - now);
                    if (waitMs > 0L) LOCK.wait(waitMs);
                    else LOCK.wait();
                }
            } catch (InterruptedException error) {
                WAITING.remove(waiter);
                LOCK.notifyAll();
                throw error;
            }
        }
    }

    static void pauseForEnforcement() {
        synchronized (LOCK) {
            pausedUntil = Math.max(
                    pausedUntil,
                    android.os.SystemClock.elapsedRealtime() + ENFORCEMENT_COOLDOWN_MS
            );
            LOCK.notifyAll();
        }
    }

    static ExternalIdLease reserveExternalId(String externalId) {
        String value = externalId == null ? "" : externalId.trim();
        if (value.isEmpty()) return null;
        synchronized (LOCK) {
            if (!RESERVED_EXTERNAL_IDS.add(value)) return null;
            return new ExternalIdLease(value);
        }
    }

    private static boolean isNext(Waiter candidate) {
        for (Waiter waiting : WAITING) {
            if (waiting.codec) return waiting == candidate;
        }
        return !WAITING.isEmpty() && WAITING.get(0) == candidate;
    }

    private static void release() {
        synchronized (LOCK) {
            active = false;
            lastFinishedAt = android.os.SystemClock.elapsedRealtime();
            LOCK.notifyAll();
        }
    }

    private static final class Waiter {
        final boolean codec;

        Waiter(boolean codec) {
            this.codec = codec;
        }
    }

    static final class Lease implements AutoCloseable {
        private boolean released;

        @Override
        public void close() {
            if (released) return;
            released = true;
            release();
        }
    }

    static final class ExternalIdLease implements AutoCloseable {
        private final String externalId;
        private boolean released;

        private ExternalIdLease(String externalId) {
            this.externalId = externalId;
        }

        @Override
        public void close() {
            synchronized (LOCK) {
                if (released) return;
                released = true;
                RESERVED_EXTERNAL_IDS.remove(externalId);
            }
        }
    }
}
