"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import type { Track } from "../lib/types";
import type { RemixSettings } from "../lib/audio-effects";
import { DEFAULT_REMIX, isDefaultRemix } from "../lib/audio-effects";
import { formatDuration } from "../data/tracks";
import {
  CloseIcon,
  MuteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  RemixIcon,
  VolumeIcon,
} from "./icons";
import { useI18n } from "./locale-provider";

interface PlayerProps {
  currentTrack: Track | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  playerError: string | null;
  canGoNext: boolean;
  canGoPrev: boolean;
  onToggle: () => void;
  onSeek: (seconds: number) => void;
  onVolume: (value: number) => void;
  onToggleMute: () => void;
  onNext: () => void;
  onPrev: () => void;
  onDismissError: () => void;
  remix: RemixSettings;
  onRemix: (next: RemixSettings) => void;
}

export function Player({
  currentTrack,
  isPlaying,
  currentTime,
  duration,
  volume,
  muted,
  playerError,
  canGoNext,
  canGoPrev,
  onToggle,
  onSeek,
  onVolume,
  onToggleMute,
  onNext,
  onPrev,
  onDismissError,
  remix,
  onRemix,
}: PlayerProps) {
  const { t } = useI18n();
  const max =
    duration > 0 ? duration : Math.max(0, currentTrack?.duration ?? 0);

  const [remixOpen, setRemixOpen] = useState(false);
  const remixButtonRef = useRef<HTMLButtonElement | null>(null);
  const remixPanelRef = useRef<HTMLDivElement | null>(null);
  const remixActive = !isDefaultRemix(remix);

  useEffect(() => {
    if (!remixOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        remixPanelRef.current?.contains(target) ||
        remixButtonRef.current?.contains(target)
      ) {
        return;
      }
      setRemixOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setRemixOpen(false);
        remixButtonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [remixOpen]);

  const presets: { label: string; value: RemixSettings }[] = [
    { label: t.remix.presetNormal, value: { speed: 1, reverb: 0, bass: 0 } },
    {
      label: t.remix.presetSlowed,
      value: { speed: 0.8, reverb: 0.4, bass: 0.1 },
    },
    {
      label: t.remix.presetNightcore,
      value: { speed: 1.25, reverb: 0.1, bass: 0 },
    },
  ];
  const isPresetActive = (value: RemixSettings): boolean =>
    remix.speed === value.speed &&
    remix.reverb === value.reverb &&
    remix.bass === value.bass;

  const speedText = t.remix.speedValue({
    value: String(Math.round(remix.speed * 100) / 100),
  });
  const reverbText = t.remix.percentValue({
    value: Math.round(remix.reverb * 100),
  });
  const bassText = t.remix.percentValue({
    value: Math.round(remix.bass * 100),
  });

  return (
    <div
      role="region"
      aria-label={t.player.regionLabel}
      className="fixed inset-x-0 bottom-[57px] z-30 border-t border-[#282828] bg-[#181818] px-4 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:bottom-0 md:h-20 md:py-0"
    >
      {playerError && (
        <div
          role="alert"
          className="absolute inset-x-4 bottom-[calc(100%+0.5rem)] mx-auto flex max-w-3xl items-center gap-2 rounded-lg bg-[#282828] px-3 py-2 text-sm text-white shadow-xl"
        >
          <p className="flex-1">{playerError}</p>
          <button
            type="button"
            onClick={onDismissError}
            aria-label={t.player.dismissError}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>
      )}
      {remixOpen && (
        <div
          ref={remixPanelRef}
          role="dialog"
          aria-labelledby="remix-title"
          className="absolute bottom-[calc(100%+0.5rem)] left-1/2 z-40 w-[min(19rem,calc(100vw-2rem))] -translate-x-1/2 rounded-lg border border-[#282828] bg-[#282828] p-4 shadow-xl"
        >
          <h2 id="remix-title" className="text-sm font-bold text-white">
            {t.remix.title}
          </h2>
          <div className="mt-2 flex flex-wrap gap-2">
            {presets.map((preset) => {
              const active = isPresetActive(preset.value);
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => onRemix({ ...preset.value })}
                  aria-pressed={active}
                  className={`flex min-h-[44px] items-center justify-center rounded-full px-3 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
                    active
                      ? "bg-white text-black"
                      : "bg-[#181818] text-[#B3B3B3] hover:text-white"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <div className="mt-3 flex flex-col gap-3">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="remix-speed"
                  className="text-sm text-[#B3B3B3]"
                >
                  {t.remix.speedLabel}
                </label>
                <span
                  aria-hidden="true"
                  className="text-sm text-white tabular-nums"
                >
                  {speedText}
                </span>
              </div>
              <input
                id="remix-speed"
                type="range"
                min={0.5}
                max={1.5}
                step={0.05}
                value={remix.speed}
                onChange={(e) =>
                  onRemix({ ...remix, speed: Number(e.target.value) })
                }
                aria-valuetext={speedText}
                className="h-[22px] w-full accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="remix-reverb"
                  className="text-sm text-[#B3B3B3]"
                >
                  {t.remix.reverbLabel}
                </label>
                <span
                  aria-hidden="true"
                  className="text-sm text-white tabular-nums"
                >
                  {reverbText}
                </span>
              </div>
              <input
                id="remix-reverb"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={remix.reverb}
                onChange={(e) =>
                  onRemix({ ...remix, reverb: Number(e.target.value) })
                }
                aria-valuetext={reverbText}
                className="h-[22px] w-full accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="remix-bass"
                  className="text-sm text-[#B3B3B3]"
                >
                  {t.remix.bassLabel}
                </label>
                <span
                  aria-hidden="true"
                  className="text-sm text-white tabular-nums"
                >
                  {bassText}
                </span>
              </div>
              <input
                id="remix-bass"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={remix.bass}
                onChange={(e) =>
                  onRemix({ ...remix, bass: Number(e.target.value) })
                }
                aria-valuetext={bassText}
                className="h-[22px] w-full accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
              />
            </div>
          </div>
          <button
            type="button"
            onClick={() => onRemix({ ...DEFAULT_REMIX })}
            className="mt-1 flex min-h-[44px] w-full items-center justify-center rounded-full px-4 text-sm font-bold text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            {t.remix.reset}
          </button>
        </div>
      )}
      <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 md:h-20 md:gap-4">
        <div className="flex min-w-0 flex-1 items-center gap-3 md:max-w-xs">
          {currentTrack ? (
            <>
              <Image
                src={currentTrack.cover}
                alt=""
                width={48}
                height={48}
                className="h-12 w-12 shrink-0 rounded object-cover"
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-white">
                  {currentTrack.title}
                </p>
                <p className="truncate text-xs text-[#B3B3B3]">
                  {currentTrack.artist}
                </p>
              </div>
            </>
          ) : (
            <p className="truncate text-sm text-[#B3B3B3]">
              {t.player.emptyHint}
            </p>
          )}
        </div>

        <div className="flex flex-col items-center gap-1 md:flex-1">
          <div className="flex items-center gap-1 sm:gap-2">
            <button
              ref={remixButtonRef}
              type="button"
              onClick={() => setRemixOpen((open) => !open)}
              aria-haspopup="dialog"
              aria-expanded={remixOpen}
              aria-label={t.remix.buttonLabel}
              title={t.remix.buttonLabel}
              className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
                remixActive
                  ? "text-[#1DB954]"
                  : "text-[#B3B3B3] hover:text-white"
              }`}
            >
              <RemixIcon className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={onPrev}
              disabled={!currentTrack || !canGoPrev}
              aria-label={t.player.prevTrack}
              title={canGoPrev ? t.player.prevTrack : t.player.noPrevTrack}
              className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <PrevIcon className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={onToggle}
              disabled={!currentTrack}
              aria-label={
                !currentTrack
                  ? t.player.noTrack
                  : isPlaying
                    ? t.player.pause
                    : t.player.play
              }
              title={!currentTrack ? t.player.selectFirst : isPlaying ? t.player.pause : t.player.play}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isPlaying ? (
                <PauseIcon className="h-5 w-5" />
              ) : (
                <PlayIcon className="h-5 w-5" />
              )}
            </button>
            <button
              type="button"
              onClick={onNext}
              disabled={!currentTrack || !canGoNext}
              aria-label={t.player.nextTrack}
              title={canGoNext ? t.player.nextTrack : t.player.noNextTrack}
              className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <NextIcon className="h-5 w-5" />
            </button>
          </div>
          <div className="hidden w-full max-w-xl items-center gap-2 sm:flex">
            <span className="w-10 shrink-0 text-right text-xs text-[#B3B3B3] tabular-nums">
              {formatDuration(currentTime)}
            </span>
            <label htmlFor="seek" className="sr-only">
              {t.player.seekLabel}
            </label>
            <input
              id="seek"
              type="range"
              min={0}
              max={Math.max(1, Math.floor(max))}
              step={1}
              value={Math.floor(Math.min(currentTime, Math.max(1, Math.floor(max))))}
              disabled={!currentTrack || max <= 0}
              onChange={(e) => onSeek(Number(e.target.value))}
              className="player-range h-[22px] min-w-0 flex-1 accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            />
            <span className="w-10 shrink-0 text-xs text-[#B3B3B3] tabular-nums">
              {formatDuration(max)}
            </span>
          </div>
        </div>

        <div className="hidden min-w-0 flex-1 items-center justify-end gap-2 md:flex md:max-w-xs">
          <button
            type="button"
            onClick={onToggleMute}
            aria-pressed={muted}
            aria-label={muted ? t.player.unmute : t.player.mute}
            title={muted ? t.player.unmute : t.player.mute}
            className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            {muted || volume === 0 ? (
              <MuteIcon className="h-5 w-5" />
            ) : (
              <VolumeIcon className="h-5 w-5" />
            )}
          </button>
          <label htmlFor="volume" className="sr-only">
            {t.player.volumeLabel}
          </label>
          <input
            id="volume"
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round((muted ? 0 : volume) * 100)}
            onChange={(e) => onVolume(Number(e.target.value) / 100)}
            className="h-[22px] w-24 accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          />
        </div>
      </div>
      {/* Mobilde seek satırı */}
      <div className="mx-auto flex max-w-6xl items-center gap-2 pb-1 sm:hidden">
        <span className="w-10 shrink-0 text-right text-xs text-[#B3B3B3] tabular-nums">
          {formatDuration(currentTime)}
        </span>
        <label htmlFor="seek-mobile" className="sr-only">
          {t.player.seekLabel}
        </label>
        <input
          id="seek-mobile"
          type="range"
          min={0}
          max={Math.max(1, Math.floor(max))}
          step={1}
          value={Math.floor(Math.min(currentTime, Math.max(1, Math.floor(max))))}
          disabled={!currentTrack || max <= 0}
          onChange={(e) => onSeek(Number(e.target.value))}
          className="h-[22px] min-w-0 flex-1 accent-[#1DB954] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        />
        <span className="w-10 shrink-0 text-xs text-[#B3B3B3] tabular-nums">
          {formatDuration(max)}
        </span>
      </div>
    </div>
  );
}
