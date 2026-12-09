"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "./locale-provider";
import { WrappedSlide } from "./wrapped-slides";
import { CloseIcon } from "./icons";
import type { ListeningHistory } from "../lib/listening-history";
import {
  collectWrappedCandidates,
  computeWrappedStats,
  loadWrappedYearly,
  readPreviousWrappedAge,
  saveWrappedAge as persistWrappedAge,
  type WrappedSourceTrack,
} from "../lib/wrapped";
import {
  enrichWrappedMeta,
  freshMetaEntries,
  loadMetaCache,
  saveMetaCache,
  wrappedMetaKey,
  type WrappedMeta,
} from "../lib/wrapped-meta";
import {
  buildWrappedAudioSlots,
  releasePrimedAudio,
  WrappedAudioEngine,
  type WrappedAudioState,
} from "../lib/wrapped-audio";
import { saveWrappedCard, type WrappedCardSlide } from "../lib/wrapped-canvas";
import { audioTwinGiftTrack, buildAudioTwinRequest, fetchAudioTwin, type AudioTwinResult } from "../lib/wrapped-audio-twin";

const BASE_SLIDE_COUNT = 6;
const SLIDE_MS = 7_500;

declare global {
  interface Window {
    __turkifyBack?: () => boolean;
  }
}

interface WrappedStoryProps {
  year: number;
  tracks: WrappedSourceTrack[];
  history: ListeningHistory;
  onClose: () => void;
}

function AudioIcon({ muted, blocked = false }: { muted: boolean; blocked?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" className="h-5 w-5" aria-hidden="true">
      {blocked ? (
        <path d="m9 6 8 6-8 6V6Z" />
      ) : (
        <>
          <path d="M4 9v6h4l5 4V5L8 9H4Z" />
          {muted ? <path d="m17 9 5 6M22 9l-5 6" /> : <path d="M16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12" />}
        </>
      )}
    </svg>
  );
}

function ArrowIcon({ left = false }: { left?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5" aria-hidden="true">
      <path d={left ? "m14 5-7 7 7 7" : "m10 5 7 7-7 7"} />
    </svg>
  );
}

export function WrappedStory({ year, tracks, history, onClose }: WrappedStoryProps) {
  const { t } = useI18n();
  // An open story keeps the year it opened in, even across New Year's Eve.
  const storyYear = useRef(year).current;
  const [slide, setSlide] = useState(0);
  const [audioTwin, setAudioTwin] = useState<AudioTwinResult | null>(null);
  const audioTwinRequestRef = useRef<{ key: string; promise: Promise<AudioTwinResult | null> } | null>(null);
  const [manualPaused, setManualPaused] = useState(false);
  const [holdPaused, setHoldPaused] = useState(false);
  const paused = manualPaused || holdPaused;
  const [meta, setMeta] = useState<Record<string, WrappedMeta>>({});
  const [metaCompletion, setMetaCompletion] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [audioState, setAudioState] = useState<WrappedAudioState>({ track: null, muted: false, blocked: false });
  const engineRef = useRef<WrappedAudioEngine | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const slideRef = useRef(slide);
  const touchRef = useRef<{ x: number; y: number } | null>(null);
  const pressStartedRef = useRef(0);
  const closeRef = useRef(onClose);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const metaCompletedRef = useRef<WrappedSourceTrack[] | null>(null);
  const remainingMsRef = useRef(SLIDE_MS);

  useEffect(() => { slideRef.current = slide; }, [slide]);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);

  const yearly = useMemo(() => loadWrappedYearly(), []);
  const previousAge = useMemo(() => readPreviousWrappedAge(storyYear - 1), [storyYear]);
  const candidates = useMemo(
    () => collectWrappedCandidates({ year: storyYear, tracks, history, yearly }),
    [storyYear, tracks, history, yearly],
  );
  const stats = useMemo(
    () => computeWrappedStats({ year: storyYear, tracks, history, yearly, meta, previousAge }),
    [storyYear, tracks, history, yearly, meta, previousAge],
  );
  const audioTwinSignature = stats.topArtists.slice(0, 15).map((artist) => `${artist.name}:${artist.plays}`).join("|");
  const slideCount = audioTwin ? BASE_SLIDE_COUNT + 1 : BASE_SLIDE_COUNT;

  useEffect(() => {
    if (!stats.hasData) {
      setAudioTwin(null);
      return;
    }
    let active = true;
    const input = buildAudioTwinRequest(stats, tracks);
    const key = `${stats.year}:${audioTwinSignature}`;
    if (audioTwinRequestRef.current?.key !== key) {
      audioTwinRequestRef.current = { key, promise: fetchAudioTwin(input) };
    }
    void audioTwinRequestRef.current.promise.then((result) => {
      if (active) setAudioTwin(result);
    });
    return () => {
      active = false;
    };
  }, [stats.hasData, stats.year, audioTwinSignature, tracks]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    metaCompletedRef.current = null;
    const cache = loadMetaCache();
    const fresh = freshMetaEntries(cache);
    const immediate: Record<string, WrappedMeta> = {};
    for (const track of candidates) {
      const cached = fresh[wrappedMetaKey(track.artist, track.title)];
      if (cached) immediate[track.id] = cached;
    }
    const immediateTimer = Object.keys(immediate).length > 0
      ? window.setTimeout(() => {
          if (!cancelled) setMeta((previous) => ({ ...previous, ...immediate }));
        }, 0)
      : null;
    void enrichWrappedMeta(candidates, { cache, signal: controller.signal, enabled: true }).then((result) => {
      if (cancelled) return;
      saveMetaCache(result.cache);
      metaCompletedRef.current = candidates;
      setMetaCompletion((current) => current + 1);
      if (Object.keys(result.meta).length > 0) {
        setMeta((previous) => ({ ...previous, ...result.meta }));
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
      if (immediateTimer !== null) window.clearTimeout(immediateTimer);
    };
  }, [candidates]);

  useEffect(() => {
    if (metaCompletedRef.current !== candidates || stats.listeningAge === null) return;
    persistWrappedAge(storyYear, stats.listeningAge);
  }, [candidates, metaCompletion, storyYear, stats.listeningAge]);

  const audioSlots = useMemo(() => {
    const slots = stats.hasData ? buildWrappedAudioSlots(stats, tracks) : [];
    if (audioTwin) {
      while (slots.length < BASE_SLIDE_COUNT) slots.push(null);
      slots.push(audioTwin.gift ? audioTwinGiftTrack(audioTwin.gift) : null);
    }
    return slots;
  }, [stats, tracks, audioTwin]);
  const audioSlotsRef = useRef(audioSlots);
  audioSlotsRef.current = audioSlots;
  const hasAudio = audioSlots.some((slot) => slot !== null);

  useEffect(() => {
    if (hasAudio) return;
    setAudioState((current) => (
      current.track || current.blocked || current.muted
        ? { track: null, muted: false, blocked: false }
        : current
    ));
  }, [hasAudio]);

  useLayoutEffect(() => {
    if (!hasAudio) {
      releasePrimedAudio();
      return;
    }
    const engine = new WrappedAudioEngine(audioSlotsRef.current, setAudioState);
    engineRef.current = engine;
    void engine.play(slideRef.current);
    return () => {
      engine.close();
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [hasAudio]);

  useLayoutEffect(() => {
    engineRef.current?.setSlots(audioSlots);
  }, [audioSlots]);

  useEffect(() => {
    void engineRef.current?.play(slide);
  }, [slide]);

  useEffect(() => {
    remainingMsRef.current = SLIDE_MS;
  }, [slide]);

  useEffect(() => {
    if (paused || !stats.hasData || slide >= slideCount - 1) return;
    const startedAt = performance.now();
    const timer = window.setTimeout(
      () => setSlide((current) => Math.min(slideCount - 1, current + 1)),
      remainingMsRef.current,
    );
    return () => {
      window.clearTimeout(timer);
      remainingMsRef.current = Math.max(0, remainingMsRef.current - (performance.now() - startedAt));
    };
  }, [paused, slide, stats.hasData]);

  const requestClose = useCallback(() => {
    closeRef.current();
  }, []);

  useEffect(() => {
    const previousBack = window.__turkifyBack;
    const back = () => { requestClose(); return true; };
    window.__turkifyBack = back;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => closeButtonRef.current?.focus({ preventScroll: true }), 0);
    return () => {
      window.clearTimeout(focusTimer);
      if (window.__turkifyBack === back) window.__turkifyBack = previousBack;
      document.body.style.overflow = previousOverflow;
      const opener = openerRef.current;
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
      else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    };
  }, [requestClose]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        const root = stageRef.current;
        if (!root) return;
        const focusables = Array.from(root.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        )).filter((element) => !element.hasAttribute("disabled"));
        const first = focusables[0];
        const last = focusables.at(-1);
        if (!first || !last) return;
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !root.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !root.contains(active))) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setSlide((current) => Math.min(slideCount - 1, current + 1));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setSlide((current) => Math.max(0, current - 1));
      } else if (event.key === " ") {
        const target = event.target;
        if (target instanceof Element && target.closest(
          'button, a, input, textarea, select, [contenteditable], [role="button"]',
        )) {
          return;
        }
        event.preventDefault();
        setManualPaused((current) => !current);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose]);

  const saveCurrent = useCallback(async () => {
    if (saving || slide < 1) return;
    setSaving(true);
    setSaveError(null);
    try {
      await saveWrappedCard(stageRef.current, (slide + 1) as WrappedCardSlide, stats, t);
    } catch (error) {
      console.error("Wrapped save failed", error);
      setSaveError(t.wrapped.saveError);
    } finally {
      setSaving(false);
    }
  }, [saving, slide, stats, t]);

  const previewGift = useCallback(() => {
    void engineRef.current?.play(BASE_SLIDE_COUNT);
  }, []);

  const audioControlLabel = audioState.blocked
    ? t.player.play
    : audioState.muted ? t.wrapped.unmute : t.wrapped.mute;

  return (
    <div
      ref={stageRef}
      className="wrapped-stage"
      role="dialog"
      aria-modal="true"
      aria-label={t.wrapped.storyAria}
      onPointerDown={(event) => {
        pressStartedRef.current = performance.now();
        if ((event.target as HTMLElement).closest("button, a")) return;
        if (hasAudio && audioState.blocked) void engineRef.current?.play(slide);
        setHoldPaused(true);
      }}
      onPointerUp={() => setHoldPaused(false)}
      onClick={(event) => {
        if (!stats.hasData || (event.target as HTMLElement).closest("button, a")) return;
        // A press-and-hold is a pause gesture, not a page turn.
        if (performance.now() - pressStartedRef.current > 260) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const x = (event.clientX - rect.left) / Math.max(1, rect.width);
        if (x > 0.62) setSlide((current) => Math.min(slideCount - 1, current + 1));
        else if (x < 0.38) setSlide((current) => Math.max(0, current - 1));
      }}
      onPointerCancel={() => setHoldPaused(false)}
      onPointerLeave={() => setHoldPaused(false)}
      onTouchStart={(event) => {
        const touch = event.touches[0];
        if (touch) touchRef.current = { x: touch.clientX, y: touch.clientY };
      }}
      onTouchEnd={(event) => {
        const start = touchRef.current;
        touchRef.current = null;
        const touch = event.changedTouches[0];
        if (!start || !touch) return;
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        if (Math.abs(dx) < 55 || Math.abs(dy) > 80) return;
        setSlide((current) => dx < 0
          ? Math.min(slideCount - 1, current + 1)
          : Math.max(0, current - 1));
      }}
    >
      <div className="wrapped-aurora" aria-hidden="true">
        <span className="wrapped-aurora__wave wrapped-aurora__wave--one" />
        <span className="wrapped-aurora__wave wrapped-aurora__wave--two" />
        <span className="wrapped-aurora__wave wrapped-aurora__wave--three" />
        <span className="wrapped-aurora__wave wrapped-aurora__wave--four" />
      </div>
      <div className="wrapped-grain" aria-hidden="true" />

      <header className="wrapped-top">
        {stats.hasData ? (
          <div className="wrapped-progress" role="group" aria-label={t.wrapped.storyAria}>
            {Array.from({ length: slideCount }, (_, index) => (
              <button
                key={index}
                type="button"
                aria-label={t.wrapped.slideAria({ index: index + 1 })}
                aria-current={index === slide ? "step" : undefined}
                onClick={() => {
                  setManualPaused(false);
                  setHoldPaused(false);
                  setSlide(index);
                }}
                className="wrapped-progress__segment"
              >
                <span className={`wrapped-progress__line ${index < slide ? "is-done" : ""} ${index === slide ? "is-active" : ""} ${paused ? "is-paused" : ""}`} />
              </button>
            ))}
          </div>
        ) : <span />}
        <div className="wrapped-top__actions">
          {hasAudio && (
            <button
              type="button"
              onClick={() => { void engineRef.current?.toggleMute(); }}
              aria-label={audioControlLabel}
              title={audioControlLabel}
              className="wrapped-icon-button"
              data-testid="wrapped-mute"
            >
              <AudioIcon muted={audioState.muted} blocked={audioState.blocked} />
            </button>
          )}
          <button
            ref={closeButtonRef}
            type="button"
            onClick={requestClose}
            aria-label={t.wrapped.close}
            title={t.wrapped.close}
            className="wrapped-icon-button"
          >
            <CloseIcon className="h-5 w-5" />
          </button>
        </div>
      </header>

      {stats.hasData ? (
        <div className="wrapped-viewport">
          {Array.from({ length: slideCount }, (_, index) => (
            <WrappedSlide
              key={index}
              index={index}
              active={index === slide}
              stats={stats}
              t={t}
              audioTwin={audioTwin}
              onGiftPreview={previewGift}
            />
          ))}
        </div>
      ) : (
        <div className="wrapped-empty">
          <p className="wrapped-eyebrow">{t.wrapped.introEyebrow({ year: stats.year })}</p>
          <h2>{t.wrapped.emptyTitle({ year: stats.year })}</h2>
          <p>{t.wrapped.emptyBody}</p>
        </div>
      )}
      {stats.hasData && (
        <p className="sr-only" aria-live="polite">
          {t.wrapped.slideAria({ index: slide + 1 })}
        </p>
      )}

      {hasAudio && !audioState.blocked && audioState.track && (
        <div className="wrapped-now-playing" data-testid="wrapped-now-playing" aria-live="polite">
          <span className="wrapped-eq" aria-hidden="true"><i /><i /><i /><i /></span>
          <span>♪ {audioState.track.artist} · {audioState.track.title}</span>
        </div>
      )}

      {stats.hasData && (
        <footer className="wrapped-controls">
          <button
            type="button"
            onClick={() => setSlide((current) => Math.max(0, current - 1))}
            disabled={slide === 0}
            aria-label={t.wrapped.previous}
            title={t.wrapped.previous}
            className="wrapped-nav-button"
          >
            <ArrowIcon left />
          </button>
          <span className="wrapped-counter">{slide + 1} / {slideCount}</span>
          <button
            type="button"
            onClick={() => setSlide((current) => Math.min(slideCount - 1, current + 1))}
            disabled={slide === slideCount - 1}
            aria-label={t.wrapped.next}
            title={t.wrapped.next}
            className="wrapped-nav-button"
          >
            <ArrowIcon />
          </button>
          {slide > 0 && (
            <button
              type="button"
              onClick={() => { void saveCurrent(); }}
              disabled={saving}
              data-testid="wrapped-save-card"
              className="wrapped-save-button"
            >
              {saving ? t.wrapped.saving : t.wrapped.saveStory}
            </button>
          )}
        </footer>
      )}

      {saveError && <p role="alert" className="wrapped-error">{saveError}</p>}
    </div>
  );
}
