"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AudioFormat } from "../lib/audio-format";
import type { ExternalTrack, LocalTrack, Playlist, YoutubeKey } from "../lib/types";
import type { DownloadState } from "../hooks/use-download";
import type { FormatInfo } from "../lib/format-info-cache";
import type { PodcastQuality } from "../lib/podcast";
import { parseYoutubeVideoId } from "../lib/youtube-link";
import { SearchIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { reportBackupKey } from "../lib/backup-key-signal";
import { ExternalResults } from "./external-results";

interface Props {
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
  downloadStates?: Record<string, DownloadState>;
  onDownloaded?: (track: LocalTrack) => void;
  onFeedback?: (message: string) => void;
  onDownloadTrack?: (
    track: ExternalTrack,
    onSaved: (local: LocalTrack) => void,
    formatOverride?: AudioFormat,
    podcastQuality?: PodcastQuality,
  ) => Promise<boolean>;
  onClearDownloadTrackError?: (trackId: string) => void;
  notice?: string;
  podcast?: boolean;
  podcastQuality?: PodcastQuality;
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
}

export function YoutubeLinkSearch(p: Props) {
  const [value, setValue] = useState("");
  const [track, setTrack] = useState<ExternalTrack | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const { t } = useI18n();
  const strings = t.youtubeLink;
  // Concurrent submits (Enter while loading) race; only the latest may paint.
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const valueRef = useRef("");
  const podcastRef = useRef(Boolean(p.podcast));

  useEffect(() => {
    podcastRef.current = Boolean(p.podcast);
    setTrack((current) => (current ? { ...current, podcast: podcastRef.current } : current));
  }, [p.podcast]);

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
    setSearched(true);
    setTrack(null);
    setError(null);
    if (!parseYoutubeVideoId(raw)) {
      setLoading(false);
      setError(strings.invalidLink);
      return;
    }
    setLoading(true);
    try {
      const headers: Record<string, string> = {};
      if (p.youtubeKey?.apiKey) headers["x-youtube-api-key"] = p.youtubeKey.apiKey;
      const res = await fetch(`/api/youtube/link?url=${encodeURIComponent(raw)}`, {
        headers,
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({})) as { track?: ExternalTrack; usedBackupKey?: boolean };
      if (requestIdRef.current !== requestId || valueRef.current.trim() !== raw) return;
      reportBackupKey(data.usedBackupKey === true);
      if (!res.ok || !data.track || data.track.source !== "youtube") throw new Error(strings.fetchError);
      setTrack({ ...data.track, podcast: podcastRef.current });
    } catch {
      if (controller.signal.aborted || requestIdRef.current !== requestId) return;
      setError(strings.fetchError);
    } finally {
      if (requestIdRef.current === requestId) setLoading(false);
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  if (!p.enabled) return null;
  return (
    <div className="mt-4 max-w-3xl rounded-2xl border-2 border-[#932FB1] bg-[#121212] p-3.5">
      <form
        onSubmit={submit}
        noValidate
        className="flex min-h-[50px] items-center gap-2 rounded-xl border-2 border-[#932FB1] bg-[#121212] px-3 transition-colors focus-within:border-[#932FB1]"
      >
        <SearchIcon className="h-5 w-5 shrink-0 text-[#C981E3]" />
        <label htmlFor="youtube-link-input" className="sr-only">{strings.inputLabel}</label>
        <input
          id="youtube-link-input"
          type="text"
          inputMode="url"
          value={value}
          onChange={(e) => {
            const next = e.target.value;
            valueRef.current = next;
            requestIdRef.current += 1;
            abortRef.current?.abort();
            abortRef.current = null;
            setValue(next);
            setError(null);
            setTrack(null);
            setLoading(false);
            setSearched(false);
          }}
          placeholder={strings.placeholder}
          autoComplete="off"
          className="min-h-[44px] min-w-0 flex-1 appearance-none border-0 bg-transparent text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus:!border-0 focus:!outline-none focus:!ring-0"
        />
        {value.trim().length > 0 && (
          <button
            type="submit"
            disabled={loading}
            className="min-h-[38px] shrink-0 rounded-full bg-[#932FB1] px-4 text-xs font-bold text-white transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? strings.searching : strings.search}
          </button>
        )}
      </form>
      <p className="mt-2 px-1 text-xs text-white">{strings.hint}</p>
      {error && <p role="alert" className="mt-2 rounded-lg bg-[#3A172F] px-3 py-2 text-sm text-[#F0ABFC]">{error}</p>}
      {track && (
        <div className="mt-3">
          <ExternalResults
            tracks={[track]}
            isLoading={false}
            error={null}
            warnings={[]}
            query={value}
            hasSearched={searched}
            onDownloaded={p.onDownloaded}
            onFeedback={p.onFeedback}
            onPlay={p.onPlay}
            downloadedIds={p.downloadedIds}
            downloadedStems={p.downloadedStems}
            downloadedFormats={p.downloadedFormats}
            audioFormat={p.audioFormat}
            podcastQuality={p.podcastQuality}
            onPodcastQualityChange={p.onPodcastQualityChange}
            likedIds={p.likedIds}
            playlists={p.playlists}
            onToggleLike={p.onToggleLike}
            onAddToPlaylist={p.onAddToPlaylist}
            downloadsEnabled={false}
            downloadStates={p.downloadStates}
            onDownloadTrack={p.onDownloadTrack}
            onClearDownloadTrackError={p.onClearDownloadTrackError}
            notice={p.notice}
            accent="purple"
          />
        </div>
      )}
    </div>
  );
}