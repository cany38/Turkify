"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";

const MAX_CONCURRENT_COVERS = 5;
export const COVER_TIMEOUT_MS = 2_000;
export const COVER_RETRY_DELAY_MS = 500;
export const COVER_MAX_ATTEMPTS = 2;
const MAX_RESOLVED_COVERS = 500;
// Only the first covers to enter the viewport are LCP candidates; the rest are
// fetched at low priority so they never compete with the audio stream.
const PRIORITY_COVER_BUDGET = 5;

interface CoverJob {
  cancelled: boolean;
  key: string;
  priority: boolean;
  urls: string[];
  onReady: (url: string) => void;
}

const pendingJobs: CoverJob[] = [];
const resolvedCovers = new Map<string, string>();
let activeJobs = 0;
let prioritizedCovers = 0;
// Mounted covers; the budget resets once the last one unmounts so a newly
// opened page gets its own LCP candidates.
const mountedCovers = new Set<Element>();

function claimPrioritySlot(): boolean {
  if (prioritizedCovers >= PRIORITY_COVER_BUDGET) return false;
  prioritizedCovers += 1;
  return true;
}

// One observer for every cover on the page, like the result lists use.
const visibilityCallbacks = new WeakMap<Element, (priority: boolean) => void>();
let sharedObserver: IntersectionObserver | null = null;

function getSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  sharedObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const callback = visibilityCallbacks.get(entry.target);
        if (callback) callback(claimPrioritySlot());
      }
    },
    { rootMargin: "160px 0px" },
  );
  return sharedObserver;
}

function rememberCover(key: string, url: string): void {
  resolvedCovers.delete(key);
  resolvedCovers.set(key, url);
  while (resolvedCovers.size > MAX_RESOLVED_COVERS) {
    const oldest = resolvedCovers.keys().next();
    if (oldest.done) break;
    resolvedCovers.delete(oldest.value);
  }
}

export function coverRetryUrl(url: string): string {
  if (/^(data|blob):/i.test(url)) return url;
  const hashIndex = url.indexOf("#");
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  if (base.length === 0) return url;
  return `${base}${base.includes("?") ? "&" : "?"}turkifyCoverRetry=1${hash}`;
}

export function preloadCover(url: string, priority: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    let attempt = 0;
    let settled = false;
    let timeoutId: number | null = null;
    let retryId: number | null = null;
    let image: HTMLImageElement | null = null;

    const clearAttempt = (abortImage: boolean) => {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (image) {
        image.onload = null;
        image.onerror = null;
        if (abortImage) image.src = "";
      }
    };

    const finish = (ok: boolean) => {
      if (settled) return;
      if (!ok && attempt + 1 < COVER_MAX_ATTEMPTS) {
        attempt += 1;
        clearAttempt(true);
        retryId = window.setTimeout(() => start(attempt), COVER_RETRY_DELAY_MS);
        return;
      }
      settled = true;
      clearAttempt(!ok);
      if (retryId !== null) {
        window.clearTimeout(retryId);
        retryId = null;
      }
      resolve(ok);
    };

    const start = (nextAttempt: number) => {
      attempt = nextAttempt;
      retryId = null;
      clearAttempt(false);
      const nextImage = new window.Image();
      image = nextImage;
      nextImage.decoding = "async";
      // The first covers in the viewport are what the eye sees first, so they
      // jump the connection queue; everything else stays low and never makes the
      // audio stream wait.
      nextImage.fetchPriority = priority ? "high" : "low";
      nextImage.onload = () => finish(true);
      nextImage.onerror = () => finish(false);
      timeoutId = window.setTimeout(() => finish(false), COVER_TIMEOUT_MS);
      nextImage.src = attempt === 0 ? url : coverRetryUrl(url);
    };

    start(0);
  });
}

function pumpCoverQueue(): void {
  while (activeJobs < MAX_CONCURRENT_COVERS && pendingJobs.length > 0) {
    // Freshly visible rows jump ahead of old queues during a fast scroll.
    const job = pendingJobs.pop();
    if (!job || job.cancelled) continue;
    activeJobs += 1;
    void (async () => {
      for (const url of job.urls) {
        if (job.cancelled) return;
        if (await preloadCover(url, job.priority)) {
          rememberCover(job.key, url);
          if (!job.cancelled) job.onReady(url);
          return;
        }
      }
    })().finally(() => {
      activeJobs -= 1;
      pumpCoverQueue();
    });
  }
}

function enqueueCover(
  primary: string,
  fallback: string | undefined,
  priority: boolean,
  onReady: (url: string) => void,
): () => void {
  const urls = Array.from(new Set([primary, fallback].filter((url): url is string => Boolean(url))));
  const key = urls.join("\n");
  const cached = resolvedCovers.get(key);
  if (cached) {
    const timer = window.setTimeout(() => onReady(cached), 0);
    return () => window.clearTimeout(timer);
  }
  const job: CoverJob = { cancelled: false, key, priority, urls, onReady };
  pendingJobs.push(job);
  pumpCoverQueue();
  return () => {
    job.cancelled = true;
    // Drop it from the queue too: a cancelled job left in the array piles up
    // behind the newer ones a fast scroll keeps adding.
    const index = pendingJobs.indexOf(job);
    if (index >= 0) pendingJobs.splice(index, 1);
  };
}

interface TrackCoverProps {
  src: string;
  fallbackSrc?: string;
  className: string;
}

/**
 * Throttles cover requests. Only the first covers to enter the viewport are LCP
 * candidates and load eagerly at high priority; the rest load lazily at low
 * priority, so audio requests never wait in the browser connection queue.
 */
export function TrackCover({ src, fallbackSrc, className }: TrackCoverProps) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [priority, setPriority] = useState(false);
  const coverKey = `${src}\n${fallbackSrc ?? ""}`;
  const [ready, setReady] = useState<{ key: string; src: string } | null>(null);
  const readySrc = ready?.key === coverKey ? ready.src : null;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const observer = getSharedObserver();
    if (!observer) {
      const isPriority = claimPrioritySlot();
      const timer = window.setTimeout(() => {
        setPriority(isPriority);
        setVisible(true);
      }, 0);
      return () => window.clearTimeout(timer);
    }
    mountedCovers.add(host);
    const onVisible = (isPriority: boolean) => {
      visibilityCallbacks.delete(host);
      observer.unobserve(host);
      setPriority(isPriority);
      setVisible(true);
    };
    visibilityCallbacks.set(host, onVisible);
    observer.observe(host);
    return () => {
      visibilityCallbacks.delete(host);
      observer.unobserve(host);
      mountedCovers.delete(host);
      if (mountedCovers.size === 0) prioritizedCovers = 0;
    };
  }, []);

  useEffect(() => {
    if (!visible || !src) return;
    return enqueueCover(src, fallbackSrc, priority, (url) =>
      setReady({ key: coverKey, src: url }),
    );
  }, [coverKey, fallbackSrc, priority, src, visible]);

  return (
    <span ref={hostRef} aria-hidden="true" className={`block bg-[#242424] ${className}`}>
      {readySrc ? (
        <Image
          src={readySrc}
          alt=""
          aria-hidden="true"
          width={48}
          height={48}
          loading={priority ? "eager" : "lazy"}
          fetchPriority={priority ? "high" : "low"}
          unoptimized
          onError={() => {
            if (fallbackSrc && readySrc !== fallbackSrc) {
              setReady({ key: coverKey, src: fallbackSrc });
            }
          }}
          className="h-full w-full rounded object-cover"
        />
      ) : null}
    </span>
  );
}
