"use client";

import Image from "next/image";
import type { Track } from "../lib/types";
import { formatDuration } from "../data/tracks";
import { PREVIEW_LIMIT_SECONDS } from "../hooks/use-audio-player";
import {
  CloseIcon,
  MuteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  VolumeIcon,
} from "./icons";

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
}: PlayerProps) {
  const max =
    duration > 0
      ? duration
      : (currentTrack?.duration ?? 0) > 0
        ? Math.min(
            currentTrack?.duration ?? 0,
            currentTrack?.source === "demo"
              ? PREVIEW_LIMIT_SECONDS
              : Number.POSITIVE_INFINITY,
          )
        : 0;

  return (
    <div
      role="region"
      aria-label="Çalar"
      className="fixed inset-x-0 bottom-14 z-30 border-t border-[#282828] bg-[#181818] px-4 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:bottom-0 md:h-20 md:py-0"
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
            aria-label="Hata bildirimini kapat"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            <CloseIcon className="h-4 w-4" />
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
              Çalmak için bir parça seç
            </p>
          )}
        </div>

        <div className="flex flex-col items-center gap-1 md:flex-1">
          <div className="flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={onPrev}
              disabled={!currentTrack || !canGoPrev}
              aria-label="Önceki parça"
              title={canGoPrev ? "Önceki parça" : "Önceki parça yok"}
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
                  ? "Çalınacak parça yok"
                  : isPlaying
                    ? "Duraklat"
                    : "Çal"
              }
              title={!currentTrack ? "Önce bir parça seç" : isPlaying ? "Duraklat" : "Çal"}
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
              aria-label="Sonraki parça"
              title={canGoNext ? "Sonraki parça" : "Sonraki parça yok"}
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
              Parça konumu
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
            aria-label={muted ? "Sesi aç" : "Sessize al"}
            title={muted ? "Sesi aç" : "Sessize al"}
            className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            {muted || volume === 0 ? (
              <MuteIcon className="h-5 w-5" />
            ) : (
              <VolumeIcon className="h-5 w-5" />
            )}
          </button>
          <label htmlFor="volume" className="sr-only">
            Ses düzeyi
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
          Parça konumu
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
