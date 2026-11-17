"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  DEFAULT_EQ,
  EQ_FREQUENCIES,
  EQ_MAX_DB,
  EQ_PRESETS,
  isDefaultEq,
  type EqSettings,
} from "../lib/audio-effects";
import { formatFrequency, gainColor, gainPosition } from "../lib/eq-color";
import { EqIcon } from "./icons";
import { useI18n } from "./locale-provider";

interface EqSettingsPanelProps {
  eq: EqSettings;
  onEq: (next: EqSettings) => void;
}

/**
 * Equalizer of vertical bands. Band height moves in 1 dB steps across
 * -20..+20 dB; arrow keys move 1 dB, 3 dB with Shift. Color follows gain
 * from red to dark green; both the channel-filling fill and the slider
 * thumb wear the same color.
 */
export default function EqSettingsPanel({ eq, onEq }: EqSettingsPanelProps) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<number | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<Map<number, number>>(new Map());
  const eqRef = useRef(eq);
  // Wheel events can outrun a commit; reading the latest bands from here
  // keeps two quick steps from landing on the same starting value.
  useLayoutEffect(() => {
    eqRef.current = eq;
  }, [eq]);
  const activeCount = eq.filter((value) => Math.abs(value) >= 0.001).length;
  const flat = isDefaultEq(eq);
  const bandGap = "gap-1.5 sm:gap-3";

  const setBand = (index: number, value: number) => {
    const next = [...eqRef.current];
    const clamped = Number.isFinite(value)
      ? Math.round(Math.min(EQ_MAX_DB, Math.max(-EQ_MAX_DB, value)) * 10) / 10
      : 0;
    next[index] = clamped;
    eqRef.current = next;
    onEq(next);
  };

  /** Computes band gain from vertical position (clientY); up = boost. */
  const valueFromClientY = (clientY: number): number => {
    if (!Number.isFinite(clientY)) return 0;
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return 0;
    const ratio = (rect.bottom - clientY) / rect.height;
    return (Math.min(1, Math.max(0, ratio)) * 2 - 1) * EQ_MAX_DB;
  };

  const onPointerDown = (index: number) => (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    draggingRef.current.set(event.pointerId, index);
    event.currentTarget.setPointerCapture(event.pointerId);
    setBand(index, valueFromClientY(event.clientY));
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const index = draggingRef.current.get(event.pointerId);
    if (index === undefined) return;
    setBand(index, valueFromClientY(event.clientY));
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current.delete(event.pointerId);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // ignore
    }
  };

  // Mouse wheel: moves the band under the cursor 1 dB, the page never scrolls.
  // React binds wheel passively so preventDefault never fires; hence a native
  // listener with `passive: false` (same pattern as player.tsx).
  //
  // The handler is held in a ref and refreshed every render, so the listener is
  // bound once instead of being torn down and rebuilt on each band change while
  // a drag is in progress.
  const wheelHandlerRef = useRef<(event: WheelEvent) => void>(() => {});
  useLayoutEffect(() => {
    wheelHandlerRef.current = (event: WheelEvent) => {
      const target = event.target as HTMLElement | null;
      const band = target?.closest?.("[data-eq-band]") as HTMLElement | null;
      if (!band) return;
      const index = Number(band.dataset.eqBand);
      if (!Number.isInteger(index)) return;
      event.preventDefault();
      const step = event.shiftKey ? 3 : 1;
      const current = eqRef.current[index] ?? 0;
      setBand(index, current + (event.deltaY < 0 ? step : -step));
    };
  });
  useEffect(() => {
    const root = trackRef.current;
    if (!root) return;
    const onWheel = (event: WheelEvent) => wheelHandlerRef.current(event);
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, []);

  // Touch: a vertical finger drag on a band must adjust the band, not scroll
  // the page. `touch-none` covers modern WebViews; this non-passive listener
  // is the fallback for WebViews that still start a scroll (and cancel the
  // pointer) despite it.
  useEffect(() => {
    const root = trackRef.current;
    if (!root) return;
    const onTouch = (e: TouchEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest?.("[data-eq-band]")) return;
      if (e.cancelable) e.preventDefault();
    };
    root.addEventListener("touchmove", onTouch, { passive: false });
    return () => root.removeEventListener("touchmove", onTouch);
  }, []);

  const presetLabels: Record<string, string> = {
    flat: t.eq.presetFlat,
    "bass-boost": t.eq.presetBassBoost,
    vocal: t.eq.presetVocal,
    "pastel-ghost": t.eq.presetPastelGhost,
    treble: t.eq.presetTreble,
  };

  const activePreset = EQ_PRESETS.find((preset) =>
    preset.value.every((gain, index) => gain === (eq[index] ?? 0)),
  );

  return (
    <section aria-labelledby="settings-eq-title" className="max-w-2xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <EqIcon className="h-5 w-5 text-[#1DB954]" />
          <h2 id="settings-eq-title" className="text-xl font-bold sm:text-2xl">
            {t.eq.title}
          </h2>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-bold ${
            flat ? "bg-[#282828] text-[#B3B3B3]" : "bg-[#1DB954]/15 text-[#1DB954]"
          }`}
        >
          {flat ? t.eq.flat : t.eq.activeBands({ count: activeCount })}
        </span>
      </div>
      <p className="mt-2 text-[15px] leading-6 text-[#B3B3B3]">{t.eq.description}</p>

      <div className="mt-5 border-t border-[#2A2A2A] pt-5">
        <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label={t.eq.presetsLabel}>
          {EQ_PRESETS.map((preset) => {
            const active = activePreset?.id === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => onEq([...preset.value])}
                aria-pressed={active}
                className={`min-h-[44px] rounded-full px-4 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
                  active
                    ? "bg-white text-black"
                    : "bg-[#181818] text-[#B3B3B3] hover:text-white"
                }`}
              >
                {presetLabels[preset.id] ?? preset.id}
              </button>
            );
          })}
        </div>
        <div className="flex gap-3">
          {/* dB axis; aligned to the track area */}
          <div className="relative w-7 shrink-0" aria-hidden="true">
            <span className="absolute top-0 right-0 -translate-y-1/2 text-[10px] font-medium text-[#6A6A6A]">
              +20
            </span>
            <span className="absolute top-1/2 right-0 -translate-y-1/2 text-[10px] font-medium text-[#6A6A6A]">
              0
            </span>
            <span className="absolute bottom-0 right-0 translate-y-1/2 text-[10px] font-medium text-[#6A6A6A]">
              -20
            </span>
          </div>

          <div className="min-w-0 flex-1">
            {/* Track area: grid + bands */}
            <div
              ref={trackRef}
              className={`relative flex h-[15rem] touch-none items-stretch select-none ${bandGap}`}
            >
              <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-[#333333]" aria-hidden="true" />
              <div className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-[#2E2E2E]" aria-hidden="true" />
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-[#333333]" aria-hidden="true" />

              {EQ_FREQUENCIES.map((frequency, index) => {
                const value = eq[index] ?? 0;
                const pos = gainPosition(value); // 0 bottom, 1 top
                const fill = gainColor(value, 0.9);
                const showTip = preview === index;
                return (
                  <div
                    key={frequency}
                    role="slider"
                    tabIndex={0}
                    aria-label={t.eq.bandLabel({ frequency: String(frequency) })}
                    aria-orientation="vertical"
                    aria-valuemin={-20}
                    aria-valuemax={20}
                    data-eq-band={index}
                    aria-valuenow={Math.round(value * 10) / 10}
                    aria-valuetext={t.eq.valueDb({ value: value.toFixed(1) })}
                    onPointerDown={onPointerDown(index)}
                    onPointerMove={onPointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    onMouseEnter={() => setPreview(index)}
                    onMouseLeave={() => setPreview((p) => (p === index ? null : p))}
                    onFocus={() => setPreview(index)}
                    onBlur={() => setPreview((p) => (p === index ? null : p))}
                    onKeyDown={(e) => {
                      const step = e.shiftKey ? 3 : 1;
                      if (e.key === "ArrowUp" || e.key === "ArrowRight") {
                        e.preventDefault();
                        setBand(index, value + step);
                      } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
                        e.preventDefault();
                        setBand(index, value - step);
                      } else if (e.key === "Home") {
                        e.preventDefault();
                        setBand(index, -EQ_MAX_DB);
                      } else if (e.key === "End") {
                        e.preventDefault();
                        setBand(index, EQ_MAX_DB);
                      }
                    }}
                    className="group relative min-w-0 flex-1 cursor-ns-resize touch-none rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
                  >
                    {/* Fill: base to current position; red to current color */}
                    <span
                      aria-hidden="true"
                      className="absolute bottom-0 left-1/2 w-2 -translate-x-1/2 rounded-full transition-[height] duration-75"
                      style={{
                        height: `${Math.max(pos * 100, 3)}%`,
                        background: `linear-gradient(to top, ${gainColor(-EQ_MAX_DB, 0.35)}, ${fill})`,
                      }}
                    />
                    {/* Slider thumb */}
                    <span
                      aria-hidden="true"
                      className="absolute left-1/2 h-2.5 w-6 -translate-x-1/2 rounded-full transition-[bottom] duration-75"
                      style={{
                        bottom: `calc(${pos * 100}% - 0.3125rem)`,
                        background: fill,
                        boxShadow: `0 0 0 2px #181818, 0 0 10px ${gainColor(value, 0.6)}`,
                      }}
                    />
                    {showTip && (
                      <span
                        aria-hidden="true"
                        className="absolute left-1/2 -translate-x-1/2 rounded-full px-2 py-0.5 text-[10px] font-bold whitespace-nowrap text-black tabular-nums"
                        style={{
                          bottom: `calc(${pos * 100}% + 1.1rem)`,
                          background: fill,
                        }}
                      >
                        {value > 0 ? "+" : ""}
                        {value.toFixed(1)} dB
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Frequency labels; same width/gap alignment as the bands */}
            <div className={`mt-2 flex ${bandGap}`} aria-hidden="true">
              {EQ_FREQUENCIES.map((frequency) => (
                <span
                  key={frequency}
                  className="min-w-0 flex-1 text-center text-[11px] font-medium text-[#8A8A8A] tabular-nums"
                >
                  {formatFrequency(frequency)}
                </span>
              ))}
            </div>
          </div>
        </div>

        <div className="mt-5 flex items-center justify-end">
          <button
            type="button"
            disabled={flat}
            onClick={() => onEq([...DEFAULT_EQ])}
            className="min-h-[44px] rounded-full bg-[#282828] px-5 text-sm font-bold text-white transition-colors hover:bg-[#3E3E3E] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {t.eq.reset}
          </button>
        </div>
      </div>
    </section>
  );
}
