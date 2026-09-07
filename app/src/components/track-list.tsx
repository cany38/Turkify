"use client";

import { useState } from "react";
import Image from "next/image";
import type { Playlist, Track } from "../lib/types";
import { formatDuration } from "../data/tracks";
import { canPlayTrack } from "../hooks/use-audio-player";
import { HeartIcon, PauseIcon, PlayIcon, PlusIcon, TrashIcon } from "./icons";

interface TrackListProps {
  tracks: Track[];
  likedIds: string[];
  currentTrackId: string | null;
  isPlaying: boolean;
  playlists: Playlist[];
  emptyMessage: string;
  showRemove?: { playlistId: string };
  onPlay: (track: Track) => void;
  onToggleLike: (trackId: string) => void;
  onAddToPlaylist: (playlistId: string, trackId: string) => string;
  onRemoveFromPlaylist?: (playlistId: string, trackId: string) => void;
}

export function TrackList({
  tracks,
  likedIds,
  currentTrackId,
  isPlaying,
  playlists,
  emptyMessage,
  showRemove,
  onPlay,
  onToggleLike,
  onAddToPlaylist,
  onRemoveFromPlaylist,
}: TrackListProps) {
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);

  if (tracks.length === 0) {
    return (
      <p role="status" className="py-8 text-center text-[15px] text-[#B3B3B3]">
        {emptyMessage}
      </p>
    );
  }

  return (
    <ul className="flex flex-col" aria-label="Parça listesi">
      {tracks.map((track, index) => {
        const playable = canPlayTrack(track);
        const isCurrent = currentTrackId === track.id;
        const liked = likedIds.includes(track.id);
        const pickerOpen = pickerFor === track.id;
        return (
          <li
            key={track.id}
            className={`group flex min-h-[64px] items-center gap-3 rounded-lg px-2 py-2 transition-colors sm:gap-4 sm:px-4 ${
              isCurrent ? "bg-[#282828]" : "hover:bg-[#282828]/60"
            }`}
          >
            <span className="hidden w-6 shrink-0 text-right text-sm text-[#B3B3B3] tabular-nums sm:block">
              {index + 1}
            </span>
            <Image
              src={track.cover}
              alt={`${track.album} kapağı`}
              width={48}
              height={48}
              className="h-12 w-12 shrink-0 rounded object-cover"
            />
            <div className="flex min-w-0 flex-1 flex-col">
              <p className="truncate text-[15px] font-medium text-white">
                {track.title}
                {track.source === "demo" && (
                  <span className="ml-2 rounded bg-[#282828] px-1.5 py-0.5 align-middle text-[11px] font-medium text-[#B3B3B3]">
                    demo
                  </span>
                )}
                {track.source === "local" && (
                  <span className="ml-2 rounded bg-[#1DB954]/20 px-1.5 py-0.5 align-middle text-[11px] font-medium text-[#1DB954]">
                    senin dosyan
                  </span>
                )}
              </p>
              <p className="truncate text-sm text-[#B3B3B3]">
                {track.artist} • {track.album}
              </p>
              {!playable && (
                <p className="truncate text-xs text-[#B3B3B3]">
                  Önizleme yok — çalınamaz
                </p>
              )}
            </div>
            <span className="hidden shrink-0 text-sm text-[#B3B3B3] tabular-nums sm:block">
              {formatDuration(track.duration)}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => onPlay(track)}
                disabled={!playable}
                title={
                  playable
                    ? `${track.title} parçasını çal`
                    : "Bu demo kayıtta çalınabilir ses yok"
                }
                aria-label={
                  playable
                    ? `${track.title} parçasını çal`
                    : `${track.title} çalınamaz, önizleme yok`
                }
                className="flex h-11 w-11 items-center justify-center rounded-full text-white transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] enabled:hover:bg-[#282828] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isCurrent && isPlaying ? (
                  <PauseIcon className="h-5 w-5" />
                ) : (
                  <PlayIcon className="h-5 w-5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => onToggleLike(track.id)}
                aria-pressed={liked}
                aria-label={
                  liked
                    ? `${track.title} beğenisini kaldır`
                    : `${track.title} parçasını beğen`
                }
                title={liked ? "Beğeniyi kaldır" : "Beğen"}
                className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] ${
                  liked ? "text-[#1DB954]" : "text-[#B3B3B3] hover:text-white"
                }`}
              >
                <HeartIcon className="h-5 w-5" filled={liked} />
              </button>
              {showRemove && onRemoveFromPlaylist ? (
                <button
                  type="button"
                  onClick={() =>
                    onRemoveFromPlaylist(showRemove.playlistId, track.id)
                  }
                  aria-label={`${track.title} parçasını listeden çıkar`}
                  title="Listeden çıkar"
                  className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] hover:text-white"
                >
                  <TrashIcon className="h-5 w-5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setPickerFor(pickerOpen ? null : track.id);
                    setPickerMessage(null);
                  }}
                  aria-expanded={pickerOpen}
                  aria-label={`${track.title} parçasını listeye ekle`}
                  title="Listeye ekle"
                  className="flex h-11 w-11 items-center justify-center rounded-full text-[#B3B3B3] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] hover:text-white"
                >
                  <PlusIcon className="h-5 w-5" />
                </button>
              )}
            </div>
            {pickerOpen && !showRemove && (
              <div className="basis-full pl-1 sm:pl-10">
                {playlists.length === 0 ? (
                  <p className="rounded-lg bg-[#181818] px-3 py-2 text-sm text-[#B3B3B3]">
                    Önce Kitaplıktan bir liste oluştur.
                  </p>
                ) : (
                  <div className="flex flex-col gap-2 rounded-lg bg-[#181818] p-3">
                    <label
                      htmlFor={`playlist-picker-${track.id}`}
                      className="text-sm font-medium text-white"
                    >
                      Hangi listeye eklensin?
                    </label>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <select
                        id={`playlist-picker-${track.id}`}
                        defaultValue=""
                        onChange={(e) => {
                          if (!e.target.value) return;
                          const message = onAddToPlaylist(
                            e.target.value,
                            track.id,
                          );
                          setPickerMessage(message);
                        }}
                        className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-[#282828] bg-[#121212] px-3 text-sm text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        <option value="">Liste seç…</option>
                        {playlists.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    {pickerMessage && (
                      <p role="status" className="text-sm text-[#B3B3B3]">
                        {pickerMessage}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
