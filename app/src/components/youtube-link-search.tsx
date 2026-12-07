"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AudioFormat } from "../lib/audio-format";
import type { PodcastQuality } from "../lib/podcast";
import type { ExternalTrack, LocalTrack, Playlist, YoutubeKey } from "../lib/types";
import type { DownloadState } from "../hooks/use-download";
import type { FormatInfo } from "../lib/format-info-cache";
import { parseYoutubeVideoId } from "../lib/youtube-link";
import type { Locale } from "../lib/i18n";
import { SearchIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { reportBackupKey } from "../lib/backup-key-signal";
import { ExternalResults } from "./external-results";

interface YoutubeLinkStrings {
  invalidLink: string;
  fetchError: string;
  inputLabel: string;
  placeholder: string;
  search: string;
  searching: string;
  hint: string;
}

const STRINGS: Record<Locale, YoutubeLinkStrings> = {
  tr: {
    invalidLink: "Geçerli bir YouTube bağlantısı yapıştır.",
    fetchError: "YouTube bağlantısı okunamadı.",
    inputLabel: "YouTube bağlantısı",
    placeholder: "YouTube bağlantısını yapıştır",
    search: "Bul",
    searching: "Bulunuyor…",
    hint: "YouTube, YouTube Music veya youtu.be bağlantısı.",
  },
  en: {
    invalidLink: "Paste a valid YouTube link.",
    fetchError: "The YouTube link could not be read.",
    inputLabel: "YouTube link",
    placeholder: "Paste a YouTube link",
    search: "Find",
    searching: "Finding…",
    hint: "A YouTube, YouTube Music or youtu.be link.",
  },
  az: {
    invalidLink: "Geçərli YouTube keçidi yapışdırın.",
    fetchError: "YouTube keçidi oxunmadı.",
    inputLabel: "YouTube keçidi",
    placeholder: "YouTube keçidini yapışdırın",
    search: "Tap",
    searching: "Axtarılır…",
    hint: "YouTube, YouTube Music və ya youtu.be keçidi.",
  },
};

interface YoutubeLinkSearchProps {
  enabled: boolean;
  youtubeKey: YoutubeKey | null;
  audioFormat: AudioFormat;
  downloadedIds?: string[];
  downloadedStems?: string[];
  downloadedFormats?: Record<string, FormatInfo>;
  likedIds: string[];
  playlists: Playlist[];
  onToggleLike: (track: ExternalTrack) => void;
  onAddToPlaylist: (playlistId: string, track: ExternalTrack) => string;
  onPlay: (track: ExternalTrack) => void;
  downloadsEnabled?: boolean;
  downloadStates: Record<string, DownloadState>;
  onDownloaded?: (track: LocalTrack) => void;
  onFeedback?: (message: string) => void;
  onDownloadTrack: (track: ExternalTrack, onSaved: (local: LocalTrack) => void, formatOverride?: AudioFormat, podcastQuality?: PodcastQuality) => Promise<boolean>;
  onClearDownloadTrackError: (trackId: string) => void;
  notice?: string;
  /** Video mode: the fetched link is treated as a video, not a song. */
  podcast?: boolean;
  podcastQuality?: PodcastQuality;
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
}

export function YoutubeLinkSearch({ enabled, youtubeKey, audioFormat, downloadedIds, downloadedStems, downloadedFormats, likedIds, playlists, onToggleLike, onAddToPlaylist, onPlay, downloadsEnabled = true, downloadStates, onDownloaded, onFeedback, onDownloadTrack, onClearDownloadTrackError, notice, podcast = false, podcastQuality, onPodcastQualityChange }: YoutubeLinkSearchProps) {
  const { locale } = useI18n();
  const t = STRINGS[locale];
  const [value, setValue] = useState("");
  const [track, setTrack] = useState<ExternalTrack | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  // Concurrent submits (Enter while loading) race; only the latest may paint.
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const valueRef = useRef("");
  const podcastRef = useRef(podcast);

  useEffect(() => {
    podcastRef.current = podcast;
    setTrack((current) => (current ? { ...current, podcast } : current));
  }, [podcast]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const raw = valueRef.current.trim();
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setHasSearched(true);
    setTrack(null);
    setError(null);
    if (!parseYoutubeVideoId(raw)) {
      setIsLoading(false);
      setError(t.invalidLink);
      return;
    }
    setIsLoading(true);
    try {
      // The backup key rides along when one is stored; the route only dials it
      // if the keyless road fails, so sending it costs nothing.
      const headers: Record<string, string> = {};
      if (youtubeKey?.apiKey) headers["x-youtube-api-key"] = youtubeKey.apiKey;
      const response = await fetch(`/api/youtube/link?url=${encodeURIComponent(raw)}`, {
        headers,
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({})) as { track?: ExternalTrack; error?: string; usedBackupKey?: boolean };
      if (requestIdRef.current !== requestId || valueRef.current.trim() !== raw) return;
      reportBackupKey(data.usedBackupKey === true);
      if (!response.ok || !data.track || data.track.source !== "youtube") {
        throw new Error(t.fetchError);
      }
      setTrack({ ...data.track, podcast: podcastRef.current });
    } catch (err) {
      if (controller.signal.aborted || requestIdRef.current !== requestId) return;
      setError(err instanceof Error ? err.message : t.fetchError);
    } finally {
      if (requestIdRef.current === requestId) setIsLoading(false);
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  if (!enabled) return null;

  return (
    <div className="mt-4 max-w-3xl rounded-2xl border-2 border-[#932FB1] bg-[#121212] p-3.5">
      <form onSubmit={submit} noValidate className="flex min-h-[50px] items-center gap-2 rounded-xl border-2 border-[#932FB1] bg-[#121212] px-3 transition-colors focus-within:border-[#932FB1]">
        <SearchIcon className="h-5 w-5 shrink-0 text-[#C981E3]" />
        <label htmlFor="youtube-link-input" className="sr-only">{t.inputLabel}</label>
        <input
          id="youtube-link-input"
          type="text"
          inputMode="url"
          value={value}
          onChange={(event) => {
            const next = event.target.value;
            valueRef.current = next;
            requestIdRef.current += 1;
            abortRef.current?.abort();
            abortRef.current = null;
            setValue(next);
            setError(null);
            setTrack(null);
            setIsLoading(false);
            setHasSearched(false);
          }}
          placeholder={t.placeholder}
          autoComplete="off"
          className="min-h-[44px] min-w-0 flex-1 appearance-none border-0 bg-transparent text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus:!border-0 focus:!outline-none focus:!ring-0"
        />
        {value.trim().length > 0 && (
          <button type="submit" disabled={isLoading} className="min-h-[38px] shrink-0 rounded-full bg-[#932FB1] px-4 text-xs font-bold text-white transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50">
            {isLoading ? t.searching : t.search}
          </button>
        )}
      </form>
      <p className="mt-2 px-1 text-xs text-white">{t.hint}</p>
      {error && <p role="alert" className="mt-2 rounded-lg bg-[#3A172F] px-3 py-2 text-sm text-[#F0ABFC]">{error}</p>}
      {track && (
        <div className="mt-3">
          <ExternalResults
            tracks={[track]}
            isLoading={false}
            error={null}
            warnings={[]}
            query={value}
            hasSearched={hasSearched}
            onDownloaded={onDownloaded}
            onFeedback={onFeedback}
            onPlay={onPlay}
            downloadedIds={downloadedIds}
            downloadedStems={downloadedStems}
            downloadedFormats={downloadedFormats}
            audioFormat={audioFormat}
            podcastQuality={podcastQuality}
            onPodcastQualityChange={onPodcastQualityChange}
            likedIds={likedIds}
            playlists={playlists}
            onToggleLike={onToggleLike}
            onAddToPlaylist={onAddToPlaylist}
            downloadsEnabled={downloadsEnabled}
            downloadStates={downloadStates}
            onDownloadTrack={onDownloadTrack}
            onClearDownloadTrackError={onClearDownloadTrackError}
            notice={notice}
            accent="purple"
          />
        </div>
      )}
    </div>
  );
}
