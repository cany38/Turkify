"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AudioFormat } from "../lib/audio-format";
import type { PodcastQuality } from "../lib/podcast";
import type { ExternalTrack, LocalTrack, Playlist } from "../lib/types";
import type { DownloadState } from "../hooks/use-download";
import type { FormatInfo } from "../lib/format-info-cache";
import { parseInstagramUrl } from "../lib/instagram-link";
import type { Locale } from "../lib/i18n";
import { SearchIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { ExternalResults } from "./external-results";

interface InstagramLinkStrings {
  invalidLink: string;
  fetchError: string;
  inputLabel: string;
  placeholder: string;
  search: string;
  searching: string;
  hint: string;
}

const STRINGS: Record<Locale, InstagramLinkStrings> = {
  tr: {
    invalidLink: "Geçerli bir Instagram bağlantısı yapıştır.",
    fetchError: "Instagram bağlantısı okunamadı.",
    inputLabel: "Instagram Link",
    placeholder: "Instagram bağlantısını yapıştır",
    search: "Bul",
    searching: "Bulunuyor…",
    hint: "Herkese açık bir Instagram reel, gönderi veya TV bağlantısı.",
  },
  en: {
    invalidLink: "Paste a valid Instagram link.",
    fetchError: "The Instagram link could not be read.",
    inputLabel: "Instagram Link",
    placeholder: "Paste an Instagram link",
    search: "Find",
    searching: "Finding…",
    hint: "A public Instagram reel, post or TV link.",
  },
  az: {
    invalidLink: "Etibarlı Instagram keçidi yapışdırın.",
    fetchError: "Instagram keçidi oxunmadı.",
    inputLabel: "Instagram Link",
    placeholder: "Instagram keçidini yapışdırın",
    search: "Tap",
    searching: "Axtarılır…",
    hint: "Hər kəsə açıq Instagram reel, paylaşım və ya TV keçidi.",
  },
};

interface InstagramLinkSearchProps {
  enabled: boolean;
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
  downloadStates?: Record<string, DownloadState>;
  onDownloaded?: (track: LocalTrack) => void;
  onFeedback?: (message: string) => void;
  onDownloadTrack?: (track: ExternalTrack, onSaved: (local: LocalTrack) => void, formatOverride?: AudioFormat, podcastQuality?: PodcastQuality) => Promise<boolean>;
  onClearDownloadTrackError?: (trackId: string) => void;
  notice?: string;
  /** Video mode: the fetched link is treated as a video, not a song. */
  podcast?: boolean;
  podcastQuality?: PodcastQuality;
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
}

export function InstagramLinkSearch({ enabled, audioFormat, downloadedIds, downloadedStems, downloadedFormats, likedIds, playlists, onToggleLike, onAddToPlaylist, onPlay, downloadsEnabled = true, downloadStates = {}, onDownloaded, onFeedback, onDownloadTrack = async () => false, onClearDownloadTrackError = () => {}, notice, podcast = false, podcastQuality, onPodcastQualityChange }: InstagramLinkSearchProps) {
  const { locale } = useI18n();
  const t = STRINGS[locale];
  const [value, setValue] = useState("");
  const [track, setTrack] = useState<ExternalTrack | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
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
    if (!parseInstagramUrl(raw)) {
      setIsLoading(false);
      setError(t.invalidLink);
      return;
    }
    setIsLoading(true);
    try {
      const response = await fetch(`/api/instagram/link?url=${encodeURIComponent(raw)}`, {
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({})) as { track?: ExternalTrack; error?: string };
      if (requestIdRef.current !== requestId || valueRef.current.trim() !== raw) return;
      if (!response.ok || !data.track || data.track.source !== "instagram") {
        throw new Error(data.error || t.fetchError);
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
    <div className="mt-4 max-w-3xl rounded-2xl border-2 border-[#E1306C] bg-[#121212] p-3.5">
      <form onSubmit={submit} noValidate className="flex min-h-[50px] items-center gap-2 rounded-xl border-2 border-[#E1306C] bg-[#121212] px-3 transition-colors focus-within:border-[#EC4899]">
        <SearchIcon className="h-5 w-5 shrink-0 text-[#EC4899]" />
        <label htmlFor="instagram-link-input" className="sr-only">{t.inputLabel}</label>
        <input
          id="instagram-link-input"
          type="url"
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
          <button type="submit" disabled={isLoading} className="min-h-[38px] shrink-0 rounded-full bg-[#E1306C] px-4 text-xs font-bold text-white transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50">
            {isLoading ? t.searching : t.search}
          </button>
        )}
      </form>
      <p className="mt-2 px-1 text-xs text-white">{t.hint}</p>
      {error && <p role="alert" className="mt-2 rounded-lg bg-[#3A172F] px-3 py-2 text-sm text-[#F9A8D4]">{error}</p>}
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
            accent="pink"
          />
        </div>
      )}
    </div>
  );
}