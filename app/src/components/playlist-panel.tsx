"use client";

import { useState, type FormEvent } from "react";
import type { Playlist, Track } from "../lib/types";
import { TrackList } from "./track-list";
import { TrashIcon } from "./icons";
import { useI18n } from "./locale-provider";

interface PlaylistPanelProps {
  playlists: Playlist[];
  selectedPlaylistId: string | null;
  tracksById: Map<string, Track>;
  likedIds: string[];
  currentTrackId: string | null;
  isPlaying: boolean;
  onSelect: (playlistId: string | null) => void;
  onCreate: (name: string) => string;
  onDelete: (playlistId: string) => void;
  onPlay: (track: Track) => void;
  onToggleLike: (trackId: string) => void;
  onAddToPlaylist: (playlistId: string, trackId: string) => string;
  onRemoveFromPlaylist: (playlistId: string, trackId: string) => void;
}

export function PlaylistPanel({
  playlists,
  selectedPlaylistId,
  tracksById,
  likedIds,
  currentTrackId,
  isPlaying,
  onSelect,
  onCreate,
  onDelete,
  onPlay,
  onToggleLike,
  onAddToPlaylist,
  onRemoveFromPlaylist,
}: PlaylistPanelProps) {
  const [name, setName] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const { t } = useI18n();

  const selected = playlists.find((p) => p.id === selectedPlaylistId) ?? null;
  const selectedTracks = selected
    ? selected.trackIds
        .map((id) => tracksById.get(id))
        .filter((t): t is Track => t !== undefined)
    : [];

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    const message = onCreate(name);
    setFeedback(message);
    if (
      message !== t.playlists.emptyName &&
      message !== t.playlists.duplicateName
    )
      setName("");
  };

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="playlist-create-title">
        <h2
          id="playlist-create-title"
          className="text-xl font-bold text-white sm:text-2xl"
        >
          {t.playlistPanel.createTitle}
        </h2>
        <form onSubmit={handleCreate} className="mt-4 flex max-w-md flex-col gap-2">
          <label htmlFor="playlist-name" className="text-sm text-[#B3B3B3]">
            {t.playlistPanel.nameLabel}
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="playlist-name"
              type="text"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
              placeholder={t.playlistPanel.namePlaceholder}
              autoComplete="off"
              className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-[#282828] bg-[#181818] px-3 text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            />
            <button
              type="submit"
              className="min-h-[44px] shrink-0 rounded-full bg-white px-6 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
            >
              {t.playlistPanel.createButton}
            </button>
          </div>
          {feedback && (
            <p role="status" className="text-sm text-[#B3B3B3]">
              {feedback}
            </p>
          )}
        </form>
      </section>

      <section aria-labelledby="playlist-list-title">
        <h2
          id="playlist-list-title"
          className="text-xl font-bold text-white sm:text-2xl"
        >
          {t.playlistPanel.listTitle({ count: playlists.length })}
        </h2>
        {playlists.length === 0 ? (
          <p className="mt-2 text-[15px] text-[#B3B3B3]">
            {t.playlistPanel.emptyLists}
          </p>
        ) : (
          <ul className="mt-4 flex flex-col gap-2">
            {playlists.map((p) => {
              const active = p.id === selectedPlaylistId;
              const confirming = confirmDeleteId === p.id;
              return (
                <li
                  key={p.id}
                  className={`flex items-center gap-2 rounded-lg px-3 py-1 transition-colors ${
                    active ? "bg-[#282828]" : "hover:bg-[#282828]/60"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelect(active ? null : p.id)}
                    aria-current={active ? "page" : undefined}
                    aria-expanded={active}
                    className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  >
                    <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-white">
                      {p.name}
                    </span>
                    <span className="shrink-0 text-sm text-[#B3B3B3]">
                      {t.playlistPanel.trackCount({ count: p.trackIds.length })}
                    </span>
                  </button>
                  {confirming ? (
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="text-xs text-[#B3B3B3]">{t.playlistPanel.confirmDelete}</span>
                      <button
                        type="button"
                        onClick={() => {
                          onDelete(p.id);
                          setConfirmDeleteId(null);
                        }}
                        className="min-h-[44px] rounded-full bg-white px-4 text-xs font-bold text-black focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        {t.playlistPanel.confirmYes}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        {t.playlistPanel.confirmCancel}
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(p.id)}
                      aria-label={t.playlistPanel.deleteList({ name: p.name })}
                      title={t.playlistPanel.deleteListTitle}
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      <TrashIcon className="h-5 w-5" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {selected && (
        <section aria-labelledby="playlist-detail-title">
          <h2
            id="playlist-detail-title"
            className="text-xl font-bold text-white sm:text-2xl"
          >
            {selected.name}
          </h2>
          <p className="mt-1 text-sm text-[#B3B3B3]">
            {t.playlistPanel.trackCount({ count: selectedTracks.length })}
          </p>
          <div className="mt-4">
            <TrackList
              tracks={selectedTracks}
              likedIds={likedIds}
              currentTrackId={currentTrackId}
              isPlaying={isPlaying}
              playlists={playlists}
              emptyMessage={t.playlistView.empty}
              showRemove={{ playlistId: selected.id }}
              onPlay={onPlay}
              onToggleLike={onToggleLike}
              onAddToPlaylist={onAddToPlaylist}
              onRemoveFromPlaylist={onRemoveFromPlaylist}
            />
          </div>
        </section>
      )}
    </div>
  );
}
