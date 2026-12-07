"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import type { Playlist, Track } from "../lib/types";
import { formatTotalDuration, textIncludes } from "../data/tracks";
import { playlistArtwork, playlistTrackCount } from "../lib/playlist-art";
import { CheckIcon, PlusIcon, TrashIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { useNavLayer } from "../lib/nav-history";

interface PlaylistPanelProps {
  playlists: Playlist[];
  selectedPlaylistId: string | null;
  tracksById: Map<string, Track>;
  playlistTotalSeconds: Map<string, number>;
  onSelect: (playlistId: string | null) => void;
  onCreate: (name: string, cover?: string) => string;
  onDelete: (playlistId: string) => void;
  onAddToPlaylist: (playlistId: string, trackId: string) => string;
}

export interface PlaylistPatch {
  name?: string;
  cover?: string;
  removeCover?: boolean;
}

/** Covers live in localStorage, so shrink a picked image before it becomes a data URL. */
const MAX_COVER_EDGE = 512;
const COVER_JPEG_QUALITY = 0.82;

/** Rows rendered at once in the add-songs picker; the rest load on demand. */
const ADD_SONGS_PAGE = 50;

export interface PlaylistMembership {
  contains: boolean;
  /** The id the existing toggle sends back so the entry is really removed. */
  toggleId: string;
}

type PlaylistMembershipSource = Pick<Playlist, "trackIds" | "importedTracks">;

function trackAliasIds(track: { id: string; externalId?: string }): string[] {
  const ids = [track.id];
  if (track.externalId && track.externalId !== track.id) ids.push(track.externalId);
  return ids;
}

/**
 * Membership across the two ids a downloaded song has: its local file id and
 * the catalog id it came from. An imported row can also point at the local
 * file through `localTrackId`.
 *
 * A bare external id in `trackIds` is only a real membership when the caller
 * can resolve it (the file is on disk). For a streaming track that cannot be
 * resolved, `rawTrackIdsVisible: false` keeps the picker's tick in step with
 * the mutation, which would add an imported entry instead of removing nothing.
 */
export function resolvePlaylistMembership(
  playlist: PlaylistMembershipSource,
  track: { id: string; externalId?: string },
  options?: { rawTrackIdsVisible?: boolean },
): PlaylistMembership {
  const aliases = trackAliasIds(track);
  for (const item of playlist.importedTracks ?? []) {
    if (
      aliases.includes(item.id) ||
      (item.localTrackId !== undefined && aliases.includes(item.localTrackId))
    ) {
      return { contains: true, toggleId: item.id };
    }
  }
  if (options?.rawTrackIdsVisible !== false) {
    for (const id of playlist.trackIds) {
      if (aliases.includes(id)) return { contains: true, toggleId: id };
    }
  }
  return { contains: false, toggleId: track.id };
}

/**
 * How many rows the playlist view can resolve. `trackIds` may still hold old
 * external ids that resolve to nothing; counting them makes the card disagree
 * with the list and its duration.
 */
export function visiblePlaylistTrackCount(
  playlist: PlaylistMembershipSource,
  tracksById: Map<string, Track>,
): number {
  const downloadedExternalIds = new Set<string>();
  for (const track of tracksById.values()) {
    if (track.source === "local" && track.externalId) {
      downloadedExternalIds.add(track.externalId);
    }
  }
  const ids = new Set<string>();
  for (const id of playlist.trackIds) {
    if (tracksById.has(id) || downloadedExternalIds.has(id)) ids.add(id);
  }
  for (const track of playlist.importedTracks ?? []) {
    // The resolver drops an imported row whose id is already a local row.
    if (tracksById.has(track.id)) continue;
    ids.add(track.id);
  }
  return ids.size;
}

async function readCoverAsDataUrl(file: File): Promise<string | null> {
  const original = await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
  if (!original) return null;
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("cover decode failed"));
      element.src = original;
    });
    const scale = Math.min(1, MAX_COVER_EDGE / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return original;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", COVER_JPEG_QUALITY);
  } catch {
    return original;
  }
}

interface PlaylistEditFormProps {
  playlist: Playlist;
  /** Two forms may stay open on one page, so input ids carry a prefix. */
  idPrefix: string;
  onSubmit: (playlistId: string, patch: PlaylistPatch) => string;
  onSaved: (message: string) => void;
  onCancel: () => void;
}

/** Playlist edit form; shared by the library detail and the list view. */
export function PlaylistEditForm({
  playlist,
  idPrefix,
  onSubmit,
  onSaved,
  onCancel,
}: PlaylistEditFormProps) {
  const { t } = useI18n();
  const [editName, setEditName] = useState(playlist.name);
  const [nameDirty, setNameDirty] = useState(false);
  const [editCover, setEditCover] = useState<string | null>(null);
  const [editRemoveCover, setEditRemoveCover] = useState(false);
  const [editFeedback, setEditFeedback] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  // Focus enters the inline dialog and returns to the control that opened it.
  useEffect(() => {
    const active = document.activeElement;
    returnFocusRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    nameInputRef.current?.focus({ preventScroll: true });
    return () => {
      const target = returnFocusRef.current;
      if (target && document.contains(target)) target.focus({ preventScroll: true });
    };
  }, []);

  // A sync can rename the list while the form is open. A pristine form follows
  // it instead of writing the stale name back on save.
  useEffect(() => {
    if (!nameDirty) setEditName(playlist.name);
  }, [playlist.name, nameDirty]);

  const handleEditCoverChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    void readCoverAsDataUrl(file).then((dataUrl) => {
      if (!dataUrl) return;
      setEditCover(dataUrl);
      setEditRemoveCover(false);
    });
  };

  const handleEditSubmit = (e: FormEvent) => {
    e.preventDefault();
    const patch: PlaylistPatch = {};
    if (nameDirty && editName.trim() !== playlist.name) patch.name = editName;
    if (editRemoveCover) patch.removeCover = true;
    else if (editCover !== null) patch.cover = editCover;
    if (Object.keys(patch).length === 0) {
      onCancel();
      return;
    }
    const message = onSubmit(playlist.id, patch);
    if (
      message === t.playlists.emptyName ||
      message === t.playlists.duplicateName
    ) {
      setEditFeedback(message);
      return;
    }
    onSaved(message);
  };

  const coverInputId = `${idPrefix}-playlist-cover`;
  const nameInputId = `${idPrefix}-playlist-name`;
  return (
    <div
      role="dialog"
      aria-label={t.playlistPanel.editMenuTitle}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
      className="mt-3 w-full max-w-md rounded-lg border border-[#282828] bg-[#282828] p-4 shadow-xl"
    >
      <p className="text-sm font-bold text-white">
        {t.playlistPanel.editMenuTitle}
      </p>
      <div className="mt-3 flex items-center gap-3">
        <img
          src={playlistArtwork({
            id: playlist.id,
            cover: editCover ?? (editRemoveCover ? undefined : playlist.cover),
          })}
          alt=""
          className="h-16 w-16 shrink-0 rounded object-cover"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="text-sm text-[#B3B3B3]">
            {t.playlistPanel.coverLabel}
          </span>
          <label
            htmlFor={coverInputId}
            className="inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-lg border border-[#282828] bg-[#181818] px-3 text-sm text-[#B3B3B3] hover:text-white focus-within:outline-2 focus-within:outline-[#1DB954]"
          >
            {t.playlistPanel.coverChoose}
          </label>
          <input
            id={coverInputId}
            type="file"
            accept="image/*"
            onChange={handleEditCoverChange}
            className="sr-only"
          />
          {playlist.cover && !editRemoveCover && editCover === null && (
            <button
              type="button"
              onClick={() => setEditRemoveCover(true)}
              className="text-left text-sm text-[#B3B3B3] underline hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            >
              {t.playlistPanel.removeCover}
            </button>
          )}
        </div>
      </div>
      <form onSubmit={handleEditSubmit} className="mt-3 flex flex-col gap-2">
        <label htmlFor={nameInputId} className="text-sm text-[#B3B3B3]">
          {t.playlistPanel.nameLabel}
        </label>
        <input
          id={nameInputId}
          ref={nameInputRef}
          type="text"
          value={editName}
          maxLength={60}
          onChange={(e) => {
            setNameDirty(true);
            setEditName(e.target.value);
          }}
          placeholder={t.playlistPanel.namePlaceholder}
          autoComplete="off"
          className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-[#282828] bg-[#181818] px-3 text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        />
        {editFeedback && (
          <p role="status" className="text-sm text-[#B3B3B3]">
            {editFeedback}
          </p>
        )}
        <div className="mt-1 flex gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="flex min-h-[44px] flex-1 items-center justify-center rounded-full px-4 text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
          >
            {t.playlistPanel.cancel}
          </button>
          <button
            type="submit"
            className="flex min-h-[44px] flex-1 items-center justify-center rounded-full bg-white px-4 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
          >
            {t.playlistPanel.save}
          </button>
        </div>
      </form>
    </div>
  );
}

interface PlaylistAddSongsProps {
  playlist: Playlist;
  allTracks: Track[];
  onAddToPlaylist: (playlistId: string, trackId: string) => string;
  onAdded: (message: string) => void;
  onClose: () => void;
}

/** Bulk song-add panel; shared by the library row and the list view. */
export function PlaylistAddSongs({
  playlist,
  allTracks,
  onAddToPlaylist,
  onAdded,
  onClose,
}: PlaylistAddSongsProps) {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  // A big library must not be written to the DOM in one go: the scroll box is
  // only 256px tall, so render the first page and let the rest be opted into.
  const [visibleCount, setVisibleCount] = useState(ADD_SONGS_PAGE);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
  }, []);

  const toggle = (trackId: string) => {
    setSelected((prev) =>
      prev.includes(trackId) ? prev.filter((id) => id !== trackId) : [...prev, trackId],
    );
  };

  const matches = query.trim()
    ? allTracks.filter((track) => textIncludes(`${track.title} ${track.artist}`, query))
    : allTracks;
  const candidates = matches.slice(0, visibleCount);
  const remaining = matches.length - candidates.length;
  const tracksById = useMemo(
    () => new Map(allTracks.map((track) => [track.id, track])),
    [allTracks],
  );
  // Selection is derived against the live playlist: a song added from another
  // panel must not stay "selected" and produce a "0 songs added" result.
  const addableSelected = selected.filter((id) => {
    const track = tracksById.get(id);
    return track ? !resolvePlaylistMembership(playlist, track).contains : false;
  });

  const commit = () => {
    const fresh = addableSelected;
    for (const id of fresh) onAddToPlaylist(playlist.id, id);
    const message =
      locale === "en" && fresh.length === 1
        ? `1 song added to "${playlist.name}".`
        : t.playlistPanel.addedBulk({ name: playlist.name, count: fresh.length });
    onAdded(message);
    onClose();
  };

  return (
    <div
      className="rounded-lg bg-[#181818] p-3"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <input
        ref={searchRef}
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t.playlistPanel.addSongsSearch}
        aria-label={t.playlistPanel.addSongsSearch}
        autoComplete="off"
        className="min-h-[44px] w-full rounded-lg border border-[#282828] bg-[#121212] px-3 text-sm text-white placeholder:text-[#B3B3B3]/70 focus:outline-3 focus:outline-[#444444] focus:ring-0"
      />
      {candidates.length === 0 ? (
        <p className="px-1 py-3 text-sm text-[#B3B3B3]">
          {t.playlistPanel.addSongsEmpty}
        </p>
      ) : (
        <ul className="plk-scroll mt-2 flex max-h-64 flex-col gap-1 overflow-y-auto">
          {candidates.map((track) => {
            const contained = resolvePlaylistMembership(playlist, track).contains;
            const checked = contained || selected.includes(track.id);
            return (
              <li key={track.id}>
                <label className={`plk-check flex min-h-[56px] w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-[#282828] ${contained ? "opacity-60" : ""}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={contained}
                    onChange={() => toggle(track.id)}
                    aria-label={track.title}
                    className="sr-only"
                  />
                  <span aria-hidden="true" className="plk-check-box">
                    <CheckIcon className="h-4 w-4 text-black" />
                  </span>
                  {track.cover ? (
                    <img
                      src={track.cover}
                      alt=""
                      loading="lazy"
                      className="h-10 w-10 shrink-0 rounded object-cover"
                    />
                  ) : null}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-white">
                      {track.title}
                    </span>
                    <span className="block truncate text-xs text-[#B3B3B3]">
                      {track.artist}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {remaining > 0 && (
        <button
          type="button"
          onClick={() => setVisibleCount((count) => count + ADD_SONGS_PAGE)}
          className="mt-2 flex min-h-[44px] w-full items-center justify-center rounded-lg text-sm font-semibold text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        >
          {t.playlistPanel.showMore({ count: remaining })}
        </button>
      )}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={onClose}
          className="flex min-h-[44px] flex-1 items-center justify-center rounded-full px-4 text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
        >
          {t.playlistPanel.cancel}
        </button>
        <button
          type="button"
          disabled={addableSelected.length === 0}
          onClick={commit}
          className="flex min-h-[44px] flex-1 items-center justify-center rounded-full bg-white px-4 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:scale-100"
        >
          {t.playlistPanel.addSongsAdd({ count: addableSelected.length })}
        </button>
      </div>
    </div>
  );
}

export function PlaylistPanel({
  playlists,
  selectedPlaylistId,
  tracksById,
  playlistTotalSeconds,
  onSelect,
  onCreate,
  onDelete,
  onAddToPlaylist,
}: PlaylistPanelProps) {
  const [name, setName] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [addFeedback, setAddFeedback] = useState<{
    playlistId: string;
    message: string;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [coverPreview, setCoverPreview] = useState<string | null>(null);
  const [addSongsFor, setAddSongsFor] = useState<string | null>(null);

  // The new-list form, the add-songs panel and the inline delete question are
  // back levels: back closes the top one exactly like its Cancel button.
  useNavLayer("playlist-panel-new", menuOpen, () => setMenuOpen(false));
  useNavLayer("playlist-panel-add", addSongsFor !== null, () => setAddSongsFor(null));
  useNavLayer("playlist-panel-delete", confirmDeleteId !== null, () => cancelDelete());
  const { locale, t } = useI18n();
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const newListButtonRef = useRef<HTMLButtonElement | null>(null);
  const listTitleRef = useRef<HTMLHeadingElement | null>(null);
  const addSongsTriggerRef = useRef<HTMLElement | null>(null);
  const addSongsReturnRef = useRef<string | null>(null);
  const deleteButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const deleteFocusReturnIdRef = useRef<string | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasMenuOpen = useRef(false);

  const allTracks = useMemo(() => [...tracksById.values()], [tracksById]);

  const openAddSongs = (playlistId: string, trigger: HTMLElement | null) => {
    if (addSongsFor === playlistId) {
      setAddSongsFor(null);
      return;
    }
    addSongsTriggerRef.current = trigger;
    addSongsReturnRef.current = playlistId;
    setAddFeedback(null);
    setAddSongsFor(playlistId);
  };

  // Opening the menu moves focus to the name input; closing it returns focus
  // to the + button instead of dropping it on the body.
  useEffect(() => {
    if (menuOpen) {
      nameInputRef.current?.focus();
    } else if (wasMenuOpen.current) {
      newListButtonRef.current?.focus({ preventScroll: true });
    }
    wasMenuOpen.current = menuOpen;
  }, [menuOpen]);

  // Same focus contract for the add-songs panel.
  useEffect(() => {
    if (addSongsFor !== null) return;
    if (addSongsReturnRef.current === null) return;
    addSongsReturnRef.current = null;
    addSongsTriggerRef.current?.focus({ preventScroll: true });
  }, [addSongsFor]);

  useEffect(() => {
    if (confirmDeleteId !== null) {
      confirmButtonRef.current?.focus({ preventScroll: true });
      return;
    }
    const returnId = deleteFocusReturnIdRef.current;
    if (returnId === null) return;
    deleteFocusReturnIdRef.current = null;
    deleteButtonRefs.current.get(returnId)?.focus({ preventScroll: true });
  }, [confirmDeleteId]);

  const closeMenu = () => {
    setMenuOpen(false);
    setName("");
    setCoverPreview(null);
    setFeedback(null);
  };

  const handleToggleMenu = () => {
    if (menuOpen) {
      closeMenu();
    } else {
      setMenuOpen(true);
      setFeedback(null);
    }
  };

  const handleCoverChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    void readCoverAsDataUrl(file).then((dataUrl) => {
      if (dataUrl) setCoverPreview(dataUrl);
    });
  };

  const handleMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      closeMenu();
    }
  };

  const handleMenuSubmit = (e: FormEvent) => {
    e.preventDefault();
    const message = onCreate(name, coverPreview ?? undefined);
    if (
      message === t.playlists.emptyName ||
      message === t.playlists.duplicateName
    ) {
      setFeedback(message);
      return;
    }
    // On successful creation close the menu, reset the inputs; the info
    // message shows under the list header.
    setFeedback(message);
    setMenuOpen(false);
    setName("");
    setCoverPreview(null);
  };

  function cancelDelete() {
    setConfirmDeleteId(null);
  }

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="playlist-list-title">
        <div>
          <div className="flex items-center gap-2">
            <h2
              id="playlist-list-title"
              ref={listTitleRef}
              tabIndex={-1}
              className="text-xl font-bold text-white focus-visible:outline-2 focus-visible:outline-[#1DB954] sm:text-2xl"
            >
              {t.playlistPanel.listTitle({ count: playlists.length })}
            </h2>
            <button
              type="button"
              ref={newListButtonRef}
              onClick={handleToggleMenu}
              aria-label={t.playlistPanel.newPlaylist}
              aria-expanded={menuOpen}
              className="flex h-11 w-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-white text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
            >
              <PlusIcon className="h-5 w-5" />
            </button>
          </div>
          {menuOpen && (
            <div
              role="dialog"
              aria-label={t.playlistPanel.menuTitle}
              onKeyDown={handleMenuKeyDown}
              className="mt-2 w-full max-w-md rounded-lg border border-[#282828] bg-[#282828] p-4 shadow-xl"
            >
              <p className="text-sm font-bold text-white">
                {t.playlistPanel.menuTitle}
              </p>
              <div className="mt-3 flex flex-col gap-2">
                <span className="text-sm text-[#B3B3B3]">
                  {t.playlistPanel.coverLabel}
                </span>
                <label
                  htmlFor="new-playlist-cover"
                  className="inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-lg border border-[#282828] bg-[#181818] px-3 text-sm text-[#B3B3B3] hover:text-white focus-within:outline-2 focus-within:outline-[#1DB954]"
                >
                  {t.playlistPanel.coverChoose}
                </label>
                <input
                  id="new-playlist-cover"
                  type="file"
                  accept="image/*"
                  onChange={handleCoverChange}
                  className="sr-only"
                />
                {coverPreview && (
                  <img
                    src={coverPreview}
                    alt=""
                    className="h-16 w-16 rounded object-cover"
                  />
                )}
              </div>
              <form
                onSubmit={handleMenuSubmit}
                className="mt-3 flex flex-col gap-2"
              >
                <label
                  htmlFor="new-playlist-name"
                  className="text-sm text-[#B3B3B3]"
                >
                  {t.playlistPanel.nameLabel}
                </label>
                <input
                  ref={nameInputRef}
                  id="new-playlist-name"
                  type="text"
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t.playlistPanel.namePlaceholder}
                  autoComplete="off"
                  className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-[#282828] bg-[#181818] px-3 text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                />
                {feedback && (
                  <p role="status" className="text-sm text-[#B3B3B3]">
                    {feedback}
                  </p>
                )}
                <div className="mt-1 flex gap-2">
                  <button
                    type="button"
                    onClick={closeMenu}
                    className="flex min-h-[44px] flex-1 items-center justify-center rounded-full px-4 text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  >
                    {t.playlistPanel.cancel}
                  </button>
                  <button
                    type="submit"
                    className="flex min-h-[44px] flex-1 items-center justify-center rounded-full bg-white px-4 text-sm font-bold text-black transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
                  >
                    {t.playlistPanel.create}
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
        {!menuOpen && feedback && (
          <p role="status" className="mt-2 text-sm text-[#B3B3B3]">
            {feedback}
          </p>
        )}
        {playlists.length === 0 ? (
          <p className="mt-2 text-[15px] text-[#B3B3B3]">
            {t.playlistPanel.emptyLists}
          </p>
        ) : (
          <ul className="mt-4 flex flex-col gap-2">
            {playlists.map((p) => {
              const active = p.id === selectedPlaylistId;
              const confirming = confirmDeleteId === p.id;
              const adding = addSongsFor === p.id;
              const totalDuration = formatTotalDuration(playlistTotalSeconds.get(p.id) ?? 0, locale);
              const visibleCount = visiblePlaylistTrackCount(p, tracksById);
              return (
                <li
                  key={p.id}
                  className={`flex flex-col rounded-lg px-3 py-2 transition-colors ${
                    active ? "bg-[#282828]" : "hover:bg-[#282828]/60"
                  }`}
                >
                  <div className="flex min-h-[64px] items-center gap-3">
                    <button
                      type="button"
                      onClick={() => onSelect(p.id)}
                      aria-current={active ? "page" : undefined}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      <img
                        src={playlistArtwork(p)}
                        alt=""
                        loading="lazy"
                        className="h-12 w-12 shrink-0 rounded object-cover"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[15px] font-medium text-white">
                          {p.name}
                        </span>
                        <span className="truncate text-sm text-[#B3B3B3]">
                          {t.playlistPanel.trackCount({ count: visibleCount })}
                          {totalDuration && (
                            <>
                              {" "}
                              {totalDuration}
                            </>
                          )}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={(event) => openAddSongs(p.id, event.currentTarget)}
                      aria-expanded={adding}
                      aria-label={`${t.playlistPanel.addSongs}: ${p.name}`}
                      title={t.playlistPanel.addSongs}
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] hover:bg-[#282828] hover:text-white"
                    >
                      <PlusIcon className="h-5 w-5" />
                    </button>
                    {confirming ? (
                      <span
                        role="alertdialog"
                        aria-label={t.playlistPanel.confirmDelete}
                        className="flex shrink-0 items-center gap-2"
                      >
                        <span className="text-xs text-[#B3B3B3]">{t.playlistPanel.confirmDelete}</span>
                        <button
                          type="button"
                          ref={confirmButtonRef}
                          onClick={() => {
                            onDelete(p.id);
                            deleteFocusReturnIdRef.current = null;
                            setConfirmDeleteId(null);
                            listTitleRef.current?.focus({ preventScroll: true });
                          }}
                          className="min-h-[44px] rounded-full bg-[#E22134] px-4 text-xs font-bold text-white transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#E22134]"
                        >
                          {t.playlistPanel.confirmYes}
                        </button>
                        <button
                          type="button"
                          onClick={cancelDelete}
                          className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                        >
                          {t.playlistPanel.confirmCancel}
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        ref={(node) => {
                          if (node) deleteButtonRefs.current.set(p.id, node);
                          else deleteButtonRefs.current.delete(p.id);
                        }}
                        onClick={() => {
                          deleteFocusReturnIdRef.current = p.id;
                          setConfirmDeleteId(p.id);
                        }}
                        aria-label={t.playlistPanel.deleteList({ name: p.name })}
                        title={t.playlistPanel.deleteListTitle}
                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        <TrashIcon className="h-5 w-5" />
                      </button>
                    )}
                  </div>
                  {adding && (
                    <div className="mt-2">
                      <PlaylistAddSongs
                        key={p.id}
                        playlist={p}
                        allTracks={allTracks}
                        onAddToPlaylist={onAddToPlaylist}
                        onAdded={(message) =>
                          setAddFeedback({ playlistId: p.id, message })
                        }
                        onClose={() => setAddSongsFor(null)}
                      />
                    </div>
                  )}
                  {addFeedback?.playlistId === p.id && (
                    <p role="status" className="mt-2 text-sm text-[#B3B3B3]">
                      {addFeedback.message}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
