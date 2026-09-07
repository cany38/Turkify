"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import type { LocalTrack, MainView, Track } from "../lib/types";
import { LIBRARY_TRACKS, toTurkishLower } from "../data/tracks";
import { useLibrary } from "../hooks/use-library";
import { useAudioPlayer } from "../hooks/use-audio-player";
import { Navigation } from "./navigation";
import { TrackList } from "./track-list";
import { Player } from "./player";
import { PlaylistPanel } from "./playlist-panel";
import { MusicIcon, SearchIcon, UploadIcon } from "./icons";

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

export function TurkifyApp() {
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
      const title = file.name.replace(/\.[^.]+$/, "").trim() || "Adsız kayıt";
      added.push({
        id: `local-${base}-${i}-${Math.floor(Math.random() * 10000)}`,
        title: title.slice(0, 80),
        artist: "Yerel dosya",
        album: "Cihazımdan",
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
        `${added.length} ses dosyası eklendi. Liste “Kitaplığım” bölümünde.`,
      );
    }
    if (rejected.length > 0) {
      setFileError(
        `Desteklenmeyen dosya: ${rejected.slice(0, 3).join(", ")}. Yalnızca ses dosyası seç.`,
      );
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [localTracks.length]);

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
    const q = toTurkishLower(query.trim());
    if (q.length === 0) return null;
    return allTracks.filter(
      (t) =>
        toTurkishLower(t.title).includes(q) ||
        toTurkishLower(t.artist).includes(q),
    );
  }, [query, allTracks]);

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
          <p className="flex min-h-[56px] items-center text-lg font-bold">
            Turkify
          </p>
        </header>

        <main className="mx-auto w-full max-w-6xl min-w-0 flex-1 px-4 pt-4 pb-48 sm:px-6 sm:pt-8 md:pb-32">
          {view === "home" && (
            <div className="flex flex-col gap-8">
              <section aria-labelledby="home-title">
                <p className="text-sm text-[#B3B3B3]">
                  Yerel kütüphane • kendi müzik dosyalarından oluşuyor
                </p>
                <h1
                  id="home-title"
                  className="mt-1 text-3xl font-bold tracking-tight sm:text-4xl"
                >
                  İyi akşamlar
                </h1>
                <h2 className="mt-6 text-xl font-bold sm:text-2xl">Öne çıkanlar</h2>
                <ul className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                  {LIBRARY_TRACKS.slice(0, 4).map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        onClick={() => playInContext(LIBRARY_TRACKS, t)}
                        aria-label={`${t.title} parçasını çal`}
                        title={`${t.title} parçasını çal`}
                        className="flex w-full flex-col gap-2 rounded-lg p-2 text-left transition-colors hover:bg-[#282828]/60 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        <Image
                          src={t.cover}
                          alt={`${t.album} kapağı`}
                          width={300}
                          height={300}
                          className="aspect-square w-full rounded-lg object-cover"
                        />
                        <span className="truncate text-[15px] font-medium">{t.title}</span>
                        <span className="truncate text-sm text-[#B3B3B3]">{t.artist}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>

              <section aria-labelledby="home-all-title">
                <h2 id="home-all-title" className="text-xl font-bold sm:text-2xl">
                  Tüm parçalar
                </h2>
                <div className="mt-2">
                  <TrackList
                    tracks={LIBRARY_TRACKS}
                    likedIds={library.likedIds}
                    currentTrackId={player.currentTrackId}
                    isPlaying={player.isPlaying}
                    playlists={library.playlists}
                    emptyMessage="Parça yok."
                    onPlay={(t) => playInContext(LIBRARY_TRACKS, t)}
                    onToggleLike={library.toggleLike}
                    onAddToPlaylist={addToPlaylistMessage}
                  />
                </div>
              </section>

              {localTracks.length > 0 && (
                <section aria-labelledby="home-local-title">
                  <h2 id="home-local-title" className="text-xl font-bold sm:text-2xl">
                    Senin dosyaların
                  </h2>
                  <div className="mt-2">
                    <TrackList
                      tracks={localTracks}
                      likedIds={library.likedIds}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage="Henüz dosya eklemedin."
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
                  Ara
                </h1>
                <form
                  role="search"
                  onSubmit={(e) => e.preventDefault()}
                  className="mt-4 flex max-w-xl items-center gap-2 rounded-full border border-[#282828] bg-[#181818] px-4 focus-within:border-[#B3B3B3]"
                >
                  <SearchIcon className="h-5 w-5 shrink-0 text-[#B3B3B3]" />
                  <label htmlFor="search-input" className="sr-only">
                    Parça ya da sanatçı ara
                  </label>
                  <input
                    id="search-input"
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Parça ya da sanatçı yaz…"
                    autoComplete="off"
                    className="min-h-[44px] min-w-0 flex-1 bg-transparent text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus:outline-none"
                  />
                  {query.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label="Aramayı temizle"
                      className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      Temizle
                    </button>
                  )}
                </form>
              </section>
              <section aria-labelledby="search-results-title" aria-live="polite">
                <h2 id="search-results-title" className="text-xl font-bold sm:text-2xl">
                  {searchResults === null
                    ? "Ne dinlemek istersin?"
                    : `${searchResults.length} sonuç`}
                </h2>
                {searchResults === null ? (
                  <p className="mt-2 flex items-center gap-2 text-[15px] text-[#B3B3B3]">
                    <MusicIcon className="h-5 w-5 shrink-0" />
                    Sevdiğin parçayı ya da sanatçıyı yaz, listeden seçip dinle.
                  </p>
                ) : (
                  <div className="mt-2">
                    <TrackList
                      tracks={searchResults}
                      likedIds={library.likedIds}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage={`“${query.trim()}” için sonuç yok. Başka bir parça ya da sanatçı dene.`}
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
                  Kitaplığım
                </h1>
                <p className="mt-2 max-w-2xl text-[15px] text-[#B3B3B3]">
                  Kendi ses dosyalarını bu cihaza ekle. Dosyalar dışarı gönderilmez;
                  sayfayı yenileyince listeden kalkar, dinlemek için tekrar seçmen gerekir.
                </p>
                <div className="mt-4 flex flex-col gap-2">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <label
                      htmlFor="local-files"
                      className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-full bg-white px-6 text-sm font-bold text-black transition-transform hover:scale-105 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#1DB954]"
                    >
                      <UploadIcon className="h-5 w-5" />
                      Ses dosyası seç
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
                      Birden fazla dosya seçebilirsin.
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
                  Cihazımdaki dosyalar ({localTracks.length})
                </h2>
                {localTracks.length === 0 ? (
                  <p className="mt-2 text-[15px] text-[#B3B3B3]">
                    Henüz dosya yok. Yukarıdan seç, liste burada görünsün.
                  </p>
                ) : (
                  <div className="mt-2">
                    <TrackList
                      tracks={localTracks}
                      likedIds={library.likedIds}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage="Henüz dosya yok."
                      onPlay={(t) => playInContext(localTracks, t)}
                      onToggleLike={library.toggleLike}
                      onAddToPlaylist={addToPlaylistMessage}
                    />
                    <ul className="mt-2 flex flex-col gap-1" aria-label="Yerel dosya yönetimi">
                      {localTracks.map((t) => (
                        <li key={`manage-${t.id}`} className="flex items-center gap-2 px-2 sm:px-4">
                          <span className="min-w-0 flex-1 truncate text-xs text-[#B3B3B3]">
                            {t.fileName ?? t.title} • oturumluk kayıt
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRemoveLocal(t.id)}
                            aria-label={`${t.title} dosyasını kaldır`}
                            className="flex min-h-[44px] items-center rounded-full px-3 text-xs text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                          >
                            Kaldır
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
                  Beğendiklerim
                </h1>
                <p className="mt-2 text-[15px] text-[#B3B3B3]">
                  {likedTracks.length} parça • beğeniler bu cihazda saklanır
                </p>
                <div className="mt-4">
                  <TrackList
                    tracks={likedTracks}
                    likedIds={library.likedIds}
                    currentTrackId={player.currentTrackId}
                    isPlaying={player.isPlaying}
                    playlists={library.playlists}
                    emptyMessage="Henüz beğendiğin parça yok. Kalp simgesine dokunarak ekle."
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
                  {selectedPlaylist ? selectedPlaylist.name : "Liste"}
                </h1>
                {!selectedPlaylist ? (
                  <p className="mt-2 text-[15px] text-[#B3B3B3]">
                    Liste bulunamadı. Kitaplıktan bir liste seç.
                  </p>
                ) : (
                  <>
                    <p className="mt-2 text-[15px] text-[#B3B3B3]">
                      {selectedPlaylistTracks.length} parça
                    </p>
                    <div className="mt-4">
                      <TrackList
                        tracks={selectedPlaylistTracks}
                        likedIds={library.likedIds}
                        currentTrackId={player.currentTrackId}
                        isPlaying={player.isPlaying}
                        playlists={library.playlists}
                        emptyMessage="Bu liste boş. Parça satırlarındaki + düğmesiyle ekle."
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
      />
    </div>
  );
}
