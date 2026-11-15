"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";

const MAX_CONCURRENT_COVERS = 5;
const COVER_TIMEOUT_MS = 2_000;
const MAX_RESOLVED_COVERS = 500;

interface CoverJob {
  cancelled: boolean;
  key: string;
  urls: string[];
  onReady: (url: string) => void;
}

const pendingJobs: CoverJob[] = [];
const resolvedCovers = new Map<string, string>();
let activeJobs = 0;

// One observer for every cover on the page, like the result lists use.
const visibilityCallbacks = new WeakMap<Element, () => void>();
let sharedObserver: IntersectionObserver | null = null;

function getSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  sharedObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const callback = visibilityCallbacks.get(entry.target);
        if (callback) callback();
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

function preloadCover(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const image = new window.Image();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      if (!ok) image.src = "";
      resolve(ok);
    };
    const timer = window.setTimeout(() => finish(false), COVER_TIMEOUT_MS);
    image.decoding = "async";
    // Visible covers are what the eye sees first, so they are not pushed to
    // the back of the connection queue behind the audio stream.
    image.fetchPriority = "high";
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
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
        if (await preloadCover(url)) {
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
  onReady: (url: string) => void,
): () => void {
  const urls = Array.from(new Set([primary, fallback].filter((url): url is string => Boolean(url))));
  const key = urls.join("\n");
  const cached = resolvedCovers.get(key);
  if (cached) {
    const timer = window.setTimeout(() => onReady(cached), 0);
    return () => window.clearTimeout(timer);
  }
  const job: CoverJob = { cancelled: false, key, urls, onReady };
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

/** Throttles cover requests; audio requests never wait in the browser connection queue. */
export function TrackCover({ src, fallbackSrc, className }: TrackCoverProps) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(false);
  const coverKey = `${src}\n${fallbackSrc ?? ""}`;
  const [ready, setReady] = useState<{ key: string; src: string } | null>(null);
  const readySrc = ready?.key === coverKey ? ready.src : null;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const observer = getSharedObserver();
    if (!observer) {
      const timer = window.setTimeout(() => setVisible(true), 0);
      return () => window.clearTimeout(timer);
    }
    const onVisible = () => {
      visibilityCallbacks.delete(host);
      observer.unobserve(host);
      setVisible(true);
    };
    visibilityCallbacks.set(host, onVisible);
    observer.observe(host);
    return () => {
      visibilityCallbacks.delete(host);
      observer.unobserve(host);
    };
  }, []);

  useEffect(() => {
    if (!visible || !src) return;
    return enqueueCover(src, fallbackSrc, (url) => setReady({ key: coverKey, src: url }));
  }, [coverKey, fallbackSrc, src, visible]);

  return (
    <span ref={hostRef} aria-hidden="true" className={`block bg-[#242424] ${className}`}>
      {readySrc ? (
        <Image
          src={readySrc}
          alt=""
          aria-hidden="true"
          width={48}
          height={48}
          loading="eager"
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
