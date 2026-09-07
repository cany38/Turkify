"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Image from "next/image";
import type { LocalTrack, MainView, Track } from "../lib/types";
import { getTimeBasedGreeting } from "../lib/i18n";
import { LIBRARY_TRACKS, toLocaleLower } from "../data/tracks";
import { useLibrary } from "../hooks/use-library";
import { useAudioPlayer } from "../hooks/use-audio-player";
import { LocaleSwitcher, useI18n } from "./locale-provider";
import { Navigation } from "./navigation";
import { TrackList } from "./track-list";
import { Player } from "./player";
import { PlaylistPanel } from "./playlist-panel";
import { MusicIcon, SearchIcon, TurkifyLogo, UploadIcon } from "./icons";

const LOCAL_COVERS = [
  "/covers/demo-01.svg",
  "/covers/demo-02.svg",
  "/covers/demo-03.svg",
  "/covers/demo-04.svg",
  "/covers/demo-05.svg",
  "/covers/demo-06.svg",
  "/covers/demo-07.svg",
  "/covers/demo-08.svg",
  "/covers/demo-09.svg",
  "/covers/demo-10.svg",
];

const AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|aac|flac|webm|opus)$/i;

/**
 * Kütüphane parçaları kök-göreli `url` taşır (`/audio/...`). Çalar hook'u
 * kapsam dışı olduğu için ses kaynağını `objectUrl` alanından okur; bu yüzden
 * oynatma sınırında kütüphane kaydı, aynı ses baytlarına işaret eden bir
 * `objectUrl` görünümüne çevrilir. Bayt kopyası yok, revoke yok (blob değil,
 * kalıcı yol). Yerel dosyalar aynen geçer.
 */
function toPlayerTrack(track: Track): Track {
  if (track.source === "local") return track;
  const { url, ...rest } = track;
  return { ...rest, source: "local" as const, objectUrl: url };
}

function subscribeGreetingHour(onStoreChange: () => void): () => void {
  const handleVisibility = () => {
    if (document.visibilityState === "visible") {
      onStoreChange();
    }
  };
  document.addEventListener("visibilitychange", handleVisibility);
  return () => {
    document.removeEventListener("visibilitychange", handleVisibility);
  };
}

function getGreetingHourSnapshot(): number {
  return new Date().getHours();
}

function getGreetingHourServerSnapshot(): null {
  return null;
}

export function TurkifyApp() {
  const { locale, t } = useI18n();
  const [view, setView] = useState<MainView>("home");
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [localTracks, setLocalTracks] = useState<LocalTrack[]>([]);
  const [fileFeedback, setFileFeedback] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const localUrlsRef = useRef(new Map<string, string>());

  const library = useLibrary();

  const handleLocalDuration = useCallback((trackId: string, seconds: number) => {
    setLocalTracks((prev) =>
      prev.map((t) =>
        t.id === trackId && !(t.duration > 0) ? { ...t, duration: seconds } : t,
      ),
    );
  }, []);

  const player = useAudioPlayer({ onLocalDuration: handleLocalDuration });

  const allTracks = useMemo<Track[]>(
    () => [...LIBRARY_TRACKS, ...localTracks],
    [localTracks],
  );

  const tracksById = useMemo(() => {
    const map = new Map<string, Track>();
    for (const t of allTracks) map.set(t.id, t);
    return map;
  }, [allTracks]);

  // Oturumluk object URL'leri registry ile takip edip kapatirken temizle.
  useEffect(() => {
    const registry = localUrlsRef.current;
    return () => {
      for (const url of registry.values()) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // yok say
        }
      }
      registry.clear();
    };
  }, []);

  const handleNavigate = useCallback((next: MainView, playlistId?: string | null) => {
    setView(next);
    if (next === "playlist") {
      setSelectedPlaylistId(playlistId ?? null);
    }
  }, []);

  const handleFiles = useCallback((files: FileList | null) => {
    setFileFeedback(null);
    setFileError(null);
    if (!files || files.length === 0) return;
    const added: LocalTrack[] = [];
    const rejected: string[] = [];
    const base = Date.now();
    Array.from(files).forEach((file, i) => {
      const typeOk = file.type ? file.type.startsWith("audio/") : AUDIO_EXT.test(file.name);
      if (!typeOk) {
        rejected.push(file.name);
        return;
      }
      const title = file.name.replace(/\.[^.]+$/, "").trim() || t.files.untitled;
      added.push({
        id: `local-${base}-${i}-${Math.floor(Math.random() * 10000)}`,
        title: title.slice(0, 80),
        artist: t.files.localArtist,
        album: t.files.localAlbum,
        duration: 0,
        cover: LOCAL_COVERS[(localTracks.length + added.length) % LOCAL_COVERS.length] ?? "/covers/demo-01.svg",
        source: "local",
        objectUrl: URL.createObjectURL(file),
        fileName: file.name,
      });
    });
    if (added.length > 0) {
      for (const t of added) {
        if (t.objectUrl) localUrlsRef.current.set(t.id, t.objectUrl);
      }
      setLocalTracks((prev) => [...prev, ...added]);
      setFileFeedback(
        t.files.added({ count: added.length }),
      );
    }
    if (rejected.length > 0) {
      setFileError(
        t.files.unsupported({ names: rejected.slice(0, 3).join(", ") }),
      );
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [localTracks.length, t]);

  const handleRemoveLocal = useCallback(
    (trackId: string) => {
      const url = localUrlsRef.current.get(trackId);
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // yok say
        }
        localUrlsRef.current.delete(trackId);
      }
      setLocalTracks((prev) => prev.filter((t) => t.id !== trackId));
      player.removeTrack(trackId);
      library.detachTrackEverywhere(trackId);
    },
    [library, player],
  );

  const playInContext = useCallback(
    (context: Track[], track: Track) => {
      player.playTracks(context.map(toPlayerTrack), track.id);
    },
    [player],
  );

  const addToPlaylistMessage = useCallback(
    (playlistId: string, trackId: string): string => {
      const result = library.addTrackToPlaylist(playlistId, trackId);
      return result.message;
    },
    [library],
  );

  const searchResults = useMemo(() => {
    const q = toLocaleLower(query.trim(), locale);
    if (q.length === 0) return null;
    return allTracks.filter(
      (tr) =>
        toLocaleLower(tr.title, locale).includes(q) ||
        toLocaleLower(tr.artist, locale).includes(q),
    );
  }, [query, allTracks, locale]);

  const likedTracks = useMemo(
    () =>
      library.likedIds
        .map((id) => tracksById.get(id))
        .filter((t): t is Track => t !== undefined),
    [library.likedIds, tracksById],
  );

  const selectedPlaylist = useMemo(
    () => library.playlists.find((p) => p.id === selectedPlaylistId) ?? null,
    [library.playlists, selectedPlaylistId],
  );

  const selectedPlaylistTracks = useMemo(() => {
    if (!selectedPlaylist) return [];
    return selectedPlaylist.trackIds
      .map((id) => tracksById.get(id))
      .filter((t): t is Track => t !== undefined);
  }, [selectedPlaylist, tracksById]);

  // Hydration guvenligi: ilk render notr selamlama gosterir; cihazin yerel
  // saati istemcide okunup uygulanir.
  const greetingHour = useSyncExternalStore(
    subscribeGreetingHour,
    getGreetingHourSnapshot,
    getGreetingHourServerSnapshot,
  );

  const greeting =
    greetingHour === null
      ? t.home.greeting.neutral
      : getTimeBasedGreeting(t, greetingHour);

  return (
    <div className="flex min-h-dvh bg-[#121212] text-white">
      <Navigation
        view={view}
        playlists={library.playlists}
        selectedPlaylistId={selectedPlaylistId}
        likedCount={library.likedIds.length}
        onNavigate={handleNavigate}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobil üst bar */}
        <header className="sticky top-0 z-20 flex items-center gap-2 bg-[#121212]/95 px-4 pt-[env(safe-area-inset-top)] backdrop-blur md:hidden">
          <p className="flex min-h-[56px] items-center gap-2 text-lg font-bold">
            <TurkifyLogo className="h-6 w-6 shrink-0" />
            Turkify
          </p>
        </header>

        <main className="mx-auto w-full max-w-6xl min-w-0 flex-1 px-4 pt-4 pb-48 sm:px-6 sm:pt-8 md:pb-32">
          {view === "home" && (
            <div className="flex flex-col gap-8">
              <section aria-labelledby="home-title">
                <p className="text-sm text-[#B3B3B3]">
                  {t.home.eyebrow}
                </p>
                <h1
                  id="home-title"
                  className="mt-1 text-3xl font-bold tracking-tight sm:text-4xl"
                >
                  {greeting}
                </h1>
                <h2 className="mt-6 text-xl font-bold sm:text-2xl">{t.home.featured}</h2>
                <ul className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                  {LIBRARY_TRACKS.slice(0, 4).map((track) => (
                    <li key={track.id}>
                      <button
                        type="button"
                        onClick={() => playInContext(LIBRARY_TRACKS, track)}
                        aria-label={t.home.playTrack({ title: track.title })}
                        title={t.home.playTrack({ title: track.title })}
                        className="flex w-full flex-col gap-2 rounded-lg p-2 text-left transition-colors hover:bg-[#282828]/60 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        <Image
                          src={track.cover}
                          alt={t.home.coverAlt({ album: track.album })}
                          width={300}
                          height={300}
                          className="aspect-square w-full rounded-lg object-cover"
                        />
                        <span className="truncate text-[15px] font-medium">{track.title}</span>
                        <span className="truncate text-sm text-[#B3B3B3]">{track.artist}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>

              <section aria-labelledby="home-all-title">
                <h2 id="home-all-title" className="text-xl font-bold sm:text-2xl">
                  {t.home.allTracks}
                </h2>
                <div className="mt-2">
                  <TrackList
                    tracks={LIBRARY_TRACKS}
                    likedIds={library.likedIds}
                    currentTrackId={player.currentTrackId}
                    isPlaying={player.isPlaying}
                    playlists={library.playlists}
                    emptyMessage={t.home.allEmpty}
                    onPlay={(t) => playInContext(LIBRARY_TRACKS, t)}
                    onToggleLike={library.toggleLike}
                    onAddToPlaylist={addToPlaylistMessage}
                  />
                </div>
              </section>

              {localTracks.length > 0 && (
                <section aria-labelledby="home-local-title">
                  <h2 id="home-local-title" className="text-xl font-bold sm:text-2xl">
                    {t.home.localTitle}
                  </h2>
                  <div className="mt-2">
                    <TrackList
                      tracks={localTracks}
                      likedIds={library.likedIds}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage={t.home.localEmpty}
                      onPlay={(t) => playInContext(localTracks, t)}
                      onToggleLike={library.toggleLike}
                      onAddToPlaylist={addToPlaylistMessage}
                    />
                  </div>
                </section>
              )}
            </div>
          )}

          {view === "search" && (
            <div className="flex flex-col gap-6">
              <section aria-labelledby="search-title">
                <h1 id="search-title" className="text-3xl font-bold tracking-tight sm:text-4xl">
                  {t.search.title}
                </h1>
                <form
                  role="search"
                  onSubmit={(e) => e.preventDefault()}
                  className="mt-4 flex max-w-xl items-center gap-2 rounded-full border border-[#282828] bg-[#181818] px-4 focus-within:border-[#B3B3B3]"
                >
                  <SearchIcon className="h-5 w-5 shrink-0 text-[#B3B3B3]" />
                  <label htmlFor="search-input" className="sr-only">
                    {t.search.inputLabel}
                  </label>
                  <input
                    id="search-input"
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t.search.placeholder}
                    autoComplete="off"
                    className="min-h-[44px] min-w-0 flex-1 bg-transparent text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus:outline-none"
                  />
                  {query.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label={t.search.clearSearch}
                      className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      {t.search.clear}
                    </button>
                  )}
                </form>
              </section>
              <section aria-labelledby="search-results-title" aria-live="polite">
                <h2 id="search-results-title" className="text-xl font-bold sm:text-2xl">
                  {searchResults === null
                    ? t.search.promptTitle
                    : t.search.resultsCount({ count: searchResults.length })}
                </h2>
                {searchResults === null ? (
                  <p className="mt-2 flex items-center gap-2 text-[15px] text-[#B3B3B3]">
                    <MusicIcon className="h-5 w-5 shrink-0" />
                    {t.search.hint}
                  </p>
                ) : (
                  <div className="mt-2">
                    <TrackList
                      tracks={searchResults}
                      likedIds={library.likedIds}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage={t.search.noResults({ query: query.trim() })}
                      onPlay={(t) => playInContext(searchResults, t)}
                      onToggleLike={library.toggleLike}
                      onAddToPlaylist={addToPlaylistMessage}
                    />
                  </div>
                )}
              </section>
            </div>
          )}

          {view === "library" && (
            <div className="flex flex-col gap-8">
              <section aria-labelledby="library-title">
                <h1 id="library-title" className="text-3xl font-bold tracking-tight sm:text-4xl">
                  {t.library.title}
                </h1>
                <p className="mt-2 max-w-2xl text-[15px] text-[#B3B3B3]">
                  {t.library.description}
                </p>
                <div className="mt-4 flex flex-col gap-2">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <label
                      htmlFor="local-files"
                      className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-full bg-white px-6 text-sm font-bold text-black transition-transform hover:scale-105 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#1DB954]"
                    >
                      <UploadIcon className="h-5 w-5" />
                      {t.library.chooseFile}
                    </label>
                    <input
                      ref={fileInputRef}
                      id="local-files"
                      type="file"
                      accept="audio/*"
                      multiple
                      onChange={(e) => handleFiles(e.target.files)}
                      className="sr-only"
                    />
                    <span className="text-sm text-[#B3B3B3]">
                      {t.library.multiHint}
                    </span>
                  </div>
                  {fileFeedback && (
                    <p role="status" className="text-sm text-[#1DB954]">
                      {fileFeedback}
                    </p>
                  )}
                  {fileError && (
                    <p role="alert" className="text-sm text-white">
                      {fileError}
                    </p>
                  )}
                </div>
              </section>

              <section aria-labelledby="library-local-title">
                <h2 id="library-local-title" className="text-xl font-bold sm:text-2xl">
                  {t.library.deviceTitle({ count: localTracks.length })}
                </h2>
                {localTracks.length === 0 ? (
                  <p className="mt-2 text-[15px] text-[#B3B3B3]">
                    {t.library.deviceEmpty}
                  </p>
                ) : (
                  <div className="mt-2">
                    <TrackList
                      tracks={localTracks}
                      likedIds={library.likedIds}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage={t.library.noFiles}
                      onPlay={(t) => playInContext(localTracks, t)}
                      onToggleLike={library.toggleLike}
                      onAddToPlaylist={addToPlaylistMessage}
                    />
                    <ul className="mt-2 flex flex-col gap-1" aria-label={t.library.manageLabel}>
                      {localTracks.map((track) => (
                        <li key={`manage-${track.id}`} className="flex items-center gap-2 px-2 sm:px-4">
                          <span className="min-w-0 flex-1 truncate text-xs text-[#B3B3B3]">
                            {t.library.sessionRow({ name: track.fileName ?? track.title })}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRemoveLocal(track.id)}
                            aria-label={t.library.removeFile({ title: track.title })}
                            className="flex min-h-[44px] items-center rounded-full px-3 text-xs text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                          >
                            {t.library.remove}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              <PlaylistPanel
                playlists={library.playlists}
                selectedPlaylistId={selectedPlaylistId}
                tracksById={tracksById}
                likedIds={library.likedIds}
                currentTrackId={player.currentTrackId}
                isPlaying={player.isPlaying}
                onSelect={setSelectedPlaylistId}
                onCreate={(name) => {
                  const result = library.createPlaylist(name);
                  return result.message;
                }}
                onDelete={library.deletePlaylist}
                onPlay={(t) => playInContext(allTracks, t)}
                onToggleLike={library.toggleLike}
                onAddToPlaylist={addToPlaylistMessage}
                onRemoveFromPlaylist={library.removeTrackFromPlaylist}
              />
            </div>
          )}

          {view === "liked" && (
            <div className="flex flex-col gap-6">
              <section aria-labelledby="liked-title">
                <h1 id="liked-title" className="text-3xl font-bold tracking-tight sm:text-4xl">
                  {t.liked.title}
                </h1>
                <p className="mt-2 text-[15px] text-[#B3B3B3]">
                  {t.liked.subtitle({ count: likedTracks.length })}
                </p>
                <div className="mt-4">
                  <TrackList
                    tracks={likedTracks}
                    likedIds={library.likedIds}
                    currentTrackId={player.currentTrackId}
                    isPlaying={player.isPlaying}
                    playlists={library.playlists}
                    emptyMessage={t.liked.empty}
                    onPlay={(t) => playInContext(likedTracks, t)}
                    onToggleLike={library.toggleLike}
                    onAddToPlaylist={addToPlaylistMessage}
                  />
                </div>
              </section>
            </div>
          )}

          {view === "playlist" && (
            <div className="flex flex-col gap-6">
              <section aria-labelledby="playlist-view-title">
                <h1 id="playlist-view-title" className="text-3xl font-bold tracking-tight sm:text-4xl">
                  {selectedPlaylist ? selectedPlaylist.name : t.playlistView.fallbackTitle}
                </h1>
                {!selectedPlaylist ? (
                  <p className="mt-2 text-[15px] text-[#B3B3B3]">
                    {t.playlistView.notFound}
                  </p>
                ) : (
                  <>
                    <p className="mt-2 text-[15px] text-[#B3B3B3]">
                      {t.playlistView.trackCount({ count: selectedPlaylistTracks.length })}
                    </p>
                    <div className="mt-4">
                      <TrackList
                        tracks={selectedPlaylistTracks}
                        likedIds={library.likedIds}
                        currentTrackId={player.currentTrackId}
                        isPlaying={player.isPlaying}
                        playlists={library.playlists}
                        emptyMessage={t.playlistView.empty}
                        showRemove={{ playlistId: selectedPlaylist.id }}
                        onPlay={(t) => playInContext(selectedPlaylistTracks, t)}
                        onToggleLike={library.toggleLike}
                        onAddToPlaylist={addToPlaylistMessage}
                        onRemoveFromPlaylist={library.removeTrackFromPlaylist}
                      />
                    </div>
                  </>
                )}
              </section>
            </div>
          )}

          {view === "settings" && (
            <div className="flex flex-col gap-6">
              <section aria-labelledby="settings-title">
                <h1 id="settings-title" className="text-3xl font-bold tracking-tight sm:text-4xl">
                  {t.settings.title}
                </h1>
                <h2 className="mt-6 text-xl font-bold sm:text-2xl">
                  {t.settings.languageTitle}
                </h2>
                <p className="mt-2 text-[15px] text-[#B3B3B3]">
                  {t.settings.languageDescription}
                </p>
                <div className="mt-4">
                  <LocaleSwitcher />
                </div>
              </section>
            </div>
          )}
        </main>
      </div>

      <Player
        currentTrack={player.currentTrack}
        isPlaying={player.isPlaying}
        currentTime={player.currentTime}
        duration={player.duration}
        volume={player.volume}
        muted={player.muted}
        playerError={player.playerError}
        canGoNext={player.canGoNext}
        canGoPrev={player.canGoPrev}
        onToggle={player.toggle}
        onSeek={player.seekTo}
        onVolume={player.setVolume}
        onToggleMute={player.toggleMute}
        onNext={player.playNext}
        onPrev={player.playPrev}
        onDismissError={player.dismissError}
        remix={player.remix}
        onRemix={player.setRemix}
      />
    </div>
  );
}
