"use client";

import { useRef, useState, type FormEvent } from "react";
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

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const raw = value.trim();
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setHasSearched(true);
    setTrack(null);
    setError(null);
    if (!parseYoutubeVideoId(raw)) {
      setError(t.invalidLink);
      return;
    }
    setIsLoading(true);
    try {
      // The backup key rides along when one is stored; the route only dials it
      // if the keyless road fails, so sending it costs nothing.
      const headers: Record<string, string> = {};
      if (youtubeKey?.apiKey) headers["x-youtube-api-key"] = youtubeKey.apiKey;
      const response = await fetch(`/api/youtube/link?url=${encodeURIComponent(raw)}`, { headers });
      const data = await response.json().catch(() => ({})) as { track?: ExternalTrack; error?: string; usedBackupKey?: boolean };
      if (requestIdRef.current !== requestId) return;
      reportBackupKey(data.usedBackupKey === true);
      if (!response.ok || !data.track || data.track.source !== "youtube") {
        throw new Error(t.fetchError);
      }
      setTrack(podcast ? { ...data.track, podcast: true } : data.track);
    } catch (err) {
      if (requestIdRef.current !== requestId) return;
      setError(err instanceof Error ? err.message : t.fetchError);
    } finally {
      if (requestIdRef.current === requestId) setIsLoading(false);
    }
  };

  if (!enabled) return null;

  return (
    <div className="mt-4 max-w-3xl rounded-2xl border-2 border-[#932FB1] bg-[#1C1522] p-3.5 shadow-[0_0px_30px_rgba(147,47,177,0.18)]">
      <form onSubmit={submit} className="flex min-h-[50px] items-center gap-2 rounded-xl border-2 border-[#932FB1] bg-[#241A2B] px-3 transition-colors focus-within:border-[#932FB1] focus-within:ring-2 focus-within:ring-[#932FB1]/35">
        <SearchIcon className="h-5 w-5 shrink-0 text-[#C981E3]" />
        <label htmlFor="youtube-link-input" className="sr-only">{t.inputLabel}</label>
        <input
          id="youtube-link-input"
          type="url"
          value={value}
          onChange={(event) => { setValue(event.target.value); setError(null); setTrack(null); }}
          placeholder={t.placeholder}
          autoComplete="off"
          className="min-h-[44px] min-w-0 flex-1 appearance-none border-0 bg-transparent text-[15px] text-white placeholder:text-[#D7A1E9]/70 focus:!border-0 focus:!outline-none focus:!ring-0"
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
