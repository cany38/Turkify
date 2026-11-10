"use client";

import { useRef, useState, type FormEvent } from "react";
import type { AudioFormat } from "../lib/audio-format";
import type { PodcastQuality } from "../lib/podcast";
import type { ExternalTrack, LocalTrack, Playlist, YoutubeKey } from "../lib/types";
import type { DownloadState } from "../hooks/use-download";
import type { FormatInfo } from "../lib/format-info-cache";
import { parseYoutubeVideoId, youtubeLinkErrorMessage } from "../lib/youtube-link";
import { SearchIcon } from "./icons";
import { useI18n } from "./locale-provider";
import { reportBackupKey } from "../lib/backup-key-signal";
import { ExternalResults } from "./external-results";

interface Props {
  enabled: boolean; youtubeKey: YoutubeKey | null; audioFormat: AudioFormat;
  downloadedIds?: string[]; downloadedStems?: string[]; downloadedFormats?: Record<string, FormatInfo>;
  likedIds: string[]; playlists: Playlist[]; onToggleLike: (track: ExternalTrack) => void;
  onAddToPlaylist: (playlistId: string, track: ExternalTrack) => string; onPlay: (track: ExternalTrack) => void;
  downloadsEnabled?: boolean; downloadStates: Record<string, DownloadState>;
  onDownloaded?: (track: LocalTrack) => void; onFeedback?: (message: string) => void;
  onDownloadTrack: (track: ExternalTrack, onSaved: (local: LocalTrack) => void, formatOverride?: AudioFormat, podcastQuality?: PodcastQuality) => Promise<boolean>;
  onClearDownloadTrackError: (trackId: string) => void; notice?: string;
  /** Video mode: the fetched link is treated as a video, not a song. */
  podcast?: boolean; podcastQuality?: PodcastQuality;
  onPodcastQualityChange?: (quality: PodcastQuality) => void;
}

export function YoutubeLinkSearch(p: Props) {
  const { t } = useI18n();
  const [value, setValue] = useState("");
  const [track, setTrack] = useState<ExternalTrack | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  // Concurrent submits (Enter while loading) race; only the latest may paint.
  const requestIdRef = useRef(0);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const raw = value.trim();
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setSearched(true); setTrack(null); setError(null);
    if (!parseYoutubeVideoId(raw)) { setError(t.youtubeLink.invalidLink); return; }
    setLoading(true);
    try {
      const headers: Record<string, string> = {};
      if (p.youtubeKey?.apiKey) headers["x-youtube-api-key"] = p.youtubeKey.apiKey;
      const res = await fetch(`/api/youtube/link?url=${encodeURIComponent(raw)}`, { headers });
      const data = await res.json().catch(() => ({})) as { track?: ExternalTrack; code?: string; usedBackupKey?: boolean };
      if (requestIdRef.current !== requestId) return;
      reportBackupKey(data.usedBackupKey === true);
      if (!res.ok || !data.track || data.track.source !== "youtube") {
        setError(youtubeLinkErrorMessage(data.code, t));
        return;
      }
      setTrack(p.podcast ? { ...data.track, podcast: true } : data.track);
    } catch {
      if (requestIdRef.current !== requestId) return;
      setError(t.youtubeLink.fetchError);
    } finally { if (requestIdRef.current === requestId) setLoading(false); }
  };

  if (!p.enabled) return null;
  return (
    <div className="mt-4 max-w-3xl rounded-2xl border-2 border-[#932FB1] bg-[#1C1522] p-3.5 shadow-[0_0px_30px_rgba(147,47,177,0.18)]">
      <form onSubmit={submit} className="flex min-h-[50px] items-center gap-2 rounded-xl border-2 border-[#932FB1] bg-[#241A2B] px-3 transition-colors focus-within:border-[#932FB1] focus-within:ring-2 focus-within:ring-[#932FB1]/35">
        <SearchIcon className="h-5 w-5 shrink-0 text-[#C981E3]" />
        <label htmlFor="youtube-link-input" className="sr-only">{t.youtubeLink.inputLabel}</label>
        <input id="youtube-link-input" type="url" value={value} onChange={(e) => { setValue(e.target.value); setError(null); setTrack(null); }} placeholder={t.youtubeLink.placeholder} autoComplete="off" className="min-h-[44px] min-w-0 flex-1 appearance-none border-0 bg-transparent text-[15px] text-white placeholder:text-[#D7A1E9]/70 focus:!border-0 focus:!outline-none focus:!ring-0" />
        {value.trim().length > 0 && <button type="submit" disabled={loading} className="min-h-[38px] shrink-0 rounded-full bg-[#932FB1] px-4 text-xs font-bold text-white transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50">{loading ? t.youtubeLink.searching : t.youtubeLink.search}</button>}
      </form>
      <p className="mt-2 px-1 text-xs text-white">{t.youtubeLink.hint}</p>
      {error && <p role="alert" className="mt-2 rounded-lg bg-[#3A172F] px-3 py-2 text-sm text-[#F0ABFC]">{error}</p>}
      {track && <div className="mt-3"><ExternalResults tracks={[track]} isLoading={false} error={null} warnings={[]} query={value} hasSearched={searched} onDownloaded={p.onDownloaded} onFeedback={p.onFeedback} onPlay={p.onPlay} downloadedIds={p.downloadedIds} downloadedStems={p.downloadedStems} downloadedFormats={p.downloadedFormats} audioFormat={p.audioFormat} podcastQuality={p.podcastQuality} onPodcastQualityChange={p.onPodcastQualityChange} likedIds={p.likedIds} playlists={p.playlists} onToggleLike={p.onToggleLike} onAddToPlaylist={p.onAddToPlaylist} downloadsEnabled={p.downloadsEnabled} downloadStates={p.downloadStates} onDownloadTrack={p.onDownloadTrack} onClearDownloadTrackError={p.onClearDownloadTrackError} notice={p.notice} accent="purple" /></div>}
    </div>
  );
}
