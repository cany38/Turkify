"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Image from "next/image";
import { Capacitor } from "@capacitor/core";
import type { ExternalTrack, LocalTrack, MainView, Playlist, Track, YoutubeKey } from "../lib/types";
import type { AudioFormat } from "../lib/audio-format";
import { getTimeBasedGreeting, type Messages } from "../lib/i18n";
import { LIBRARY_TRACKS, formatTotalDuration, textIncludes } from "../data/tracks";
import { useLibrary } from "../hooks/use-library";
import { useAudioPlayer, canPlayTrack } from "../hooks/use-audio-player";
import { LocaleSwitcher, useI18n } from "./locale-provider";
import { WrappedEntry } from "./wrapped-entry";
import { WrappedStory } from "./wrapped-story";
import { computeWrappedStats, loadWrappedYearly, resolveWrappedVisibility } from "../lib/wrapped";
import { buildWrappedAudioSlots, primeWrappedAudio } from "../lib/wrapped-audio";
import { CountBadge, Navigation } from "./navigation";
import { TrackList } from "./track-list";
import { TrackActionMenu, TrackQueueContext, useTrackActionMenu, type TrackQueueActions } from "./track-action-menu";
import { ExternalResults } from "./external-results";
import { YoutubeLinkSearch } from "./youtube-link-search";
import { InstagramLinkSearch } from "./instagram-link-search";
import { YoutubeKeyPanel } from "./youtube-key-panel";
import { ConfirmDialog } from "./confirm-dialog";
import { Player } from "./player";
import { PodcastVideoDock } from "./podcast-video-dock";
import { BackupKeyNotice } from "./backup-key-notice";
import { LibrarySaveNotice } from "./library-save-notice";
import { PlaylistAddSongs, PlaylistEditForm, PlaylistPanel } from "./playlist-panel";
import { BackIcon, CheckIcon, ChevronDownIcon, CloseIcon, DownloadIcon, HeartIcon, LibraryIcon, MusicIcon, PauseIcon, PencilIcon, PlayIcon, PlusIcon, PodcastBadge, PodcastIcon, SearchIcon, TurkifyLogo, UploadIcon , SpotifyLogo, YoutubeLogo } from "./icons";
import { useMusicSearch } from "../hooks/use-music-search";
import { useDiskLibrary } from "../hooks/use-disk-library";
import { useTransferWatch } from "../hooks/use-transfer-watch";
import { syncTrackToMusics } from "../lib/musics-sync";
import { clearYoutubeKey, isValidYoutubeKey, loadYoutubeKey, saveYoutubeKey } from "../lib/youtube-key";
import { parseAudioFormat, readStoredAudioFormat } from "../lib/audio-format";
import {
  readAdoptedTrackRemix,
  readStoredEq,
  readStoredRemix,
  readTrackRemix,
  remapTrackRemixKeys,
  removeTrackRemix,
  sanitizeEq,
  sanitizeRemix,
  syncTrackRemixMap,
  writeAdoptedTrackRemix,
  writeTrackRemix,
} from "../lib/audio-effects";
import { markPulledSettingsAdopted, planPulledSettingsAdoption, pulledSettingsReady, readPulledSettingsFingerprint } from "../lib/pulled-settings";
import { adoptWrappedTransferFields } from "../lib/wrapped-transfer";
import { selectHomeTracks, type HomeTab } from "../lib/home-tabs";
import { useAudioFormat } from "../hooks/use-audio-format";
import { safeEncodeURIComponent } from "../lib/spotify-similar";
import { CodecSettings } from "./codec-settings";
import EqSettingsPanel from "./eq-settings";
import { useSearchSuggestions } from "../hooks/use-search-suggestions";
import { useSearchViewport } from "../hooks/use-search-viewport";
import { addSearchHistoryEntry, buildSearchSuggestionItems, DISMISSED_SEARCHES_STORAGE_KEY, filterSearchHistoryEntries, hasNewSearchHistoryEntries, mergeSearchHistoryEntries, mergeSearchHistorySnapshots, parseDismissedSearches, parseSearchHistory, removeSearchHistoryEntry, SEARCH_HISTORY_STORAGE_KEY } from "../lib/search-history";
import { rankFeaturedItems } from "../lib/listening-history";
import { useDiscover } from "../hooks/use-discover";
import { Discover } from "./discover";
import { libraryArtistSeeds, pickDiscoverSeeds } from "../lib/discover";
import { useStableHandler } from "../lib/use-stable-handler";
import { installNavHistory, pushNavLayer, turkifyBack, useNavLayer } from "../lib/nav-history";
import { onlyExternalSmartIds, SMART_RECENT_MS } from "../lib/smart-queue";
import { pushSearchRecent, readSearchRecents, removeSearchRecent } from "../lib/search-recents";
import { resolveTrackLikeState } from "../lib/library-identity";
import { playlistArtwork, playlistTrackCount } from "../lib/playlist-art";
import { SpotifyPlaylistImport } from "./spotify-playlist-import";
import { YoutubePlaylistImport } from "./youtube-playlist-import";
import { DeviceSettings } from "./device-settings";
import { ShareServerSettings } from "./share-server-settings";
import { UpdateNotice } from "./update-notice";
import { UpdateSettings } from "./update-settings";
import { DataDeleteSettings } from "./data-delete-settings";
import { loadMetaCache, type WrappedMetaCache } from "../lib/wrapped-meta";
import { useDownload } from "../hooks/use-download";
import { CAN_DOWNLOAD, IS_IOS_NATIVE } from "../lib/platform";
import { canRuntimeDownload, type AppRuntime } from "../lib/runtime-capabilities";
import { resolvePwaVideo } from "../lib/pwa-youtube";
import { PwaYoutubePlayer } from "./pwa-youtube-player";
import { PwaTransferImport } from "./pwa-transfer-import";
import {
  importedTrackToExternalTrack,
  pendingPlaylistDownloads,
} from "../lib/playlist-download";
import { MEDIA_EXT_PATTERN, MEDIA_FILE_ACCEPT } from "../lib/media-formats";
import { inferDownloadedFormatInfo, type FormatInfo } from "../lib/format-info-cache";
import { DEFAULT_PODCAST_QUALITY, DEFAULT_STREAM_VIDEO_HEIGHT, PODCAST_QUALITIES, isVideoFileName, isVideoTrack, readStoredPodcastQuality, writeStoredPodcastQuality, type PodcastQuality } from "../lib/podcast";
import { DEFAULT_SEARCH_SOURCES, getSearchSettingsServerSnapshot, getSearchSettingsSnapshot, readStoredDiscoverSources, subscribeSearchSettings, writeStoredDiscoverSources, writeStoredSearchMode, writeStoredSearchSources, writeStoredSearchTab, type SearchMode, type SearchSources, type SearchTab } from "../lib/search-mode";

interface PlaylistBulkDownloadState {
  playlistId: string;
  running: boolean;
  stopRequested: boolean;
  completed: number;
  total: number;
  failed: number;
  outcome: "done" | "stopped" | "cancelled";
  currentTitle?: string;
}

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

const MEDIA_EXT = MEDIA_EXT_PATTERN;

/**
 * Library tracks carry a root-relative `url` (`/audio/...`). The player hook
 * sits outside that scope, so it reads the audio source from the `objectUrl`
 * field; at the playback boundary the library record becomes an `objectUrl`
 * view pointing at the same audio bytes. No byte copies, no revoke (not a
 * blob, a persistent path). Local files pass through untouched.
 */
function toPlayerTrack(track: Track): Track {
  if (track.source === "local") return track;
  const { url, ...rest } = track;
  return { ...rest, source: "local" as const, objectUrl: url };
}

/**
 * Stream address of an undownloaded external record. The video id is exact
 * on YouTube; on Spotify a title+artist search resolves it. No download needed.
 */
function externalStreamUrl(track: ExternalTrack, format: AudioFormat): string {
  if (track.source === "youtube") {
    return `/api/stream?v=${encodeURIComponent(track.videoId)}&format=${format}`;
  }
  if (track.source === "instagram") {
    return `/api/stream?instagramUrl=${encodeURIComponent(track.externalUrl)}&format=${format}`;
  }
  // Sent when the duration is known: matching should pick the
  // right-length record instead of a wrong version (remix, live, long edit).
  const title = (track?.title && typeof track.title === "string" ? track.title : "") || "";
  const artist = (track?.artist && typeof track.artist === "string" ? track.artist : "") || "";
  const duration = typeof track?.duration === "number" && Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0;
  const durationParam = duration > 0 ? `&duration=${Math.round(duration)}` : "";
  return `/api/stream?q=${safeEncodeURIComponent(`${title} ${artist}`)}&title=${safeEncodeURIComponent(title)}&artist=${safeEncodeURIComponent(artist)}&format=${format}${durationParam}`;
}

/**
 * The iOS phone has no /api/stream of its own: bytes flow through the paired
 * computer. The audio element asks the turkifystream:// scheme handler, which
 * forwards to the computer with the pairing token attached natively - the
 * page never sees the token.
 */
function computerStreamObjectUrl(track: ExternalTrack, format: AudioFormat, deviceUrl: string): string {
  const upstream = `${deviceUrl}${externalStreamUrl(track, format)}`;
  return `turkifystream://stream/?u=${safeEncodeURIComponent(upstream)}`;
}

/**
 * The phone's own stream, resolved by the embedded downloader: the scheme
 * handler finds the address and proxies the bytes, so playback needs no
 * computer at all. The page resolves first through /api/stream/resolve, which
 * warms the handler's cache; the element then reads it from there.
 */
function localStreamObjectUrl(track: ExternalTrack, format: AudioFormat): string {
  const query = externalStreamUrl(track, format).split("?")[1] ?? "";
  return `turkifystream://local/?${query}`;
}

const LOCAL_STREAM_PREFIX = "turkifystream://local/";
const COMPUTER_STREAM_PREFIX = "turkifystream://stream/?u=";

/** The video-only twin of a streamed podcast's sound address; null when there is none. */
function streamedVideoUrl(audioUrl: string): string | null {
  const height = DEFAULT_STREAM_VIDEO_HEIGHT;
  // A video row names its picture either by a YouTube id or, for an
  // Instagram reel, by its canonical link.
  const videoQuery = (query: string): string | null => {
    const params = new URLSearchParams(query);
    const videoId = params.get("v");
    if (videoId) return `v=${encodeURIComponent(videoId)}&video=${height}`;
    const instagramUrl = params.get("instagramUrl");
    if (instagramUrl) return `instagramUrl=${encodeURIComponent(instagramUrl)}&video=${height}`;
    return null;
  };
  if (audioUrl.startsWith("/api/stream")) {
    const query = videoQuery(audioUrl.split("?")[1] ?? "");
    return query ? `/api/stream?${query}` : null;
  }
  if (audioUrl.startsWith(LOCAL_STREAM_PREFIX)) {
    const query = videoQuery(audioUrl.split("?")[1] ?? "");
    return query ? `${LOCAL_STREAM_PREFIX}?${query}` : null;
  }
  if (audioUrl.startsWith(COMPUTER_STREAM_PREFIX)) {
    const upstream = decodeURIComponent(audioUrl.slice(COMPUTER_STREAM_PREFIX.length));
    const query = videoQuery(upstream.split("?")[1] ?? "");
    return query ? `${COMPUTER_STREAM_PREFIX}${safeEncodeURIComponent(`${upstream.split("?")[0]}?${query}`)}` : null;
  }
  return null;
}

/** One online paired device with a token, main device first; null when none. */
async function pickStreamDevice(): Promise<string | null> {
  try {
    const res = await fetch("/api/devices", { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json() as {
      devices?: { url: string; status: string; hasToken: boolean; main: boolean }[];
    };
    const usable = (data.devices ?? []).filter(
      (device) => device.status === "online" && device.hasToken,
    );
    const main = usable.find((device) => device.main);
    return main?.url ?? usable[0]?.url ?? null;
  } catch {
    return null;
  }
}

/** Turns an external record into a playable session track; the id stays the raw external id.
 *  On iOS the objectUrl points at the turkifystream:// proxy for the paired
 *  computer instead of the page's own (absent) /api/stream. */
function externalToStreamedTrack(track: ExternalTrack, format: AudioFormat, t: Messages, objectUrlOverride?: string): LocalTrack {
  const title = (track?.title && typeof track.title === "string" ? track.title : "") || t.track.unknownTitle;
  const artist = (track?.artist && typeof track.artist === "string" ? track.artist : "") || t.track.unknownArtist;
  const album = (track?.album && typeof track.album === "string" ? track.album : "") || "";
  const duration = typeof track?.duration === "number" && Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0;
  const cover = typeof track?.cover === "string" ? track.cover : "";

  return {
    id: track?.id || "",
    title,
    artist,
    album,
    duration,
    cover,
    source: "local",
    objectUrl: objectUrlOverride ?? externalStreamUrl(track, format),
    origin: track?.source || "spotify",
    // `podcast` is a flag of the row, not of YouTube: an Instagram reel
    // downloaded as a video carries it too.
    ...(track?.podcast ? { podcast: true } : {}),
  };
}

/** Keeps the external id but reads the audio bytes from the downloaded local file. */
function externalToDownloadedTrack(track: ExternalTrack, local: LocalTrack, t: Messages): LocalTrack {
  const catalogCover = typeof track?.cover === "string" ? track.cover.trim() : "";
  const title = (track?.title && typeof track.title === "string" ? track.title : "") || local?.title || t.track.unknownTitle;
  const artist = (track?.artist && typeof track.artist === "string" ? track.artist : "") || local?.artist || t.track.unknownArtist;
  const album = (track?.album && typeof track.album === "string" ? track.album : "") || local?.album || "";
  const duration = (typeof track?.duration === "number" && Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0) || local?.duration || 0;
  const localCover = local?.cover || "";
  const cover = catalogCover || localCover;

  return {
    ...local,
    id: track?.id || local?.id || "",
    title,
    artist,
    album,
    duration,
    // Never push hundreds of playlist covers into the same local connection
    // queue as audio. The catalog cover is the fast path; the disk cover
    // stays as backup on network error.
    cover,
    ...(catalogCover && localCover && catalogCover !== localCover
      ? { fallbackCover: localCover }
      : {}),
    source: "local",
    origin: track?.source || local?.origin || "spotify",
    externalId: track?.id || local?.externalId || local?.id || "",
  };
}

/**
 * A repeated id scrambles the list on React key collision (duplicated/skipped
 * rows, wrong numbers). The first wins.
 */
function uniqueTracksById<T extends { id: string }>(tracks: T[]): T[] {
  const seen = new Set<string>();
  return tracks.filter((track) => {
    if (seen.has(track.id)) return false;
    seen.add(track.id);
    return true;
  });
}

type AliasTrack = {
  id: string;
  fileName?: string;
  externalId?: string;
  previousFileNames?: string[];
  previousLibraryIds?: string[];
};

function addAlias(set: Set<string>, value: string | null | undefined) {
  if (value) set.add(value);
}

function addPrefixedAlias(set: Set<string>, prefix: string, value: string) {
  addAlias(set, value);
  if (!value.startsWith(prefix)) addAlias(set, `${prefix}${value}`);
}

function addTrackIdentityAliases(set: Set<string>, track: AliasTrack | null | undefined) {
  if (!track) return;
  addAlias(set, track.id);
  addAlias(set, track.externalId);
  if (track.fileName) addPrefixedAlias(set, "disk-", track.fileName);
  for (const fileName of track.previousFileNames ?? []) addPrefixedAlias(set, "disk-", fileName);
  for (const libraryId of track.previousLibraryIds ?? []) addPrefixedAlias(set, "download-", libraryId);
}

/**
 * Arrow-key movement for a WAI-ARIA tablist: the key to select next, or null
 * when the pressed key is not a navigation key. The caller moves focus.
 */
function nextTabKey(event: { key: string }, keys: readonly string[], current: string): string | null {
  const step =
    event.key === "ArrowRight" || event.key === "ArrowDown"
      ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp"
        ? -1
        : 0;
  if (step === 0 || keys.length === 0) return null;
  const index = keys.indexOf(current);
  return keys[(index + step + keys.length) % keys.length];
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

interface TurkifyAppProps {
  runtime?: AppRuntime;
}

// Monotonic id for the PWA resolve in flight; a late answer from an earlier
// tap must not overwrite the newer video (or reopen a closed player). One app
// instance, so module scope is enough.
const pwaResolveSeq = { current: 0 };

/**
 * The Discover feed is a heavy subtree, and the player redraws the app four
 * times a second while a song plays. Memoizing it here (its props are held
 * steady where it is used) keeps it out of those redraws.
 */
const MemoDiscover = memo(Discover);

/**
 * Discover's own source set, read through an external store like the search
 * settings: the first paint already shows the stored ticks, and a write drops
 * the cached snapshot before the subscribers are told.
 */
let cachedDiscoverSources: SearchSources | null = null;

function subscribeDiscoverSources(onStoreChange: () => void): () => void {
  return subscribeSearchSettings(() => {
    cachedDiscoverSources = null;
    onStoreChange();
  });
}

function getDiscoverSourcesSnapshot(): SearchSources {
  return (cachedDiscoverSources ??= readStoredDiscoverSources());
}

function getDiscoverSourcesServerSnapshot(): SearchSources {
  return DEFAULT_SEARCH_SOURCES;
}

/**
 * A one-time clock reading for Discover's recency weighting. Taken when the
 * module loads on the client, so the first render already has the real time;
 * the server reads 0 and the feed only ever builds on the client.
 */
const DISCOVER_CLOCK = typeof window === "undefined" ? 0 : Date.now();

export function TurkifyApp({ runtime = "default" }: TurkifyAppProps) {
  const { locale, t } = useI18n();
  const canDownload = canRuntimeDownload(runtime, CAN_DOWNLOAD);
  const isPwa = runtime === "pwa";
  const [pwaVideo, setPwaVideo] = useState<{ videoId: string; title: string; trackId: string } | null>(null);
  useEffect(() => {
    // One back stack for the whole app: the guard entry goes in once and the
    // Android shell can ask `window.__turkifyBack()` from here on.
    installNavHistory();
  }, []);

  const [wrappedSeason, setWrappedSeason] = useState<{ visible: boolean; year: number } | null>(null);
  const [wrappedOpen, setWrappedOpen] = useState(false);
  const wrappedResumeRef = useRef(false);
  // The season gate reads the device clock and an explicit query override only
  // after hydration, so a December render never differs from the server pass.
  useEffect(() => {
    const refresh = () => {
      setWrappedSeason(resolveWrappedVisibility(new Date(), window.location.search));
    };
    const first = window.setTimeout(refresh, 0);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);
  const [view, setView] = useState<MainView>("home");
  const [updateFocusToken, setUpdateFocusToken] = useState(0);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  // The home page defaults to the liked view; the user may switch to the whole library.
  const [homeTab, setHomeTab] = useState<HomeTab>("liked");
  const [podcastTab, setPodcastTab] = useState<HomeTab>("liked");
  const [homeFilter, setHomeFilter] = useState("");
  const [youtubeKey, setYoutubeKey] = useState<YoutubeKey | null>(null);
  const [keysReady, setKeysReady] = useState(false);
  // The remembered search choices - mode, sources and tab - are read in one
  // pass through an external store, so the first paint already shows the
  // stored values instead of jumping after mount. Music or podcast: the switch
  // flips the YouTube road between the music search and the podcast search
  // (long videos, yellow badge).
  const searchSettings = useSyncExternalStore(
    subscribeSearchSettings,
    getSearchSettingsSnapshot,
    getSearchSettingsServerSnapshot,
  );
  const searchMode = searchSettings.mode;
  const searchSources = searchSettings.sources;
  const searchTab = searchSettings.tab;
  // Discover's own source set, kept apart from the search box's mode.
  const discoverSources = useSyncExternalStore(
    subscribeDiscoverSources,
    getDiscoverSourcesSnapshot,
    getDiscoverSourcesServerSnapshot,
  );
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const selectSearchMode = useCallback((mode: SearchMode) => {
    // Music and videos each come back with their own ticked sources; the store
    // re-reads them once the mode is written.
    writeStoredSearchMode(mode);
  }, []);
  const toggleSearchSource = (source: keyof SearchSources, checked: boolean) => {
    if (searchTab === "discover") {
      writeStoredDiscoverSources({ ...discoverSources, [source]: checked });
      return;
    }
    writeStoredSearchSources(searchMode, { ...searchSources, [source]: checked });
  };
  const externalSources = [
    searchSources.spotify && searchMode === "music" ? "spotify" : "",
    searchSources.youtube ? (searchMode === "podcast" ? "podcast" : "youtube") : "",
  ].filter(Boolean).join(",");
  const musicSearch = useMusicSearch(youtubeKey, externalSources);
  // The last podcast quality picked; the next podcast download defaults to it.
  const [podcastQuality, setPodcastQuality] = useState<PodcastQuality>(DEFAULT_PODCAST_QUALITY);
  const handlePodcastQualityChange = useCallback((quality: PodcastQuality) => {
    setPodcastQuality(quality);
    writeStoredPodcastQuality(quality);
  }, []);
  // The video window is open by default; the PiP close or the bar's video
  // button hides it, and a new track brings it back.
  const [videoDockOpen, setVideoDockOpen] = useState(true);
  // Songs tapped in search results (played or downloaded), newest first —
  // the search tab shows these before anything is typed.
  const [searchRecents, setSearchRecents] = useState<ExternalTrack[]>([]);
  const [recentsPickerFor, setRecentsPickerFor] = useState<string | null>(null);
  const [recentsPickerMessage, setRecentsPickerMessage] = useState<string | null>(null);
  // A video in the search history asks its quality first, like the search rows.
  const [recentsQualityFor, setRecentsQualityFor] = useState<string | null>(null);
  // Son aradıkların satırlarında da sağ tık / uzun basma menüsü: sıraya ekle,
  // beğen, listeye ekle. Diğer listelerle aynı TrackActionMenu.
  const recentsMenu = useTrackActionMenu<ExternalTrack>();
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage is browser-only; hydrate after the initial render to keep SSR markup stable.
    setSearchRecents(readSearchRecents());
  }, []);
  // The remembered podcast quality is read once on the client.
  useEffect(() => {
    const timer = window.setTimeout(() => setPodcastQuality(readStoredPodcastQuality()), 0);
    return () => window.clearTimeout(timer);
  }, []);
  // The search tab's two options - the search box, or Discover - come from the
  // same external store, so a remembered pane opens without a jump.
  const rememberSearchTap = useCallback((track: ExternalTrack) => {
    pushSearchRecent(track);
    setSearchRecents(readSearchRecents());
  }, []);
  const handleRemoveSearchRecent = useCallback((trackId: string) => {
    removeSearchRecent(trackId);
    setSearchRecents(readSearchRecents());
    setRecentsPickerFor((prev) => (prev === trackId ? null : prev));
  }, []);
  const codecPreference = useAudioFormat();
  // Re-reads the library after a device transfer whichever screen is open;
  // the device list announces too while Settings is up, which is harmless.
  useTransferWatch();
  const playlistDownloader = useDownload(codecPreference.audioFormat);
  // Search downloads also live at app level; leaving the results page never
  // stops a download, and the row shows fresh status on return.
  const searchDownloader = useDownload(codecPreference.audioFormat);
  const query = musicSearch.query;
  const setQuery = musicSearch.setQuery;
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const selectSearchTab = useCallback((tab: SearchTab) => {
    writeStoredSearchTab(tab);
  }, []);
  // Which services each tab offers: Discover only picks YouTube or Spotify.
  const sourceOptions: (keyof SearchSources)[] =
    searchTab === "discover" ? ["spotify", "youtube"] : ["local", "spotify", "youtube", "youtubeLink", "instagramLink"];
  // The ticked services for the open tab: Discover keeps its own set.
  const activeSources = searchTab === "discover" ? discoverSources : searchSources;
  const [dismissedSearches, setDismissedSearches] = useState<string[]>([]);
  const searchHistoryRef = useRef<string[]>([]);
  const dismissedSearchesRef = useRef<string[]>([]);
  const applySearchHistory = (history: string[], dismissed: string[]) => {
    searchHistoryRef.current = history;
    dismissedSearchesRef.current = dismissed;
    setSearchHistory(history);
    setDismissedSearches(dismissed);
  };
  const suggestions = useSearchSuggestions(query, suggestionsOpen);
  const suggestionItems = useMemo(() => buildSearchSuggestionItems(searchHistory, suggestions, dismissedSearches, query, locale), [searchHistory, suggestions, dismissedSearches, query, locale]);
  const searchContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const suppressSearchBlurRef = useRef(false);
  // One keyboard source only: useSearchViewport owns the hook, and its flag is
  // not gated on the suggestion list so the shell can still hide its bars.
  const { maxHeight: suggestionsMaxHeight, keyboardOpen: virtualKeyboardOpen } = useSearchViewport(suggestionsOpen, searchContainerRef);
  const mobileSearchKeyboardOpen = virtualKeyboardOpen && view === "search" && searchTab === "search";

  useEffect(() => {
    if (!suggestionsOpen) return;
    const handleOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (searchContainerRef.current && target && !searchContainerRef.current.contains(target)) {
        setSuggestionsOpen(false);
      }
    };
    document.addEventListener("pointerdown", handleOutsidePointer);
    return () => document.removeEventListener("pointerdown", handleOutsidePointer);
  }, [suggestionsOpen]);
  const persistSearchHistory = (history: string[], dismissed: string[], reactivate?: string) => {
    let next = { history, dismissed };
    try {
      next = mergeSearchHistorySnapshots(
        { history, dismissed },
        {
          history: parseSearchHistory(localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY), locale),
          dismissed: parseDismissedSearches(localStorage.getItem(DISMISSED_SEARCHES_STORAGE_KEY), locale),
        },
        locale,
        reactivate,
      );
    } catch { /* Keep the in-memory merge. */ }
    applySearchHistory(next.history, next.dismissed);
    try {
      localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(next.history));
      localStorage.setItem(DISMISSED_SEARCHES_STORAGE_KEY, JSON.stringify(next.dismissed));
    } catch { /* Keep session history. */ }
  };
  const readSearchHistory = () => {
    try {
      const storedHistory = parseSearchHistory(localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY), locale);
      const storedDismissed = parseDismissedSearches(localStorage.getItem(DISMISSED_SEARCHES_STORAGE_KEY), locale);
      const dismissed = mergeSearchHistoryEntries(storedDismissed, dismissedSearchesRef.current, locale);
      const history = filterSearchHistoryEntries(
        mergeSearchHistoryEntries(storedHistory, searchHistoryRef.current, locale),
        dismissed,
        locale,
      );
      applySearchHistory(history, dismissed);
    } catch {
      applySearchHistory([], []);
    }
  };
  // Another tab's search must not overwrite this tab's history. Storage events
  // carry one key at a time, so each side is merged and the new entries are
  // written back only when the stored snapshot is missing them.
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (event.key === null) {
        applySearchHistory([], []);
        return;
      }
      if (event.key !== SEARCH_HISTORY_STORAGE_KEY && event.key !== DISMISSED_SEARCHES_STORAGE_KEY) return;
      try {
        if (event.key === SEARCH_HISTORY_STORAGE_KEY) {
          if (event.newValue === null) {
            applySearchHistory([], dismissedSearchesRef.current);
            return;
          }
          const incoming = parseSearchHistory(event.newValue, locale);
          const storedDismissed = parseDismissedSearches(localStorage.getItem(DISMISSED_SEARCHES_STORAGE_KEY), locale);
          const dismissed = filterSearchHistoryEntries(
            mergeSearchHistoryEntries(storedDismissed, dismissedSearchesRef.current, locale),
            incoming,
            locale,
          );
          const history = filterSearchHistoryEntries(
            mergeSearchHistoryEntries(incoming, searchHistoryRef.current, locale),
            dismissed,
            locale,
          );
          applySearchHistory(history, dismissed);
          const storedHistory = parseSearchHistory(localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY), locale);
          if (hasNewSearchHistoryEntries(history, storedHistory, locale)) {
            localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(history));
          }
          if (hasNewSearchHistoryEntries(dismissed, storedDismissed, locale)) {
            localStorage.setItem(DISMISSED_SEARCHES_STORAGE_KEY, JSON.stringify(dismissed));
          }
          return;
        }
        if (event.newValue === null) {
          applySearchHistory(searchHistoryRef.current, []);
          return;
        }
        const incomingDismissed = parseDismissedSearches(event.newValue, locale);
        const storedHistory = parseSearchHistory(localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY), locale);
        const dismissed = mergeSearchHistoryEntries(incomingDismissed, dismissedSearchesRef.current, locale);
        const history = filterSearchHistoryEntries(
          mergeSearchHistoryEntries(storedHistory, searchHistoryRef.current, locale),
          dismissed,
          locale,
        );
        applySearchHistory(history, dismissed);
        if (hasNewSearchHistoryEntries(history, storedHistory, locale)) {
          localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(history));
        }
        const storedDismissed = parseDismissedSearches(localStorage.getItem(DISMISSED_SEARCHES_STORAGE_KEY), locale);
        if (hasNewSearchHistoryEntries(dismissed, storedDismissed, locale)) {
          localStorage.setItem(DISMISSED_SEARCHES_STORAGE_KEY, JSON.stringify(dismissed));
        }
      } catch {
        // Storage can be unavailable; the in-memory merge still stands.
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [locale]);
  const submitSearch = (value: string) => {
    const trimmed = value.trim();
    setSuggestionsOpen(false);
    setActiveSuggestion(-1);
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      searchInputRef.current?.blur();
      if (document.activeElement instanceof HTMLElement && searchContainerRef.current?.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    }
    // Too short to search: the tap only closes the keyboard, it must not clear
    // the external results or run a one-letter local search.
    if (trimmed.length < 2) return;
    const next = addSearchHistoryEntry(searchHistory, dismissedSearches, trimmed, locale);
    persistSearchHistory(next.history, next.dismissed, trimmed);
    musicSearch.submitSearch(trimmed);
  };
  const removeSearchHistory = (value: string) => {
    const next = removeSearchHistoryEntry(searchHistory, dismissedSearches, value, locale);
    persistSearchHistory(next.history, next.dismissed);
    setActiveSuggestion(-1);
  };
  // Single source: the Musics folder. The list reads from disk, IndexedDB holds no audio.
  const diskLibrary = useDiskLibrary();
  const localTracks = diskLibrary.tracks;
  const [recentDownloadedTracks, setRecentDownloadedTracks] = useState<Record<string, LocalTrack>>({});
  const reloadDisk = diskLibrary.reload;
  const [fileFeedback, setFileFeedback] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [downloadFeedback, setDownloadFeedback] = useState<string | null>(null);
  const [playlistEditOpen, setPlaylistEditOpen] = useState(false);
  const [playlistSearch, setPlaylistSearch] = useState("");
  const [playlistAddOpen, setPlaylistAddOpen] = useState(false);
  const [playlistViewFeedback, setPlaylistViewFeedback] = useState<string | null>(null);
  const [playlistBulkDownload, setPlaylistBulkDownload] = useState<PlaylistBulkDownloadState | null>(null);
  // The bulk button opens a quality menu when the list holds videos.
  const [bulkQualityMenuOpen, setBulkQualityMenuOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const localUrlsRef = useRef(new Map<string, string>());
  const appliedIdentityMappingRef = useRef("");
  const playlistBulkRunningRef = useRef(false);
  // Stop: queued ones never start, the current one finishes. Cancel: the current one stops too, half work is deleted.
  const bulkStopRef = useRef(false);
  const bulkCancelRef = useRef(false);
  const bulkCurrentIdRef = useRef<string | null>(null);
  const bulkQueueRef = useRef<ExternalTrack[]>([]);
  const bulkNextIndexRef = useRef(0);
  const bulkQualityRef = useRef<PodcastQuality | undefined>(undefined);
  // The serial download queue knows the running bulk by this id; stop halts it.
  const bulkBatchIdRef = useRef<string | null>(null);

  // Every page-level sheet, menu and panel is one back level. Back runs the
  // same close path as the panel's own button, and a tap-away releases its
  // level, so the next back press is never swallowed by a ghost.
  useNavLayer("search-mode-menu", modeMenuOpen, () => setModeMenuOpen(false));
  useNavLayer("bulk-quality-menu", bulkQualityMenuOpen, () => setBulkQualityMenuOpen(false));
  useNavLayer("recents-quality-menu", recentsQualityFor !== null, () => setRecentsQualityFor(null));
  useNavLayer("recents-picker", recentsPickerFor !== null, () => setRecentsPickerFor(null));
  useNavLayer("playlist-edit", playlistEditOpen, () => setPlaylistEditOpen(false));
  useNavLayer("playlist-add", playlistAddOpen, () => setPlaylistAddOpen(false));
  useNavLayer("pwa-video", pwaVideo !== null, () => {
    pwaResolveSeq.current += 1;
    setPwaVideo(null);
  });

  // Escape or a click anywhere else closes the podcast quality menus; without
  // this they stayed open until their own button was tapped again.
  useEffect(() => {
    if (!recentsQualityFor && !bulkQualityMenuOpen) return;
    const closeQualityMenus = () => {
      setRecentsQualityFor(null);
      setBulkQualityMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeQualityMenus();
    };
    const handlePointerDown = (event: PointerEvent) => {
      // The trigger and its menu share the [data-quality-menu] wrapper, so a tap
      // on the trigger keeps its own toggle behaviour.
      if (event.target instanceof Element && event.target.closest("[data-quality-menu]")) return;
      closeQualityMenus();
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [recentsQualityFor, bulkQualityMenuOpen]);

  // The YouTube key lives in the browser only; no writes before the read lands.
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => loadYoutubeKey())
      .then((youtubeStored) => {
        if (cancelled) return;
        if (youtubeStored) setYoutubeKey(youtubeStored);
        setKeysReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const library = useLibrary();  const libraryHydrated = library.hydrated;
  const remapTrackIds = library.remapTrackIds;

  useEffect(() => {
    if (!libraryHydrated) return;
    const entries = Object.entries(diskLibrary.legacyIdMapping).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    if (entries.length === 0) return;
    const signature = JSON.stringify(entries);
    if (appliedIdentityMappingRef.current === signature) return;
    // Song remixes follow the same id change as likes and playlists.
    remapTrackRemixKeys(diskLibrary.legacyIdMapping);
    if (remapTrackIds(diskLibrary.legacyIdMapping)) {
      appliedIdentityMappingRef.current = signature;
    }
  }, [diskLibrary.legacyIdMapping, libraryHydrated, remapTrackIds]);

  const visibleLibraryTracks = useMemo(
    () =>
      LIBRARY_TRACKS.filter(
        (track) => !library.removedTrackIds.includes(track.id),
      ),
    [library.removedTrackIds],
  );

  const handleDownloaded = useCallback((track: LocalTrack) => {
    // The server wrote the file into the Musics folder; watch until it shows
    // in the list so the page never needs a refresh.
    if (track.fileName) void diskLibrary.reloadUntilVisible(track.fileName);
    else void reloadDisk();
    if (track.externalId) {
      setRecentDownloadedTracks((previous) => ({
        ...previous,
        [track.externalId!]: track,
      }));
    }
    setDownloadFeedback(t.download.added({ title: track.title }));
    window.setTimeout(() => setDownloadFeedback((current) => (current === t.download.added({ title: track.title }) ? null : current)), 4000);
  }, [t, diskLibrary, reloadDisk]);

  // Bulk download cancel confirmation.
  const [pendingBulkCancel, setPendingBulkCancel] = useState(false);
  // Player-menu trash: the track to remove once confirmed, with the same
  // dialog as the row trash. Held here, so a track change while the dialog
  // is open never deletes the next song.
  const [pendingCurrentRemoval, setPendingCurrentRemoval] = useState<Track | null>(null);

  /** Stop: the current download finishes, the queue halts. Restart resumes where it left off. */
  const handleStopBulkDownload = useCallback(() => {
    if (!playlistBulkRunningRef.current) return;
    bulkStopRef.current = true;
    const batchId = bulkBatchIdRef.current;
    if (batchId) playlistDownloader.stopBatch(batchId);
    setPlaylistBulkDownload((previous) =>
      previous?.running ? { ...previous, stopRequested: true } : previous,
    );
  }, [playlistDownloader]);

  /** Cancel (confirmed): the current download stops, the half file is deleted, finished ones stay. */
  const handleCancelBulkDownload = useCallback(() => {
    if (!playlistBulkRunningRef.current) return;
    bulkCancelRef.current = true;
    const currentId = bulkCurrentIdRef.current;
    if (currentId) playlistDownloader.cancelDownload(currentId);
    const batchId = bulkBatchIdRef.current;
    if (batchId) playlistDownloader.stopBatch(batchId);
    setPendingBulkCancel(false);
  }, [playlistDownloader]);


  const handleSaveYoutubeKey = useCallback((key: YoutubeKey): boolean => {
    const saved = saveYoutubeKey(key);
    if (saved) setYoutubeKey(key);
    return saved;
  }, []);

  // The backup key is optional: saving or clearing it never blocks a search.
  const handleRemoveYoutubeKey = useCallback(async (): Promise<boolean> => {
    const cleared = await clearYoutubeKey();
    if (cleared) setYoutubeKey(null);
    return cleared;
  }, []);

  // Duration is learned while playing; never stored permanently with the disk list.
  const handleLocalDuration = useCallback(() => {}, []);

  const allTracks = useMemo<Track[]>(
    () => [...visibleLibraryTracks, ...localTracks],
    [visibleLibraryTracks, localTracks],
  );

  const resolveContextTracksRef = useRef<(contextKey: string) => Track[]>(() => []);
  const resolveContextTracks = useCallback(
    (contextKey: string) => resolveContextTracksRef.current(contextKey),
    [],
  );

  const [wrappedMetaCache, setWrappedMetaCache] = useState<WrappedMetaCache>(() => loadMetaCache());
  useEffect(() => {
    const refresh = () => setWrappedMetaCache(loadMetaCache());
    refresh();
    window.addEventListener("storage", refresh);
    window.addEventListener("turkify-wrapped-meta-changed", refresh);
    return () => {
      window.removeEventListener("storage", refresh);
      window.removeEventListener("turkify-wrapped-meta-changed", refresh);
    };
  }, []);

  const player = useAudioPlayer({
    onLocalDuration: handleLocalDuration,
    likedIds: library.likedIds,
    playlists: library.playlists,
    pool: allTracks,
    restoreReady: libraryHydrated && !diskLibrary.isLoading,
    idMapping: diskLibrary.legacyIdMapping,
    resolveContextTracks,
    wrappedMetaCache,
  });

  // A new pulled packet fills only missing stored choices. Flat/default is a
  // user choice, and a packet fingerprint prevents adoption on every launch.
  // Per-song remix and history keep their own sync rules. The effect waits for
  // every store to hydrate and reads live inputs when the bundle arrives.
  const adoptInputsRef = useRef({ codecPreference, player, legacyIdMapping: diskLibrary.legacyIdMapping });
  useEffect(() => {
    adoptInputsRef.current = { codecPreference, player, legacyIdMapping: diskLibrary.legacyIdMapping };
  });
  useEffect(() => {
    if (!pulledSettingsReady({
      keysReady,
      formatHydrated: codecPreference.hydrated,
      playerHydrated: player.settingsHydrated,
    })) return;
    let cancelled = false;
    const adopt = () => {
      void (async () => {
        const { codecPreference, player, legacyIdMapping } = adoptInputsRef.current;
        try {
          const res = await fetch("/api/device-keys", { cache: "no-store" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          if (cancelled) return;
          const bundle = ((await res.json()) as { bundle?: Record<string, unknown> | null }).bundle;
          if (!bundle || typeof bundle !== "object" || cancelled) return;
          const plan = planPulledSettingsAdoption(
            bundle,
            readPulledSettingsFingerprint(),
            {
              youtube: loadYoutubeKey() !== null,
              audioFormat: readStoredAudioFormat() !== null,
              eq: readStoredEq() !== null,
              remix: readStoredRemix() !== null,
            },
          );
          let storageComplete = true;
          if (plan.apply.youtube && isValidYoutubeKey(bundle.youtube)) {
            if (saveYoutubeKey(bundle.youtube)) setYoutubeKey({ ...bundle.youtube });
            else storageComplete = false;
          }
          const parsedFormat = parseAudioFormat(bundle.audioFormat);
          if (plan.apply.audioFormat && typeof bundle.audioFormat === "string" && parsedFormat.ok) {
            storageComplete = codecPreference.setAudioFormat(parsedFormat.value) && storageComplete;
          }
          if (plan.apply.eq && Array.isArray(bundle.eq)) {
            player.setEq(sanitizeEq(bundle.eq));
            storageComplete = readStoredEq() !== null && storageComplete;
          }
          if (plan.apply.remix && bundle.remix && typeof bundle.remix === "object") {
            player.setGeneralRemix(sanitizeRemix(bundle.remix));
            storageComplete = readStoredRemix() !== null && storageComplete;
          }
          storageComplete = adoptWrappedTransferFields(
            bundle,
            window.localStorage,
            { mapping: legacyIdMapping },
          ) && storageComplete;
          if (plan.isNew && plan.fingerprint && storageComplete) {
            markPulledSettingsAdopted(plan.fingerprint);
          }
          {
            // Per-track remix from the main device: its value wins for every
            // song this phone has not re-tuned since the last sync, so a remix
            // changed there updates here and one set on the phone stays. A
            // bundle without the field means the main device holds none.
            // File-name ids (`disk-...`) are mapped onto this phone's ids.
            const incoming = bundle.trackRemix;
            const { adopted, changed } = syncTrackRemixMap(
              incoming && typeof incoming === "object" && !Array.isArray(incoming) ? incoming : {},
              readAdoptedTrackRemix(),
              { read: readTrackRemix, write: writeTrackRemix, remove: removeTrackRemix },
              (key) => legacyIdMapping[key] ?? key,
            );
            writeAdoptedTrackRemix(adopted);
            if (changed.length > 0) player.refreshTrackRemix(changed);
          }
          if (bundle.history && typeof bundle.history === "object" && !Array.isArray(bundle.history)) {
            // Old file-name ids ride along as their extension-independent
            // counterparts, so a renamed track keeps its plays.
            const remapped: Record<string, unknown> = {};
            for (const [id, entry] of Object.entries(bundle.history as Record<string, unknown>)) {
              remapped[legacyIdMapping[id] ?? id] = entry;
            }
            player.mergeListeningHistory(remapped);
          }
          window.dispatchEvent(new CustomEvent("turkify-settings-adoption-result", {
            detail: { ok: true },
          }));
        } catch (error) {
          if (cancelled) return;
          window.dispatchEvent(new CustomEvent("turkify-settings-adoption-result", {
            detail: {
              ok: false,
              message: error instanceof Error ? error.message : String(error),
            },
          }));
        }
      })();
    };
    const timer = setTimeout(adopt, 0);
    window.addEventListener("turkify-library-updated", adopt);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("turkify-library-updated", adopt);
    };
  }, [keysReady, codecPreference.hydrated, player.settingsHydrated]);

  const nativePlaybackSnapshotRef = useRef<{
    playing: boolean;
    title: string | null;
    artist: string | null;
    cover: string | null;
    /** https cover of a song that is not downloaded; the native side caches it. */
    coverUrl: string | null;
    position: number;
    duration: number;
    playbackRate: number;
    liked: boolean;
  } | null>(null);
  const nativePlaybackTimerRef = useRef<number | null>(null);
  const nativePlaybackLastSentAtRef = useRef(0);

  useEffect(() => () => {
    if (nativePlaybackTimerRef.current !== null) {
      window.clearTimeout(nativePlaybackTimerRef.current);
      nativePlaybackTimerRef.current = null;
    }
  }, []);

  const tracksById = useMemo(() => {
    const map = new Map<string, Track>();
    for (const t of allTracks) map.set(t.id, t);
    return map;
  }, [allTracks]);

  const downloadedLocalByExternalId = useMemo(() => {
    const map = new Map<string, LocalTrack>();
    for (const local of Object.values(recentDownloadedTracks)) {
      if (local.externalId) map.set(local.externalId, local);
    }
    for (const local of localTracks) {
      if (local.externalId) map.set(local.externalId, local);
    }
    return map;
  }, [localTracks, recentDownloadedTracks]);
  const downloadedFormatsByExternalId = useMemo(() => {
    const formats: Record<string, FormatInfo> = {};
    for (const local of [...Object.values(recentDownloadedTracks), ...localTracks]) {
      if (!local.externalId || !local.fileName) continue;
      const format = inferDownloadedFormatInfo(
        local.fileName,
        local.fileSize,
        local.duration,
        Boolean(local.videoHeight),
      );
      if (format) formats[local.externalId] = format;
    }
    return formats;
  }, [localTracks, recentDownloadedTracks]);

  /**
   * The picture the video window shows for the playing podcast.
   *
   * A downloaded file always wins: it carries the quality the user picked, so
   * downloading 144p while a 480p stream plays switches the picture to 144p,
   * and an audio-only download switches the picture off entirely. With no
   * file yet, an undownloaded podcast streams video-only at the default
   * height. Anything that is not a podcast has no picture.
   */
  const dockVideoSource = useMemo(() => {
    const track = player.currentTrack;
    if (!track || track.source !== "local") return null;
    const downloaded = downloadedLocalByExternalId.get(track.id);
    if (downloaded) return downloaded.videoHeight ? downloaded.objectUrl ?? null : null;
    // A video the user added plays its own picture, no stream needed.
    if (track.hasVideo) return track.objectUrl ?? null;
    if (!track.podcast) return null;
    if (track.videoHeight) return track.objectUrl ?? null;
    return streamedVideoUrl(track.objectUrl ?? "");
  }, [player.currentTrack, downloadedLocalByExternalId]);

  // The phone's own stream resolves ahead of the element, the way the sound
  // does: the scheme handler would otherwise run yt-dlp on the main thread.
  const [resolvedVideoSource, setResolvedVideoSource] = useState<string | null>(null);
  useEffect(() => {
    if (!dockVideoSource?.startsWith(LOCAL_STREAM_PREFIX)) return;
    let cancelled = false;
    void fetch(`/api/stream/resolve?${dockVideoSource.split("?")[1] ?? ""}`, { cache: "no-store" })
      .then((response) => {
        if (!cancelled && response.ok) setResolvedVideoSource(dockVideoSource);
      })
      .catch(() => {
        // No address means no picture; the sound keeps playing.
      });
    return () => {
      cancelled = true;
    };
  }, [dockVideoSource]);
  const dockVideoUrl =
    dockVideoSource?.startsWith(LOCAL_STREAM_PREFIX) && resolvedVideoSource !== dockVideoSource
      ? null
      : dockVideoSource;

  // A new track opens its video window again, even after a PiP close. Derived
  // during render instead of an effect, so the dock never flashes closed.
  const [videoDockTrackId, setVideoDockTrackId] = useState(player.currentTrackId);
  if (videoDockTrackId !== player.currentTrackId) {
    setVideoDockTrackId(player.currentTrackId);
    setVideoDockOpen(true);
  }
  // Most listened, mixed: a heavy list jumps ahead, unless a song outlistens it.
  //
  // The ranking needs both halves of `allTracks`. Lists hydrate from
  // `/api/library` in one small read, the songs from `/api/media/list` over a
  // folder that can hold hundreds of files. Ranking in between shows a
  // lists-only grid that rearranges itself the moment the songs land. So the
  // grid stays empty until the songs have arrived once; later reloads keep
  // the list that is already on screen.
  const featuredReady =
    libraryHydrated && (localTracks.length > 0 || !diskLibrary.isLoading);
  const featuredItems = useMemo(
    () =>
      featuredReady
        ? rankFeaturedItems(allTracks, library.playlists, player.listeningHistory)
        : [],
    [featuredReady, allTracks, library.playlists, player.listeningHistory],
  );
  const featuredTracks = useMemo(
    () => featuredItems.flatMap((item) => (item.kind === "track" ? [item.track] : [])),
    [featuredItems],
  );
  // Everything already in hand, matched by name: files on disk (and ones that
  // just finished), liked songs that were never downloaded, and songs saved
  // into lists.
  const ownedSongs = useMemo(
    () => [
      ...allTracks,
      ...Object.values(recentDownloadedTracks),
      ...library.externalTracks,
      ...library.playlists.flatMap((playlist) => playlist.importedTracks ?? []),
    ],
    [allTracks, recentDownloadedTracks, library.externalTracks, library.playlists],
  );
  const wrappedMusicTracks = useMemo(
    () => ownedSongs.filter((track) => !isVideoTrack(track)),
    [ownedSongs],
  );
  const openWrapped = useCallback(() => {
    wrappedResumeRef.current = player.isPlaying;
    // Flush before the pause fade and before the story reads its first stats.
    player.flushListeningMetrics();
    if (player.isPlaying) player.toggle();
    const preview = computeWrappedStats({
      year: wrappedSeason?.year ?? new Date().getFullYear(),
      tracks: wrappedMusicTracks,
      history: player.listeningHistory,
      yearly: loadWrappedYearly(),
    });
    if (preview.hasData) {
      const first = buildWrappedAudioSlots(preview, wrappedMusicTracks)[0];
      if (first) primeWrappedAudio(first);
    }
    setWrappedOpen(true);
  }, [player, wrappedSeason?.year, wrappedMusicTracks]);
  const closeWrapped = useCallback(() => {
    setWrappedOpen(false);
    if (wrappedResumeRef.current) {
      wrappedResumeRef.current = false;
      // The story's soundbed fades for 550 ms; do not overlap the main player.
      window.setTimeout(() => player.toggle(), 600);
    }
  }, [player]);
  // `pickDiscoverSeeds` weighs plays by how recently they happened, so it wants
  // a clock reading. It is taken once when the module loads on the client, so
  // the first render already has the real time.
  const discoverClock = DISCOVER_CLOCK;
  // A video channel is not a music artist, so it never seeds the song feed.
  const discoverSongSources = useMemo(
    () => ownedSongs.filter((track) => !isVideoTrack(track)),
    [ownedSongs],
  );
  const discoverSeeds = useMemo(() => {
    const listened = pickDiscoverSeeds(discoverSongSources, player.listeningHistory, discoverClock);
    return listened.length > 0 ? listened : libraryArtistSeeds(discoverSongSources);
  }, [discoverSongSources, player.listeningHistory, discoverClock]);
  const discover = useDiscover({
    ready: featuredReady,
    active: view === "search" && searchTab === "discover",
    musicSeeds: discoverSeeds,
    sources: { youtube: discoverSources.youtube, spotify: discoverSources.spotify },
    youtubeKey,
  });

  // Session object URLs are tracked with a registry and cleaned on close.
  useEffect(() => {
    const registry = localUrlsRef.current;
    return () => {
      for (const url of registry.values()) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      registry.clear();
    };
  }, []);

  /**
   * A new page opens at its top; a back step puts the old position back.
   *
   * The window itself is what scrolls - there is no inner scroller - so it
   * keeps the position of the page you left behind. Tapping a playlist from
   * halfway down the library dropped you into the middle of its track list,
   * which reads as the app having lost your place rather than having moved.
   *
   * Keyed on the page and the open playlist, so it fires on a page change and
   * on nothing that happens inside one: filtering a list, switching the home
   * tab, or the library growing during a transfer all leave your position
   * where you put it.
   */
  const restoreScrollRef = useRef<number | null>(null);
  useEffect(() => {
    const restore = restoreScrollRef.current;
    restoreScrollRef.current = null;
    window.scrollTo(0, restore ?? 0);
  }, [view, selectedPlaylistId]);

  // The page the app is on comes from this render; the callbacks above are
  // rebuilt when it changes, so a step always remembers the right page.

  const handleNavigate = useCallback((next: MainView, playlistId?: string | null) => {
    // Every page change is one back step; its handler restores the view that
    // was on screen when the step was taken (the search text lives above the
    // view, so it is still there when that tab comes back).
    const previous = { view, selectedPlaylistId };
    const nextPlaylistId = next === "playlist" ? playlistId ?? null : previous.selectedPlaylistId;
    if (previous.view === next && previous.selectedPlaylistId === nextPlaylistId) return;
    const scrollY = window.scrollY;
    pushNavLayer(`view:${previous.view}`, () => {
      restoreScrollRef.current = scrollY;
      setView(previous.view);
      setSelectedPlaylistId(previous.selectedPlaylistId);
    });
    setView(next);
    if (next === "playlist") {
      setSelectedPlaylistId(playlistId ?? null);
    }
    // Navigating closes the edit and add-song panels, as if never opened.
    setPlaylistEditOpen(false);
    setPlaylistAddOpen(false);
    setPlaylistViewFeedback(null);
    setPlaylistSearch("");
  }, [view, selectedPlaylistId]);

  const openUpdateSettings = useCallback(() => {
    handleNavigate("settings");
    setUpdateFocusToken((value) => value + 1);
  }, [handleNavigate]);

  // Picking from library rows opens the full list view; panels close.
  const handleSelectPlaylist = useCallback((playlistId: string | null) => {
    const previous = { view, selectedPlaylistId };
    if (previous.view === "playlist" && previous.selectedPlaylistId === playlistId) return;
    const scrollY = window.scrollY;
    pushNavLayer(`view:${previous.view}`, () => {
      restoreScrollRef.current = scrollY;
      setView(previous.view);
      setSelectedPlaylistId(previous.selectedPlaylistId);
    });
    setSelectedPlaylistId(playlistId);
    setView("playlist");
    setPlaylistEditOpen(false);
    setPlaylistAddOpen(false);
    setPlaylistViewFeedback(null);
    setPlaylistSearch("");
  }, [view, selectedPlaylistId]);

  /** The detail page's visible back button walks the same history step. */
  const handleBackToLibrary = useCallback(() => {
    if (!turkifyBack()) handleNavigate("library");
  }, [handleNavigate]);

  const handleFiles = useCallback((files: FileList | null) => {
    setFileFeedback(null);
    setFileError(null);
    if (!files || files.length === 0) return;
    const added: LocalTrack[] = [];
    const filesToSave: { track: LocalTrack; blob: Blob }[] = [];
    const rejected: string[] = [];
    const base = Date.now();
    Array.from(files).forEach((file, i) => {
      const isVideo = file.type.startsWith("video/") || isVideoFileName(file.name);
      const typeOk =
        file.type.startsWith("audio/") ||
        file.type.startsWith("video/") ||
        MEDIA_EXT.test(file.name);
      if (!typeOk) {
        rejected.push(file.name);
        return;
      }
      const title = file.name.replace(/\.[^.]+$/, "").trim() || t.files.untitled;
      const track: LocalTrack = {
        id: `local-${base}-${i}-${Math.floor(Math.random() * 10000)}`,
        title: title.slice(0, 80),
        artist: t.files.localArtist,
        album: t.files.localAlbum,
        duration: 0,
        cover: LOCAL_COVERS[(localTracks.length + added.length) % LOCAL_COVERS.length] ?? "/covers/demo-01.svg",
        source: "local",
        objectUrl: "",
        fileName: file.name,
        ...(isVideo ? { hasVideo: true } : {}),
      };
      added.push(track);
      filesToSave.push({ track, blob: file });
    });
    if (added.length > 0) {
      // Files write straight into the Musics folder; the list refreshes when all finish.
      void Promise.all(
        filesToSave.map((item) =>
          syncTrackToMusics(
            item.track.id,
            item.track.fileName ?? item.track.title,
            item.blob,
            item.track.hasVideo,
          ),
        ),
      ).then(async (results) => {
        const savedCount = results.filter(Boolean).length;
        const failedNames = filesToSave
          .filter((_, index) => !results[index])
          .map((item) => item.track.fileName ?? item.track.title);
        if (savedCount > 0) setFileFeedback(t.files.added({ count: savedCount }));
        if (failedNames.length > 0) {
          const message = t.files.saveFailed({ names: failedNames.slice(0, 3).join(", ") });
          setFileError((previous) => previous ? `${previous} ${message}` : message);
        }
        await reloadDisk();
      });
    }
    if (rejected.length > 0) {
      setFileError(
        t.files.unsupported({ names: rejected.slice(0, 3).join(", ") }),
      );
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [t, reloadDisk, localTracks.length]);

  // The playing song was taken out of the list it plays in. It keeps playing,
  // but the list's own button no longer pauses it: Play starts the list again.
  const [removedCurrent, setRemovedCurrent] = useState<{ playlistId: string; trackId: string } | null>(null);
  // Detached means the playing song is no longer in its list; a re-added song
  // playing again in the same list is attached, even while the latch is stale.
  const detachedPlaylist = removedCurrent
    ? library.playlists.find((playlist) => playlist.id === removedCurrent.playlistId)
    : undefined;
  const detachedPlaylistId =
    removedCurrent !== null &&
    removedCurrent.trackId === player.currentTrackId &&
    player.contextKey === `playlist:${removedCurrent.playlistId}` &&
    !(
      detachedPlaylist?.trackIds.includes(removedCurrent.trackId) ||
      (detachedPlaylist?.importedTracks ?? []).some((track) => track.id === removedCurrent.trackId)
    )
      ? removedCurrent.playlistId
      : null;

  const handleRemoveFromPlaylist = useCallback(
    (playlistId: string, trackId: string) => {
      library.removeTrackFromPlaylist(playlistId, trackId);
      player.removeTrackFromContext(trackId, `playlist:${playlistId}`);
      if (trackId === player.currentTrackId && player.contextKey === `playlist:${playlistId}`) {
        setRemovedCurrent({ playlistId, trackId });
      }
    },
    [library, player],
  );

  /**
   * Id → external record map of like/list copies. Rows render from the stream
   * copy, so like/delete reaches the right record through the raw id.
   */
  const externalSnapshotById = useMemo(() => {
    const map = new Map<string, ExternalTrack>();
    for (const track of library.externalTracks) map.set(track.id, track);
    for (const playlist of library.playlists) {
      for (const imported of playlist.importedTracks ?? []) {
        if (!map.has(imported.id)) map.set(imported.id, importedTrackToExternalTrack(imported));
      }
    }
    return map;
  }, [library.externalTracks, library.playlists]);

  /**
   * A downloaded song has two ids: its file's and its catalog one. A like may
   * sit under either (a row heart likes the catalog id, older likes and the
   * player used the file id), so every heart reads and clears both.
   */
  const likeAliasesById = useMemo(() => {
    const map = new Map<string, string[]>();
    const link = (from: string, to: string) => map.set(from, [...(map.get(from) ?? []), to]);
    for (const [externalId, local] of downloadedLocalByExternalId) {
      if (local.id === externalId) continue;
      link(local.id, externalId);
      link(externalId, local.id);
    }
    return map;
  }, [downloadedLocalByExternalId]);

  const collectTrackAliases = useCallback(
    (track: AliasTrack, local?: AliasTrack | null, snapshot?: AliasTrack | null) => {
      const aliases = new Set<string>();
      addTrackIdentityAliases(aliases, track);
      addTrackIdentityAliases(aliases, local);
      addTrackIdentityAliases(aliases, snapshot);
      const expand = (id: string) => {
        const linkedLocal = downloadedLocalByExternalId.get(id);
        if (linkedLocal) addTrackIdentityAliases(aliases, linkedLocal);
        for (const [externalId, localTrack] of downloadedLocalByExternalId) {
          if (localTrack.id !== id) continue;
          addAlias(aliases, externalId);
          addTrackIdentityAliases(aliases, localTrack);
        }
        for (const alias of likeAliasesById.get(id) ?? []) addAlias(aliases, alias);
        const mapped = diskLibrary.legacyIdMapping[id];
        if (mapped) addAlias(aliases, mapped);
        for (const [from, to] of Object.entries(diskLibrary.legacyIdMapping)) {
          if (to === id) addAlias(aliases, from);
        }
        const linkedSnapshot = externalSnapshotById.get(id);
        if (linkedSnapshot) addTrackIdentityAliases(aliases, linkedSnapshot);
      };
      // Two passes pick up aliases of aliases (legacy map -> file id -> catalog id).
      for (const id of [...aliases]) expand(id);
      for (const id of [...aliases]) expand(id);
      return [...aliases];
    },
    [downloadedLocalByExternalId, diskLibrary.legacyIdMapping, externalSnapshotById, likeAliasesById],
  );

  const purgeTrackEverywhere = useCallback(
    (aliases: string[]) => {
      const unique = [...new Set(aliases.filter(Boolean))];
      if (unique.length === 0) return;
      library.purgeTrackEverywhere(unique);
    },
    [library],
  );

  const removeRecentAliases = useCallback((aliases: string[]) => {
    const ids = new Set(aliases);
    setRecentDownloadedTracks((previous) => {
      const next = { ...previous };
      for (const [key, value] of Object.entries(next)) {
        const valueAliases = new Set<string>();
        addTrackIdentityAliases(valueAliases, value);
        if (ids.has(key) || [...valueAliases].some((id) => ids.has(id))) delete next[key];
      }
      return next;
    });
  }, []);

  const handleRemoveLocal = useCallback(
    async (trackId: string, explicitFileName?: string): Promise<boolean> => {
      setRemoveError(null);
      // Single source folder: dropping a track from the list must delete the file too.
      const removed =
        localTracks.find((t) => t.id === trackId) ?? downloadedLocalByExternalId.get(trackId);
      const fileName = removed?.fileName ?? explicitFileName;
      if (!fileName) return false;
      try {
        const response = await fetch("/api/media/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const aliases = collectTrackAliases(
          removed ?? { id: trackId, fileName },
          removed,
          externalSnapshotById.get(trackId),
        );
        purgeTrackEverywhere(aliases);
        for (const id of aliases) player.removeTrack(id);
        removeRecentAliases(aliases);
        await reloadDisk();
        return true;
      } catch {
        const title = removed?.title ?? fileName;
        setRemoveError(t.files.removeFailed({ title }));
        return false;
      }
    },
    [
      collectTrackAliases,
      downloadedLocalByExternalId,
      externalSnapshotById,
      localTracks,
      player,
      purgeTrackEverywhere,
      reloadDisk,
      removeRecentAliases,
      t,
    ],
  );

  const handleRemoveTrack = useCallback(
    (track: Track) => {
      const local =
        localTracks.find((candidate) => candidate.id === track.id) ??
        downloadedLocalByExternalId.get(track.id);
      if (isVideoTrack(track)) {
        const fileName = local?.fileName ?? (track.source === "local" ? track.fileName : undefined);
        if (fileName) {
          void handleRemoveLocal(local?.id ?? track.id, fileName);
          return;
        }
        const aliases = collectTrackAliases(track, local, externalSnapshotById.get(track.id));
        purgeTrackEverywhere(aliases);
        for (const id of aliases) player.removeTrack(id);
        removeRecentAliases(aliases);
        return;
      }
      if (track.source === "local") {
        void handleRemoveLocal(track.id, track.fileName);
        return;
      }
      player.removeTrack(track.id);
      library.removeLibraryTrack(track.id);
    },
    [
      collectTrackAliases,
      downloadedLocalByExternalId,
      externalSnapshotById,
      handleRemoveLocal,
      library,
      localTracks,
      player,
      purgeTrackEverywhere,
      removeRecentAliases,
    ],
  );

  const likedIdsWithAliases = useMemo(() => {
    const ids = new Set(library.likedIds);
    for (const id of library.likedIds) {
      for (const alias of likeAliasesById.get(id) ?? []) ids.add(alias);
    }
    return Array.from(ids);
  }, [library.likedIds, likeAliasesById]);

  // Play-state signal for the native playback card. Position updates are
  // throttled so the lock screen stays live without flooding the bridge.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const track = player.currentTrack;
    const playbackRate = Number.isFinite(player.remix.speed) && player.remix.speed > 0
      ? player.remix.speed
      : 1;
    nativePlaybackSnapshotRef.current = {
      playing: player.isPlaying,
      title: track?.title ?? null,
      artist: track?.artist ?? null,
      cover: track?.source === "local" ? track.coverFile ?? null : null,
      coverUrl: track?.cover?.startsWith("https://") ? track.cover : null,
      position: Number.isFinite(player.currentTime) ? Math.max(0, player.currentTime) : 0,
      duration: Number.isFinite(player.duration) ? Math.max(0, player.duration) : 0,
      playbackRate,
      liked: player.currentTrackId !== null && likedIdsWithAliases.includes(player.currentTrackId),
    };
    const send = () => {
      nativePlaybackTimerRef.current = null;
      const snapshot = nativePlaybackSnapshotRef.current;
      if (!snapshot) return;
      nativePlaybackLastSentAtRef.current = Date.now();
      void fetch("/api/playback/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(snapshot),
      }).catch(() => undefined);
    };
    const elapsed = Date.now() - nativePlaybackLastSentAtRef.current;
    const delay = nativePlaybackLastSentAtRef.current === 0
      ? 0
      : Math.max(0, 500 - elapsed);
    if (delay === 0) send();
    else if (nativePlaybackTimerRef.current === null) {
      nativePlaybackTimerRef.current = window.setTimeout(send, delay);
    }
  }, [likedIdsWithAliases, player.currentTime, player.currentTrack, player.currentTrackId, player.duration, player.isPlaying, player.remix.speed]);

  /** Unlikes every id the song is liked under; false when it is not liked. */
  const unlikeWithAliases = useCallback(
    (id: string): boolean => {
      const liked = [id, ...(likeAliasesById.get(id) ?? [])].filter((key) =>
        library.likedIds.includes(key),
      );
      if (liked.length === 0) return false;
      library.unlikeIds(liked);
      return true;
    },
    [library, likeAliasesById],
  );

  /** The heart on library rows: an external copy also processes its snapshot. */
  const handleToggleLike = useCallback(
    (id: string) => {
      if (unlikeWithAliases(id)) return;
      const snapshot = externalSnapshotById.get(id);
      if (snapshot) library.toggleExternalLike(snapshot);
      else library.toggleLike(id);
    },
    [externalSnapshotById, library, unlikeWithAliases],
  );

  /** The heart on search rows: a song already liked under its file id unlikes. */
  const handleToggleExternalLike = useCallback(
    (track: ExternalTrack) => {
      if (unlikeWithAliases(track.id)) return;
      library.toggleExternalLike(track);
    },
    [library, unlikeWithAliases],
  );

  useEffect(() => {
    const handleNativeLike = (event: Event) => {
      const detail = (event as CustomEvent<{ trackId?: unknown }>).detail;
      if (typeof detail?.trackId === "string" && detail.trackId) handleToggleLike(detail.trackId);
    };
    window.addEventListener("turkify-native-media-like", handleNativeLike);
    return () => window.removeEventListener("turkify-native-media-like", handleNativeLike);
  }, [handleToggleLike]);

  /** The trash in the Liked view: drops the external copy from likes. */
  const handleRemoveLiked = useCallback(
    (track: Track) => {
      const local =
        localTracks.find((candidate) => candidate.id === track.id) ??
        downloadedLocalByExternalId.get(track.id);
      if (isVideoTrack(track)) {
        const fileName = local?.fileName ?? (track.source === "local" ? track.fileName : undefined);
        if (fileName) {
          void handleRemoveLocal(local?.id ?? track.id, fileName).then((removed) => {
            if (removed) unlikeWithAliases(track.id);
          });
          return;
        }
        const aliases = collectTrackAliases(track, local, externalSnapshotById.get(track.id));
        purgeTrackEverywhere(aliases);
        for (const id of aliases) player.removeTrack(id);
        removeRecentAliases(aliases);
        return;
      }
      const downloaded = track.source === "local" && track.fileName
        ? track
        : downloadedLocalByExternalId.get(track.id);
      if (downloaded?.fileName) {
        // The liked row is also a real file: once the file is really gone,
        // drop the like too. A failed delete keeps both the file and the like.
        void handleRemoveLocal(track.id, downloaded.fileName).then((removed) => {
          if (removed) unlikeWithAliases(track.id);
        });
        return;
      }
      if (externalSnapshotById.has(track.id)) {
        player.removeTrack(track.id);
        // Its file id may hold the like too; the row only leaves with both.
        unlikeWithAliases(track.id);
        return;
      }
      handleRemoveTrack(track);
    },
    [
      collectTrackAliases,
      downloadedLocalByExternalId,
      externalSnapshotById,
      handleRemoveLocal,
      handleRemoveTrack,
      localTracks,
      player,
      purgeTrackEverywhere,
      removeRecentAliases,
      unlikeWithAliases,
    ],
  );

  /**
   * The trash in the player's three-dot menus. The playing track usually
   * carries its external id (a search hit, a like/list copy, or a download
   * played from its search row), which the list handlers cannot find on disk,
   * so the tap did nothing. Resolve it to what the library holds: the
   * downloaded file (deleted, as the row trash does), the like, and at least
   * the queue entry itself.
   */
  const handleRemoveCurrent = useCallback((track: Track) => {
    const onDisk =
      localTracks.find((local) => local.id === track.id) ??
      downloadedLocalByExternalId.get(track.id);
    const snapshot = externalSnapshotById.get(track.id);
    if (isVideoTrack(track)) {
      const aliases = collectTrackAliases(track, onDisk, snapshot);
      if (onDisk?.fileName) {
        void handleRemoveLocal(onDisk.id, onDisk.fileName);
      } else {
        purgeTrackEverywhere(aliases);
      }
      for (const id of aliases) player.removeTrack(id);
      removeRecentAliases(aliases);
      // The picture belongs to the removed video; do not leave it playing.
      setVideoDockOpen(false);
      return;
    }
    // Every id the song is liked under goes, with its stream copy.
    unlikeWithAliases(track.id);
    // The three-dot trash removes the song from the whole library, not one
    // list: every playlist entry (plain and imported) goes too.
    if (snapshot || onDisk) {
      library.detachTrackEverywhere(track.id);
      for (const playlist of library.playlists) {
        const listed =
          playlist.trackIds.includes(track.id) ||
          (playlist.importedTracks ?? []).some((item) => item.id === track.id);
        if (listed) library.removeTrackFromPlaylist(playlist.id, track.id);
      }
    }
    if (onDisk) {
      if (onDisk.id !== track.id) player.removeTrack(track.id);
      void handleRemoveLocal(onDisk.id);
      return;
    }
    if (snapshot || track.source === "local") {
      player.removeTrack(track.id);
      return;
    }
    handleRemoveTrack(track);
  }, [
    collectTrackAliases,
    downloadedLocalByExternalId,
    externalSnapshotById,
    handleRemoveLocal,
    handleRemoveTrack,
    library,
    localTracks,
    player,
    purgeTrackEverywhere,
    removeRecentAliases,
    unlikeWithAliases,
  ]);

  /**
   * Plays an undownloaded external hit on iOS: the computer resolves and
   * streams it through the turkifystream:// proxy. No paired computer means
   * no playback - the message says so instead of pretending.
   */
  const playExternalViaComputer = useCallback(
    (track: ExternalTrack, contextKey: string) => {
      setDownloadFeedback(t.download.iosConnecting);
      void pickStreamDevice().then((deviceUrl) => {
        if (!deviceUrl) {
          setDownloadFeedback(t.download.iosPlayNeedsComputer);
          window.setTimeout(() => setDownloadFeedback((current) => (current === t.download.iosPlayNeedsComputer ? null : current)), 8000);
          return;
        }
        setDownloadFeedback(null);
        const playable = externalToStreamedTrack(
          track,
          codecPreference.audioFormat,
          t,
          computerStreamObjectUrl(track, codecPreference.audioFormat, deviceUrl),
        );
        player.playTracks(
          [playable],
          playable.id,
          allTracks.map(toPlayerTrack),
          contextKey,
        );
      });
    },
    [allTracks, player, codecPreference.audioFormat, t],
  );

  /**
   * Plays an undownloaded external hit on iOS with the phone's own resolver.
   * The address is resolved first (warming the scheme handler's cache); when
   * even that fails, the paired computer is still there as the last resort.
   */
  const playExternalLocally = useCallback(
    (track: ExternalTrack, contextKey: string) => {
      setDownloadFeedback(t.download.pwaResolving);
      const query = externalStreamUrl(track, codecPreference.audioFormat).split("?")[1] ?? "";
      void fetch(`/api/stream/resolve?${query}`, { cache: "no-store" })
        .then((response) => {
          if (!response.ok) throw new Error("resolve failed");
          setDownloadFeedback(null);
          const playable = externalToStreamedTrack(
            track,
            codecPreference.audioFormat,
            t,
            localStreamObjectUrl(track, codecPreference.audioFormat),
          );
          player.playTracks(
            [playable],
            playable.id,
            allTracks.map(toPlayerTrack),
            contextKey,
          );
        })
        .catch(() => {
          playExternalViaComputer(track, contextKey);
        });
    },
    [allTracks, player, codecPreference.audioFormat, playExternalViaComputer, t],
  );

  const playExternalInPwa = useCallback(
    (track: ExternalTrack) => {
      if (player.isPlaying) player.toggle();
      setDownloadFeedback(t.download.pwaResolving);
      const requestId = ++pwaResolveSeq.current;
      void resolvePwaVideo(track, youtubeKey)
        .then((videoId) => {
          if (requestId !== pwaResolveSeq.current) return;
          setPwaVideo({ videoId, title: track.title, trackId: track.id });
          setDownloadFeedback(null);
        })
        .catch((err: unknown) => {
          if (requestId !== pwaResolveSeq.current) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setDownloadFeedback(t.download.pwaResolveFailed);
          window.setTimeout(() => setDownloadFeedback((current) => (current === t.download.pwaResolveFailed ? null : current)), 8000);
        });
    },
    [player, t, youtubeKey],
  );

  const playInContext = useCallback(
    (context: Track[], track: Track, contextKey: string, standalone = false) => {
      // Replaying the detached song from its list re-attaches it; the stale
      // latch must not survive the explicit play.
      setRemovedCurrent((previous) =>
        previous !== null &&
        contextKey === `playlist:${previous.playlistId}` &&
        track.id === previous.trackId &&
        context.some((candidate) => candidate.id === previous.trackId)
          ? null
          : previous,
      );
      // The phone has no /api/stream of its own: the native bridge does not
      // pipe audio. An undownloaded external hit becomes a download instead,
      // and playback starts the moment the file lands in the Musics folder -
      // the same road Android takes. The paired computer is only the fallback
      // for a build without the embedded downloader.
      const source = (track as { objectUrl?: string }).objectUrl ?? "";
      if (source.startsWith("/api/stream")) {
        const snapshot = externalSnapshotById.get(track.id);
        if (snapshot && !downloadedLocalByExternalId.get(track.id)) {
          if (isPwa) {
            playExternalInPwa(snapshot);
            return;
          }
          if (Capacitor.isNativePlatform()) {
            setDownloadFeedback(t.download.downloadingPlay);
            window.setTimeout(() => setDownloadFeedback((current) => (current === t.download.downloadingPlay ? null : current)), 6000);
            void searchDownloader.download(
              snapshot,
              (local) => {
                setDownloadFeedback(null);
                handleDownloaded(local);
                const playable = externalToDownloadedTrack(snapshot, local, t);
                player.playTracks(
                  [playable],
                  playable.id,
                  allTracks.map(toPlayerTrack),
                  contextKey,
                  // A link/recents row is a single song: the download must
                  // keep the same standalone session the streamed path uses.
                  standalone,
                );
              },
              undefined,
              (message) => {
                if (IS_IOS_NATIVE) {
                  playExternalLocally(snapshot, contextKey);
                  return;
                }
                setDownloadFeedback(`${t.download.failedPrefix} ${message}`);
              },
            );
            return;
          }
        }
      }
      // Local playback closes the PWA player; drop any resolve still in flight
      // so its late answer cannot reopen it.
      pwaResolveSeq.current += 1;
      setDownloadFeedback((current) => (current === t.download.pwaResolving ? null : current));
      setPwaVideo(null);
      player.playTracks(
        context.map(toPlayerTrack),
        track.id,
        allTracks.map(toPlayerTrack),
        contextKey,
        standalone,
      );
    },
    [allTracks, player, externalSnapshotById, downloadedLocalByExternalId, searchDownloader, handleDownloaded, playExternalLocally, playExternalInPwa, isPwa, t],
  );

  /**
   * Plays an external hit. On a phone an undownloaded one downloads first (no
   * /api/stream on the native bridge), then plays from disk; the paired
   * computer is the fallback when that fails. On the computer it streams.
   */
  // Long-press / right-click menus on every song list reach the queue here.
  const addToQueue = player.addToQueue;
  const trackQueue = useMemo<TrackQueueActions>(
    () => ({
      addTrack: (track) => addToQueue(toPlayerTrack(track)),
      addExternal: (track) => {
        const local = downloadedLocalByExternalId.get(track.id);
        return addToQueue(
          local
            ? externalToDownloadedTrack(track, local, t)
            : externalToStreamedTrack(track, codecPreference.audioFormat, t),
        );
      },
    }),
    [addToQueue, codecPreference.audioFormat, downloadedLocalByExternalId],
  );

  const handlePlayExternal = useCallback(
    (track: ExternalTrack, remember = true, contextKey?: string) => {
      if (remember) rememberSearchTap(track);
      const local = downloadedLocalByExternalId.get(track.id);
      if (!local && isPwa) {
        playExternalInPwa(track);
        return;
      }
      if (!local && Capacitor.isNativePlatform()) {
        setDownloadFeedback(t.download.downloadingPlay);
        window.setTimeout(() => setDownloadFeedback((current) => (current === t.download.downloadingPlay ? null : current)), 6000);
        // A video card must land as a video file; the audio default would strip
        // the picture. Fall back to the streaming height when none is stored.
        const videoQuality: PodcastQuality = podcastQuality === "audio" ? "480" : podcastQuality;
        void searchDownloader.download(
          track,
          (downloaded) => {
            setDownloadFeedback(null);
            handleDownloaded(downloaded);
            const playable = externalToDownloadedTrack(track, downloaded, t);
            player.playTracks(
              [playable],
              playable.id,
              allTracks.map(toPlayerTrack),
              `local:${track.id}`,
            );
          },
          undefined,
          (message) => {
            // A build without the embedded downloader, or a refused stream,
            // falls back to the phone's own resolver first, then the computer.
            if (IS_IOS_NATIVE) {
              playExternalLocally(track, `stream:${track.id}`);
              return;
            }
            setDownloadFeedback(`${t.download.failedPrefix} ${message}`);
          },
          track.podcast === true ? { quality: videoQuality, podcast: true } : undefined,
        );
        return;
      }
      const playable = local
        ? externalToDownloadedTrack(track, local, t)
        : externalToStreamedTrack(track, codecPreference.audioFormat, t);
      // Local playback closes the PWA player; drop any resolve still in flight
      // so its late answer cannot reopen it.
      pwaResolveSeq.current += 1;
      setDownloadFeedback((current) => (current === t.download.pwaResolving ? null : current));
      setPwaVideo(null);
      player.playTracks(
        [playable],
        playable.id,
        allTracks.map(toPlayerTrack),
        contextKey ?? `search:external:${track.id}`,
        true,
      );
    },
    [player, codecPreference.audioFormat, downloadedLocalByExternalId, allTracks, searchDownloader, handleDownloaded, rememberSearchTap, playExternalLocally, playExternalInPwa, isPwa, t, podcastQuality],
  );

  // The catalog id of the song in the player. The Discover feed lists catalog
  // ids; a copy played from the library carries its file id instead, so the two
  // are matched through the id aliases, as the hearts already are.
  const currentCatalogId = useMemo(() => {
    const id = player.currentTrackId;
    if (id === null) return null;
    if (downloadedLocalByExternalId.has(id)) return id;
    return likeAliasesById.get(id)?.find((alias) => downloadedLocalByExternalId.has(alias)) ?? id;
  }, [player.currentTrackId, downloadedLocalByExternalId, likeAliasesById]);

  // The PWA video player is separate from the audio player; while it is open its
  // song is the one the Discover card marks as playing.
  const pwaPlayingId = isPwa && pwaVideo ? pwaVideo.trackId : null;

  // Tapping the card that is already playing pauses it instead of starting over.
  const handleDiscoverPlay = useCallback(
    (track: ExternalTrack) => {
      if (pwaPlayingId !== null && track.id === pwaPlayingId) {
        // The PWA video player has no pause; a second tap closes it, as its X does.
        pwaResolveSeq.current += 1;
        setPwaVideo(null);
        return;
      }
      const currentId = player.currentTrackId;
      const isCurrent =
        currentId !== null &&
        (currentId === track.id ||
          (likeAliasesById.get(track.id)?.includes(currentId) ?? false) ||
          (likeAliasesById.get(currentId)?.includes(track.id) ?? false));
      if (isCurrent) {
        player.toggle();
        return;
      }
      handlePlayExternal(track);
    },
    [pwaPlayingId, player, handlePlayExternal, likeAliasesById],
  );

  // The Discover feed's props, held steady: the player redraws the app four
  // times a second while a song plays, and a stable prop set lets the memoized
  // feed skip those redraws.
  const discoverOnRetry = useStableHandler(discover.retry);
  const discoverOnPlay = useStableHandler(handleDiscoverPlay);
  const discoverOnToggleLike = useStableHandler(handleToggleExternalLike);
  const discoverDownload = useStableHandler((track: ExternalTrack, quality?: PodcastQuality) => {
    // A track whose Opus stream is missing asks for AAC on the second tap.
    const downloadState = searchDownloader.states[track.id];
    const needsAac =
      downloadState?.stage === "needs-aac-confirmation" ||
      (downloadState?.stage === "error" && downloadState.aacRetryAvailable === true);
    void searchDownloader.download(track, handleDownloaded, needsAac ? "aac" : undefined, undefined, quality ? { quality, podcast: true } : undefined);
  });
  const discoverMore = useMemo(
    () => ({ videos: discover.more.videos, songs: discover.more.songs }),
    [discover.more.videos, discover.more.songs],
  );

  /**
   * The list picker toggles: tapping a list that already holds the song (the
   * green check) takes it out again, so removing needs no trash.
   */
  const removeIfListed = useCallback(
    (playlistId: string, trackId: string): string | null => {
      const playlist = library.playlists.find((p) => p.id === playlistId);
      if (!playlist) return null;
      // Only an entry the list can show counts: a raw external id in
      // trackIds (an older add from the player bar) is invisible, so the tap
      // adds the song properly instead of "removing" nothing.
      const listed =
        (playlist.trackIds.includes(trackId) &&
          (tracksById.has(trackId) || downloadedLocalByExternalId.has(trackId))) ||
        (playlist.importedTracks ?? []).some((item) => item.id === trackId);
      if (!listed) return null;
      handleRemoveFromPlaylist(playlistId, trackId);
      return t.playlists.removedFromList({ name: playlist.name });
    },
    [downloadedLocalByExternalId, handleRemoveFromPlaylist, library.playlists, t, tracksById],
  );

  const addExternalToPlaylistMessage = useCallback(
    (playlistId: string, track: ExternalTrack): string => {
      const removed = removeIfListed(playlistId, track.id);
      if (removed) return removed;
      const result = library.addExternalToPlaylist(playlistId, track);
      // Re-adding the detached song attaches it again; drop the stale latch.
      if (result.ok) {
        setRemovedCurrent((previous) =>
          previous !== null && previous.playlistId === playlistId && previous.trackId === track.id
            ? null
            : previous,
        );
      }
      return result.message;
    },
    [library, removeIfListed],
  );

  /**
   * Adds by id. A stream or search song (the player bar, liked stream rows)
   * has no file on disk, so its bare id would sit in trackIds unseen; it goes
   * in with its metadata as an imported entry instead.
   */
  const addToPlaylistMessage = useCallback(
    (playlistId: string, trackId: string): string => {
      if (!tracksById.has(trackId)) {
        const snapshot =
          externalSnapshotById.get(trackId) ??
          musicSearch.results.find((track) => track.id === trackId) ??
          searchRecents.find((track) => track.id === trackId);
        if (snapshot) return addExternalToPlaylistMessage(playlistId, snapshot);
      }
      const removed = removeIfListed(playlistId, trackId);
      if (removed) return removed;
      const result = library.addTrackToPlaylist(playlistId, trackId);
      // Re-adding the detached song attaches it again; drop the stale latch.
      if (result.ok) {
        setRemovedCurrent((previous) =>
          previous !== null && previous.playlistId === playlistId && previous.trackId === trackId
            ? null
            : previous,
        );
      }
      return result.message;
    },
    [addExternalToPlaylistMessage, externalSnapshotById, library, musicSearch.results, removeIfListed, searchRecents, tracksById],
  );

  const searchResults = useMemo(() => {
    if (musicSearch.submittedQuery.trim().length === 0) return null;
    return allTracks.filter((tr) =>
      textIncludes(`${tr.title} ${tr.artist}`, musicSearch.submittedQuery),
    );
  }, [musicSearch.submittedQuery, allTracks]);

  const filteredExternalResults = useMemo(
    () => musicSearch.results.filter((track) => {
      const sourceKey = track.source === "youtube"
        ? "youtube"
        : track.source === "spotify"
          ? "spotify"
          : track.source === "instagram"
            ? "instagramLink"
            : null;
      return track.podcast
        ? searchMode === "podcast"
        : sourceKey
          ? searchSources[sourceKey]
          : true;
    }),
    [musicSearch.results, searchMode, searchSources],
  );

  const likedTracks = useMemo(() => {
    // A song liked under both its file and catalog id is one row.
    const shown = new Set<string>();
    return uniqueTracksById(
        // Likes are appended, so reverse to list the newest first.
        [...library.likedIds].reverse()
          .map((id) => {
            if (shown.has(id)) return undefined;
            shown.add(id);
            for (const alias of likeAliasesById.get(id) ?? []) shown.add(alias);
            const local = tracksById.get(id);
            if (local) return local;
            const snapshot = externalSnapshotById.get(id);
            // The heart on a downloaded row likes its external id without
            // keeping a copy; the file on disk still carries that id.
            if (!snapshot) return downloadedLocalByExternalId.get(id);
            const downloaded = downloadedLocalByExternalId.get(snapshot.id);
            return downloaded
              ? externalToDownloadedTrack(snapshot, downloaded, t)
              : externalToStreamedTrack(snapshot, codecPreference.audioFormat, t);
          })
          .filter((t): t is Track => t !== undefined),
      );
  }, [library.likedIds, likeAliasesById, externalSnapshotById, tracksById, codecPreference.audioFormat, downloadedLocalByExternalId]);

  // Podcasts live apart from songs: the Podcasts page shows only them, and the
  // home Liked list never mixes them in.
  const likedSongTracks = useMemo(
    () => likedTracks.filter((track) => !isVideoTrack(track)),
    [likedTracks],
  );
  const songTracks = useMemo(
    () => allTracks.filter((track) => !isVideoTrack(track)),
    [allTracks],
  );
  const likedPodcastTracks = useMemo(
    () => likedTracks.filter((track) => track.podcast),
    [likedTracks],
  );
  const podcastTracks = useMemo(
    () => localTracks.filter((track) => track.podcast),
    [localTracks],
  );

  // The list to show per tab; the play context builds from this list too.
  // With text in the search box, the active tab (liked/all tracks) filters
  // inside itself by title/artist/album; no external search runs.
  const homeTracks = useMemo(() => {
    const base = selectHomeTracks(allTracks, likedSongTracks, homeTab);
    const q = homeFilter.trim();
    if (!q) return base;
    return base.filter(
      (track) =>
        textIncludes(track.title, q) ||
        textIncludes(track.artist, q) ||
        textIncludes(track.album ?? "", q),
    );
  }, [allTracks, likedSongTracks, homeTab, homeFilter]);

  const selectedPlaylist = useMemo(
    () => library.playlists.find((p) => p.id === selectedPlaylistId) ?? null,
    [library.playlists, selectedPlaylistId],
  );

  const playlistDownloadTracks = useMemo(
    () => (selectedPlaylist?.importedTracks ?? []).map(importedTrackToExternalTrack),
    [selectedPlaylist],
  );

  const pendingPlaylistDownloadTracks = useMemo(
    () =>
      selectedPlaylist
        ? pendingPlaylistDownloads(
            selectedPlaylist.importedTracks ?? [],
            diskLibrary.downloadedExternalIds,
          )
        : [],
    [selectedPlaylist, diskLibrary.downloadedExternalIds],
  );

  // The bulk button asks for a quality only when the list still holds videos.
  const pendingPlaylistHasPodcast = useMemo(
    () => pendingPlaylistDownloadTracks.some((track) => track.podcast),
    [pendingPlaylistDownloadTracks],
  );

  const handleDownloadSelectedPlaylist = useCallback(async (quality?: PodcastQuality) => {
    if (!selectedPlaylist || playlistBulkRunningRef.current) return;
    const batchId = `playlist:${selectedPlaylist.id}`;
    const canResume =
      playlistBulkDownload?.playlistId === selectedPlaylist.id &&
      playlistBulkDownload.outcome === "stopped" &&
      bulkQueueRef.current.length > bulkNextIndexRef.current;
    const queue = canResume
      ? bulkQueueRef.current
      : pendingPlaylistDownloads(
          selectedPlaylist.importedTracks ?? [],
          diskLibrary.downloadedExternalIds,
        );
    if (queue.length === 0) {
      setPlaylistViewFeedback(t.download.nothingPending);
      return;
    }

    playlistBulkRunningRef.current = true;
    bulkStopRef.current = false;
    bulkCancelRef.current = false;
    bulkCurrentIdRef.current = null;
    bulkBatchIdRef.current = batchId;
    if (quality) bulkQualityRef.current = quality;
    if (!canResume) {
      bulkQueueRef.current = queue;
      bulkNextIndexRef.current = 0;
    }
    let completed = canResume ? playlistBulkDownload.completed : 0;
    let failed = canResume ? playlistBulkDownload.failed : 0;
    setPlaylistViewFeedback(null);
    setPlaylistBulkDownload({
      playlistId: selectedPlaylist.id,
      running: true,
      stopRequested: false,
      completed,
      total: queue.length,
      failed,
      outcome: "done",
      currentTitle: queue[bulkNextIndexRef.current]?.title,
    });

    try {
      // The batch joins the shared serial queue: one download runs at a time,
      // the rest wait as "queued". Stop halts the batch, cancel kills the
      // running row too.
      const queuedTracks = queue.slice(bulkNextIndexRef.current);
      await playlistDownloader.downloadBatch(batchId, queuedTracks, (local) => {
        handleDownloaded(local);
      }, {
        onTaskStart: (trackId) => {
          const track = queue.find((candidate) => candidate.id === trackId);
          if (!track) return;
          bulkCurrentIdRef.current = track.id;
          setPlaylistBulkDownload((previous) =>
            previous && previous.playlistId === selectedPlaylist.id
              ? { ...previous, currentTitle: track.title }
              : previous,
          );
        },
        onTaskSettled: (trackId, result) => {
          if (bulkCurrentIdRef.current === trackId) bulkCurrentIdRef.current = null;
          if (result === undefined || playlistDownloader.isCancelled(trackId)) return;
          completed += 1;
          if (result !== true) failed += 1;
          const index = queue.findIndex((candidate) => candidate.id === trackId);
          if (index >= 0) bulkNextIndexRef.current = Math.max(bulkNextIndexRef.current, index + 1);
          setPlaylistBulkDownload((previous) =>
            previous && previous.playlistId === selectedPlaylist.id
              ? {
                  ...previous,
                  completed,
                  failed,
                  stopRequested: bulkStopRef.current,
                  currentTitle: queue[bulkNextIndexRef.current]?.title,
                }
              : previous,
          );
        },
      }, (track) => (track.podcast && bulkQualityRef.current ? { quality: bulkQualityRef.current, podcast: true } : undefined));
    } finally {
      playlistBulkRunningRef.current = false;
      bulkBatchIdRef.current = null;
      const outcome = bulkCancelRef.current ? "cancelled" : bulkStopRef.current ? "stopped" : "done";
      bulkStopRef.current = false;
      bulkCancelRef.current = false;
      bulkCurrentIdRef.current = null;
      if (outcome !== "stopped") {
        bulkQueueRef.current = [];
        bulkNextIndexRef.current = 0;
      }
      setPlaylistBulkDownload({
        playlistId: selectedPlaylist.id,
        running: false,
        stopRequested: false,
        completed,
        total: queue.length,
        failed,
        outcome,
      });
    }
  }, [
    selectedPlaylist,
    playlistBulkDownload,
    diskLibrary.downloadedExternalIds,
    playlistDownloader,
    handleDownloaded,
    t,
  ]);

  // A playlist's playable tracks: the header cover, Most played and the menu
  // share one resolution, fed from a single source.
  const resolvePlaylistTracks = useCallback((playlist: Playlist): Track[] => {
    // A download added to a list by its catalog id (spotify-/youtube-) is on
    // disk under another id; match it through the file's external id, or the
    // song sits in the list unseen while the count includes it.
    const locals = playlist.trackIds
      .map((id) => {
        const local = tracksById.get(id);
        if (local) return local;
        const downloaded = downloadedLocalByExternalId.get(id);
        return downloaded ? { ...downloaded, id } : undefined;
      })
      .filter((t): t is Track => t !== undefined);
    const imported: LocalTrack[] = (playlist.importedTracks ?? [])
      .filter((track) => !tracksById.has(track.id))
      .map((track) => {
        const external = importedTrackToExternalTrack(track);
        const downloaded = downloadedLocalByExternalId.get(external.id);
        return downloaded
          ? externalToDownloadedTrack(external, downloaded, t)
          : externalToStreamedTrack(external, codecPreference.audioFormat, t);
      });
    return uniqueTracksById([...locals, ...imported]);
  }, [tracksById, codecPreference.audioFormat, downloadedLocalByExternalId]);

  const selectedPlaylistTracks = useMemo(() => {
    if (!selectedPlaylist) return [];
    return resolvePlaylistTracks(selectedPlaylist);
  }, [selectedPlaylist, resolvePlaylistTracks]);

  // The exact same resolver the live playlist view uses. Passing it into the
  // player keeps a cold-restored session from rebuilding a one-track queue
  // when the list uses imported tracks or catalog ids downloaded to disk.
  resolveContextTracksRef.current = (contextKey) => {
    if (contextKey.startsWith("playlist:")) {
      const id = contextKey.slice("playlist:".length);
      const playlist = library.playlists.find((entry) => entry.id === id);
      return playlist ? resolvePlaylistTracks(playlist) : [];
    }
    if (contextKey === "liked" || contextKey === "home:liked") return likedSongTracks;
    if (contextKey === "all") return allTracks;
    if (contextKey === "podcasts:liked") return likedPodcastTracks;
    if (contextKey === "podcasts:all") return podcastTracks;
    if (contextKey === "featured") return featuredTracks;
    if (contextKey.startsWith("featured:track:")) {
      const id = contextKey.slice("featured:track:".length);
      const hit = allTracks.find((track) => track.id === id)
        ?? featuredTracks.find((track) => track.id === id);
      return hit ? [hit] : [];
    }
    // Weekly Picks is not part of the iOS build, so there is no queue to restore.
    if (contextKey === "weekly-picks") return [];
    if (contextKey === "local") return localTracks;
    return [];
  };

  const selectedPlaylistSeconds = useMemo(
    () => selectedPlaylistTracks.reduce((sum, track) => sum + (track.duration || 0), 0),
    [selectedPlaylistTracks],
  );

  const selectedPlaylistTotal = useMemo(
    () => formatTotalDuration(selectedPlaylistSeconds, locale),
    [selectedPlaylistSeconds, locale],
  );

  // In-list search: filters by title + artist, full list on empty query.
  const playlistSearchResults = useMemo(() => {
    if (!playlistSearch.trim()) return selectedPlaylistTracks;
    return selectedPlaylistTracks.filter((track) =>
      textIncludes(`${track.title} ${track.artist}`, playlistSearch),
    );
  }, [playlistSearch, selectedPlaylistTracks]);

  // Resolved track counts on list cards: imported rows may resolve to local files.
  const playlistTrackCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const playlist of library.playlists) {
      map.set(playlist.id, resolvePlaylistTracks(playlist).length);
    }
    return map;
  }, [library.playlists, resolvePlaylistTracks]);

  // Total durations on list cards: count and duration come from one map.
  const playlistTotalSeconds = useMemo(() => {
    const map = new Map<string, number>();
    for (const playlist of library.playlists) {
      map.set(
        playlist.id,
        resolvePlaylistTracks(playlist).reduce((sum, track) => sum + (track.duration || 0), 0),
      );
    }
    return map;
  }, [library.playlists, resolvePlaylistTracks]);

  // Cover play/pause: the list's first playable track starts; when the playing
  // track is from this list the button pauses, otherwise it opens the list fresh.
  // Total duration text on card rows; null when there is no duration.
  const playlistTotalText = (playlistId: string): string | null =>
    formatTotalDuration(playlistTotalSeconds.get(playlistId) ?? 0, locale);

  const firstPlaylistTrack = useMemo(
    () => selectedPlaylistTracks.find((track) => canPlayTrack(track)),
    [selectedPlaylistTracks],
  );
  const isPlaylistPlaying = selectedPlaylist !== null &&
    player.isPlaying &&
    player.contextKey === `playlist:${selectedPlaylist.id}` &&
    detachedPlaylistId !== selectedPlaylist.id;
  // With shuffle on, the list starts from a random song, not the top.
  // A track unplayed in the last 24h is preferred for the start.
  const pickPlaylistStart = useCallback((tracks: Track[], first: Track): Track => {
    if (player.shuffleMode === "off") return first;
    const playable = tracks.filter((track) => canPlayTrack(track));
    if (playable.length <= 1) return first;
    const now = Date.now();
    const fresh = playable.filter((track) => {
      const record = player.listeningHistory[track.id];
      return !record || now - record.lastPlayed >= SMART_RECENT_MS;
    });
    const pool = fresh.length > 0 ? fresh : playable;
    return pool[Math.floor(Math.random() * pool.length)] ?? first;
  }, [player]);

  // Plays/pauses any list from its cover: pauses/resumes when the playing
  // context is this list, starts the list otherwise. Track membership is
  // ignored; the right list plays even when one song sits in two lists.
  const togglePlaylistPlaybackById = useCallback((playlistId: string) => {
    const playlist = library.playlists.find((p) => p.id === playlistId);
    if (!playlist) return;
    if (player.contextKey === `playlist:${playlistId}` && detachedPlaylistId !== playlistId) {
      player.toggle();
      return;
    }
    const tracks = resolvePlaylistTracks(playlist);
    const first = tracks.find((track) => canPlayTrack(track));
    if (!first) return;
    playInContext(tracks, pickPlaylistStart(tracks, first), `playlist:${playlistId}`);
  }, [library.playlists, player, detachedPlaylistId, resolvePlaylistTracks, pickPlaylistStart, playInContext]);

  const togglePlaylistPlayback = useCallback(() => {
    if (!selectedPlaylist || !firstPlaylistTrack) return;
    togglePlaylistPlaybackById(selectedPlaylist.id);
  }, [selectedPlaylist, firstPlaylistTrack, togglePlaylistPlaybackById]);

  // The list inside the playing context (for the pause icon on menus and cards).
  // Found by context, not by track membership; a song sitting in another
  // list never pauses the wrong list.
  const activePlaylistId = useMemo(() => {
    const key = player.contextKey;
    if (!key.startsWith("playlist:")) return null;
    const id = key.slice("playlist:".length);
    if (id === detachedPlaylistId) return null;
    return library.playlists.some((playlist) => playlist.id === id) ? id : null;
  }, [player.contextKey, library.playlists, detachedPlaylistId]);

  // The clickable-cover list set: lists with at least one playable track.
  const playablePlaylistIds = useMemo(() => {
    const ids = new Set<string>();
    for (const playlist of library.playlists) {
      if (resolvePlaylistTracks(playlist).some((track) => canPlayTrack(track))) {
        ids.add(playlist.id);
      }
    }
    return ids;
  }, [library.playlists, resolvePlaylistTracks]);

  // Hydration safety: first render shows a neutral greeting; the device local
  // time is read and applied on the client.
  const greetingHour = useSyncExternalStore(
    subscribeGreetingHour,
    getGreetingHourSnapshot,
    getGreetingHourServerSnapshot,
  );

  const greeting =
    greetingHour === null
      ? t.home.greeting.neutral
      : getTimeBasedGreeting(t, greetingHour);

  // Three-dot menu: row actions for the playing track. With an external
  // snapshot the disk list decides. Without one the track is a local file
  // (tick on), unless it is a non-downloaded stream (tick off): those own
  // no file and match no external record.
  const currentId = player.currentTrackId;
  const menuSnapshot = currentId
    ? externalSnapshotById.get(currentId) ??
      musicSearch.results.find((track) => track.id === currentId) ??
      searchRecents.find((track) => track.id === currentId)
    : undefined;
  const menuDownloadState = menuSnapshot ? searchDownloader.states[menuSnapshot.id] : undefined;
  const menuStreamed = player.currentTrack?.source === "local" &&
    (player.currentTrack.objectUrl ?? "").startsWith("/api/stream");
  const menuDownloaded = menuSnapshot
    ? diskLibrary.downloadedExternalIds.includes(menuSnapshot.id) ||
      menuDownloadState?.stage === "done"
    : !menuStreamed;

  // Full-screen now-playing header: which list the sound comes from.
  const nowPlayingContext = useMemo(() => {
    const key = player.contextKey;
    if (key.startsWith("playlist:")) {
      const id = key.slice("playlist:".length);
      const playlist = library.playlists.find((item) => item.id === id);
      return playlist
        ? { kicker: t.nowPlaying.playlistKicker, title: playlist.name }
        : null;
    }
    if (key === "liked" || key === "home:liked") {
      return { kicker: t.nowPlaying.playlistKicker, title: t.liked.title };
    }
    if (key === "all") return { kicker: t.nowPlaying.genericKicker, title: t.home.allTracks };
    if (key === "featured") return { kicker: t.nowPlaying.genericKicker, title: t.home.featured };
    if (key === "local") return { kicker: t.nowPlaying.genericKicker, title: t.library.title };
    if (key.startsWith("search:")) {
      return { kicker: t.nowPlaying.searchKicker, title: key.slice("search:".length) };
    }
    return null;
  }, [player.contextKey, library.playlists, t]);

  return (
    <TrackQueueContext.Provider value={trackQueue}>
    <div className="flex min-h-dvh bg-[#121212] text-white">
      <UpdateNotice onOpenSettings={openUpdateSettings} />
      <Navigation
        view={view}
        playlists={library.playlists}
        selectedPlaylistId={selectedPlaylistId}
        libraryCount={allTracks.length}
        onNavigate={handleNavigate}
        activePlaylistId={activePlaylistId}
        isPlaying={player.isPlaying}
        playablePlaylistIds={playablePlaylistIds}
        onTogglePlaylist={togglePlaylistPlaybackById}
        playlistTotalSeconds={playlistTotalSeconds}
        keyboardOpen={virtualKeyboardOpen}
               />

      <div className="flex min-w-0 flex-1 flex-col">
        {/*
          Mobile top bar.

          z-30, not z-20: a track row's action cluster (heart, plus, trash)
          is itself z-20 so it stays clickable above the row's full-size play
          overlay. At an equal z-index the later element in the document wins,
          and every row comes after this header - so scrolling used to drag
          those buttons straight across the Turkify logo. The bar is chrome;
          it belongs above the list, on the same level as the bottom nav and
          the player bar, both of which are already z-30.
        */}
        <header className={`sticky top-0 z-30 flex items-center gap-2 bg-[#121212]/95 px-4 pt-[env(safe-area-inset-top)] backdrop-blur ${mobileSearchKeyboardOpen ? "hidden" : "md:hidden"}`}>
          <p className="flex min-h-[56px] items-center gap-2 text-lg font-bold">
            <TurkifyLogo className="h-6 w-6 shrink-0" />
            Turkify
          </p>
        </header>

        <main className={`mx-auto w-full max-w-6xl min-w-0 flex-1 px-4 ${mobileSearchKeyboardOpen ? "pt-0" : "pt-4"} ${virtualKeyboardOpen ? "pb-[calc(1rem+var(--turkify-safe-bottom))]" : "pb-[calc(12rem+var(--turkify-safe-bottom))]"} sm:px-6 sm:pt-8 md:pb-[calc(8rem+var(--turkify-safe-bottom))]`}>
          {removeError && <p role="alert" className="mb-4 text-sm text-[#FFB4BC]">{removeError}</p>}
          <LibrarySaveNotice
            message={library.librarySaveError}
            notice={library.librarySaveNotice}
            onDismiss={library.clearLibrarySaveError}
            onDismissNotice={library.clearLibrarySaveNotice}
          />
          {view === "home" && (
            <div className="flex flex-col gap-8">
              <section aria-labelledby="home-title">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h1
                    id="home-title"
                    className="text-2xl font-bold tracking-tight sm:text-4xl"
                  >
                    {greeting}
                  </h1>
                  {wrappedSeason?.visible && (
                    <WrappedEntry year={wrappedSeason.year} onOpen={openWrapped} />
                  )}
                </div>
                <h2 className="mt-6 text-xl font-bold sm:text-2xl">{t.home.featured}</h2>
                <ul className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                  {featuredItems.map((item) =>
                    item.kind === "track" ? (
                      <li key={`track:${item.track.id}`}>
                        <div className="group relative rounded-lg p-2 transition-colors hover:bg-[#282828]/60">
                          <button
                            type="button"
                            onClick={() =>
                              playInContext([item.track], item.track, `featured:track:${item.track.id}`, true)
                            }
                            aria-label={t.home.playTrack({ title: item.track.title })}
                            title={t.home.playTrack({ title: item.track.title })}
                            className="flex w-full flex-col gap-2 text-left focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                          >
                            <Image
                              src={item.track.cover}
                              alt={t.home.coverAlt({ album: item.track.album })}
                              width={300}
                              height={300}
                              unoptimized
                              className="aspect-square w-full rounded-lg object-cover"
                            />
                            <span className="truncate text-[15px] font-medium">{item.track.title}</span>
                            <span className="truncate text-sm text-[#B3B3B3]">{item.track.artist}</span>
                          </button>
                          {canPlayTrack(item.track) && (
                            <button
                              type="button"
                              onClick={() => {
                                if (player.currentTrackId === item.track.id) player.toggle();
                                else playInContext([item.track], item.track, `featured:track:${item.track.id}`, true);
                              }}
                              aria-label={player.currentTrackId === item.track.id && player.isPlaying ? t.player.pause : t.home.playTrack({ title: item.track.title })}
                              title={player.currentTrackId === item.track.id && player.isPlaying ? t.player.pause : t.home.playTrack({ title: item.track.title })}
                              className="absolute inset-x-2 top-2 flex aspect-square items-center justify-center rounded-lg bg-black/40 opacity-0 pointer-events-none transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
                            >
                              <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/60 text-white transition-transform hover:scale-105">
                                {player.currentTrackId === item.track.id && player.isPlaying ? (
                                  <PauseIcon className="h-6 w-6" />
                                ) : (
                                  <PlayIcon className="h-6 w-6" />
                                )}
                              </span>
                            </button>
                          )}
                        </div>
                      </li>
                    ) : (
                      <li key={`playlist:${item.playlist.id}`}>
                        <div className="group relative rounded-lg p-2 transition-colors hover:bg-[#282828]/60">
                          <button
                            type="button"
                            onClick={() => handleSelectPlaylist(item.playlist.id)}
                            aria-label={t.home.openPlaylist({ name: item.playlist.name })}
                            title={t.home.openPlaylist({ name: item.playlist.name })}
                            className="flex w-full flex-col gap-2 text-left focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                          >
                            <span className="relative block aspect-square w-full overflow-hidden rounded-lg">
                              <Image
                                src={playlistArtwork(item.playlist)}
                                alt={t.home.playlistCoverAlt({ name: item.playlist.name })}
                                width={300}
                                height={300}
                                unoptimized
                                className="aspect-square w-full rounded-lg object-cover"
                              />
                              <span className="absolute top-2 left-2 rounded-full bg-black/70 px-2.5 py-1 text-xs font-bold text-white">
                                {t.home.playlistBadge}
                              </span>
                            </span>
                            <span className="truncate text-[15px] font-medium">{item.playlist.name}</span>
                            <span className="truncate text-sm text-[#B3B3B3]">
                              {t.playlistPanel.trackCount({
                                count: new Set([
                                  ...item.playlist.trackIds,
                                  ...(item.playlist.importedTracks ?? []).map((t) => t.id),
                                ]).size,
                              })}
                              {playlistTotalText(item.playlist.id) && (
                                <>
                                  {" "}
                                  {playlistTotalText(item.playlist.id)}
                                </>
                              )}
                            </span>
                          </button>
                          {playablePlaylistIds.has(item.playlist.id) && (
                            <button
                              type="button"
                              onClick={() => togglePlaylistPlaybackById(item.playlist.id)}
                              aria-label={activePlaylistId === item.playlist.id && player.isPlaying ? t.playlistView.pausePlaylist({ name: item.playlist.name }) : t.playlistView.playPlaylist({ name: item.playlist.name })}
                              title={activePlaylistId === item.playlist.id && player.isPlaying ? t.playlistView.pausePlaylist({ name: item.playlist.name }) : t.playlistView.playPlaylist({ name: item.playlist.name })}
                              className="absolute inset-x-2 top-2 flex aspect-square items-center justify-center rounded-lg opacity-70 pointer-events-auto transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 md:opacity-0 md:pointer-events-none md:group-hover:pointer-events-auto md:group-hover:opacity-100"
                            >
                              <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/70 text-white transition-transform hover:scale-105">
                                {activePlaylistId === item.playlist.id && player.isPlaying ? (
                                  <PauseIcon className="h-6 w-6" />
                                ) : (
                                  <PlayIcon className="h-6 w-6" />
                                )}
                              </span>
                            </button>
                          )}
                        </div>
                      </li>
                    ),
                  )}
                </ul>
              </section>

              <section aria-labelledby="home-all-title">
                <h2 id="home-all-title" className="sr-only">
                  {homeTab === "liked" ? t.liked.title : t.home.allTracks}
                </h2>
                <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
                  {/* The sidebar's look: icon, name and count on a rounded row. */}
                  <div
                    role="tablist"
                    aria-label={t.home.allTracks}
                    className="flex min-w-0 flex-nowrap items-center gap-1"
                    onKeyDown={(event) => {
                      const next = nextTabKey(event, ["liked", "all"], homeTab);
                      if (!next) return;
                      event.preventDefault();
                      setHomeTab(next as HomeTab);
                      event.currentTarget.querySelector<HTMLElement>(`[data-tab-key="${next}"]`)?.focus();
                    }}
                  >
                    {([
                      { key: "liked" as const, label: t.liked.title, Icon: HeartIcon, count: likedSongTracks.length },
                      { key: "all" as const, label: t.home.allTracks, Icon: LibraryIcon, count: songTracks.length },
                    ]).map((tab) => {
                      const active = homeTab === tab.key;
                      return (
                        <button
                          key={tab.key}
                          type="button"
                          role="tab"
                          id={`home-tab-${tab.key}`}
                          aria-controls="home-tabpanel"
                          aria-selected={active}
                          tabIndex={active ? 0 : -1}
                          data-tab-key={tab.key}
                          onClick={() => setHomeTab(tab.key)}
                          className={`flex min-h-[44px] min-w-0 items-center gap-1.5 rounded-lg px-2 text-sm font-semibold transition-colors max-[379px]:text-[13px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] ${
                            active ? "bg-[#282828] text-white" : "text-[#B3B3B3] hover:bg-[#282828] hover:text-white"
                          }`}
                        >
                          <tab.Icon className="h-[18px] w-[18px] shrink-0" />
                          <span className="truncate">{tab.label}</span>
                          <CountBadge count={tab.count} active={active} compact />
                        </button>
                      );
                    })}
                  </div>
                  <div className="relative w-full max-w-xs sm:w-64 sm:shrink-0">
                    <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#B3B3B3]" />
                    <label htmlFor="home-filter-input" className="sr-only">
                      {t.home.filterPlaceholder}
                    </label>
                    <input
                      id="home-filter-input"
                      type="search"
                      value={homeFilter}
                      onChange={(e) => setHomeFilter(e.target.value)}
                      placeholder={t.home.filterPlaceholder}
                      autoComplete="off"
                      className="h-9 w-full rounded-full border border-[#3E3E3E] bg-transparent pl-9 pr-3 text-sm text-white placeholder:text-[#B3B3B3]/70 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    />
                  </div>
                </div>
                <div
                  role="tabpanel"
                  id="home-tabpanel"
                  aria-labelledby={homeTab === "liked" ? "home-tab-liked" : "home-tab-all"}
                  className="mt-2"
                >
                  {/* Catalog and the user's own files in one list; no split. */}
                  <TrackList
                    tracks={homeTracks}
                    likedIds={likedIdsWithAliases}
                    currentTrackId={player.currentTrackId}
                    isPlaying={player.isPlaying}
                    playlists={library.playlists}
                    isLoading={diskLibrary.isLoading && homeTracks.length === 0}
                    emptyMessage={
                      homeFilter.trim()
                        ? t.home.filterEmpty
                        : homeTab === "liked"
                          ? t.liked.empty
                          : t.home.allEmpty
                    }
                    hideRemove={homeTab === "liked"}
                    onPlay={(t) => playInContext(homeTracks, t, homeTab === "liked" ? "home:liked" : "all")}
                    onToggleLike={handleToggleLike}
                    onAddToPlaylist={addToPlaylistMessage}
                    onRemoveTrack={handleRemoveTrack}
                    playlistTrackCounts={playlistTrackCounts}
                  />
                </div>
              </section>
            </div>
          )}

          {view === "search" && (
            <div className="flex flex-col gap-6">
              <section aria-labelledby="search-title" className={mobileSearchKeyboardOpen ? "hidden md:block" : ""}>
                <h1 id="search-title" className="sr-only">
                  {t.search.title}
                </h1>
                <div
                  role="tablist"
                  aria-label={t.search.title}
                  className="flex flex-wrap items-center gap-3"
                  onKeyDown={(event) => {
                    const next = nextTabKey(event, ["search", "discover"], searchTab);
                    if (!next) return;
                    event.preventDefault();
                    selectSearchTab(next as SearchTab);
                    event.currentTarget.querySelector<HTMLElement>(`[data-tab-key="${next}"]`)?.focus();
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    id="search-tab"
                    aria-controls="search-tabpanel"
                    aria-selected={searchTab === "search"}
                    tabIndex={searchTab === "search" ? 0 : -1}
                    data-tab-key="search"
                    onClick={() => selectSearchTab("search")}
                    className={`inline-flex items-center rounded-full px-4 py-1 text-3xl font-bold tracking-tight transition-[border-width,border-color,box-shadow,margin] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#1DB954] sm:text-4xl ${searchTab === "search" ? "border-[3px] border-[#6A6A6A] -m-[1px] text-white shadow-[0_0_0_1px_#6A6A6A]" : "border-2 border-[#3A3A3A] text-[#8A8A8A] shadow-[0_0_0_1px_#3A3A3A] hover:border-[#6A6A6A] hover:shadow-[0_0_0_1px_#6A6A6A] hover:text-white"}`}
                  >
                    {t.search.title}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="discover-tab"
                    aria-controls="discover-tabpanel"
                    aria-selected={searchTab === "discover"}
                    tabIndex={searchTab === "discover" ? 0 : -1}
                    data-tab-key="discover"
                    onClick={() => selectSearchTab("discover")}
                    className={`inline-flex items-center rounded-full px-4 py-1 text-3xl font-bold tracking-tight transition-[border-width,border-color,box-shadow,margin] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#1DB954] sm:text-4xl ${searchTab === "discover" ? "border-[3px] border-[#6A6A6A] -m-[1px] text-white shadow-[0_0_0_1px_#6A6A6A]" : "border-2 border-[#3A3A3A] text-[#8A8A8A] shadow-[0_0_0_1px_#3A3A3A] hover:border-[#6A6A6A] hover:shadow-[0_0_0_1px_#6A6A6A] hover:text-white"}`}
                  >
                    {t.search.discover}
                  </button>
                </div>
              </section>
              {searchTab === "search" && (
                <div
                  className={`sticky z-[29] -mx-4 bg-[#121212]/95 px-4 backdrop-blur sm:-mx-6 sm:px-6 md:static md:mx-0 md:bg-transparent md:px-0 md:py-0 md:backdrop-blur-none ${
                    mobileSearchKeyboardOpen
                      ? "top-0 pt-[calc(env(safe-area-inset-top)+0.25rem)] pb-2"
                      : "top-[calc(56px+env(safe-area-inset-top))] py-1.5"
                  }`}
                >
                  <div
                    ref={searchContainerRef}
                    role="tabpanel"
                    id="search-tabpanel"
                    aria-labelledby="search-tab"
                    className="relative max-w-xl"
                    onBlur={(event) => {
                      if (suppressSearchBlurRef.current) return;
                      const nextTarget = event.relatedTarget as Node | null;
                      if (nextTarget && searchContainerRef.current?.contains(nextTarget)) return;
                      setSuggestionsOpen(false);
                    }}
                  >
                  <form
                    role="search"
                    onSubmit={(e) => { e.preventDefault(); submitSearch(suggestionItems[activeSuggestion]?.value ?? query); }}
                    className={`flex max-w-xl items-center gap-1 rounded-full bg-[#181818] pl-2 pr-2 ${mobileSearchKeyboardOpen ? "mt-0" : "mt-1 md:mt-4"}`}
                  >
                    <button
                      type="submit"
                      aria-label={t.search.inputLabel}
                      title={t.search.inputLabel}
                      onMouseDown={(event) => event.preventDefault()}
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      <SearchIcon className="h-5 w-5" />
                    </button>
                    <label htmlFor="search-input" className="sr-only">
                      {t.search.inputLabel}
                    </label>
                    <input
                      ref={searchInputRef}
                      id="search-input"
                      type="search"
                      enterKeyHint="search"
                      role="combobox"
                      aria-autocomplete="list"
                      aria-expanded={suggestionsOpen && suggestionItems.length > 0}
                      aria-controls={suggestionsOpen && suggestionItems.length > 0 ? "search-suggestions" : undefined}
                      aria-activedescendant={suggestionsOpen && activeSuggestion >= 0 && activeSuggestion < suggestionItems.length ? `suggestion-${activeSuggestion}` : undefined}
                      onFocus={() => { readSearchHistory(); setSuggestionsOpen(true); setActiveSuggestion(-1); }}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") { setSuggestionsOpen(false); setActiveSuggestion(-1); }
                        if ((event.key === "ArrowDown" || event.key === "ArrowUp") && suggestionItems.length) {
                          event.preventDefault();
                          setSuggestionsOpen(true);
                          setActiveSuggestion((previous) => (previous + (event.key === "ArrowDown" ? 1 : -1) + suggestionItems.length) % suggestionItems.length);
                        }
                      }}
                      value={query}
                      onChange={(e) => { setQuery(e.target.value); setSuggestionsOpen(true); setActiveSuggestion(-1); }}
                      placeholder={t.search.placeholder}
                      autoComplete="off"
                      className="min-h-[44px] min-w-0 flex-1 bg-transparent text-[15px] text-white placeholder:text-[#B3B3B3]/70 focus:!outline-none focus:!ring-0"
                    />
                    {query.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setQuery("")}
                        onMouseDown={(event) => event.preventDefault()}
                        aria-label={t.search.clearSearch}
                        className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-sm text-[#B3B3B3] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        {t.search.clear}
                      </button>
                    )}
                  </form>
                  {suggestionsOpen && suggestionItems.length > 0 && (
                    <ul
                      id="search-suggestions"
                      role="listbox"
                      aria-label={query.trim() ? t.search.suggestionsLabel : t.search.recentSearchesLabel}
                      style={suggestionsMaxHeight ? { maxHeight: `${suggestionsMaxHeight}px` } : undefined}
                      onPointerDown={() => {
                        suppressSearchBlurRef.current = true;
                        window.setTimeout(() => {
                          suppressSearchBlurRef.current = false;
                        }, 400);
                      }}
                      className="plk-scroll absolute inset-x-0 top-full z-40 mt-1 max-h-80 overflow-y-auto rounded-lg border border-[#383838] bg-[#202020] py-1 shadow-xl"
                    >
                      {suggestionItems.map((item, index) => (
                        <li
                          key={item.value}
                          role="none"
                          onPointerDown={(event) => {
                            if (event.pointerType === "mouse") {
                              event.preventDefault();
                            }
                          }}
                          className={`flex items-center text-sm hover:bg-[#383838] ${activeSuggestion === index ? "bg-[#383838]" : ""}`}
                        >
                          <button id={`suggestion-${index}`} type="button" role="option" aria-selected={activeSuggestion === index} onClick={() => submitSearch(item.value)} className="min-h-11 min-w-0 flex-1 cursor-pointer break-words px-4 py-3 text-left focus-visible:outline-2 focus-visible:outline-[#1DB954]">{item.value}</button>
                          {item.fromHistory && (
                            <button
                              type="button"
                              aria-label={`${t.search.clear}: ${item.value}`}
                              title={`${t.search.clear}: ${item.value}`}
                              onPointerDown={(event) => {
                                if (event.pointerType === "mouse") {
                                  event.preventDefault();
                                }
                              }}
                              onClick={(event) => { event.stopPropagation(); removeSearchHistory(item.value); }}
                              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-[#ff4d4f] hover:bg-[#4a2020] hover:text-[#ff6b6d] focus-visible:outline-2 focus-visible:outline-[#ff4d4f]"
                            >
                              <CloseIcon className="h-5 w-5 [stroke-width:1.5]" />
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  </div>
                </div>
              )}
              <section className="-mt-3 md:-mt-2">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
                  {searchTab === "search" && (
                    <>
                    <div
                      className="relative"
                      onBlur={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setModeMenuOpen(false);
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => setModeMenuOpen((open) => !open)}
                        aria-haspopup="listbox"
                        aria-expanded={modeMenuOpen}
                        aria-label={t.search.modeLabel}
                        className="flex min-h-[40px] items-center gap-2 rounded-full px-2 text-sm font-semibold text-white transition-colors hover:bg-[#282828] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
                      >
                        {searchMode === "podcast" ? <PodcastBadge className="h-4 w-4" /> : <MusicIcon className="h-4 w-4 text-[#1DB954]" />}
                        <span>{searchMode === "podcast" ? t.search.podcastSource : t.search.musicSource}</span>
                        <ChevronDownIcon className={`h-4 w-4 text-[#B3B3B3] transition-transform ${modeMenuOpen ? "rotate-180" : ""}`} />
                      </button>
                      {modeMenuOpen && (
                        <ul role="listbox" aria-label={t.search.modeLabel} className="absolute left-0 top-full z-40 mt-1 w-44 overflow-hidden rounded-lg border border-[#3E3E3E] bg-[#202020] py-1 shadow-xl">
                          {(["music", "podcast"] as const).map((mode) => {
                            const active = searchMode === mode;
                            return (
                              <li key={mode} role="none" onMouseDown={(event) => event.preventDefault()}>
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={active}
                                  onClick={() => {
                                    selectSearchMode(mode);
                                    setModeMenuOpen(false);
                                  }}
                                  className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[#383838] focus-visible:outline-2 focus-visible:outline-[#1DB954] ${
                                    active ? "text-white" : "text-[#B3B3B3]"
                                  }`}
                                >
                                  {mode === "podcast" ? <PodcastBadge className="h-4 w-4" /> : <MusicIcon className="h-4 w-4" />}
                                  <span className="flex-1">{mode === "podcast" ? t.search.podcastSource : t.search.musicSource}</span>
                                  {active && <CheckIcon className="h-4 w-4 shrink-0 text-[#1DB954]" />}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                    </>
                  )}
                  {sourceOptions
                    .filter((source) => !(searchTab === "search" && searchMode === "podcast" && source === "spotify"))
                    .map((source) => (
                      <label key={source} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                        <input type="checkbox" checked={activeSources[source]} onChange={(event) => toggleSearchSource(source, event.target.checked)} className={`h-4 w-4 ${source === "youtubeLink" ? "accent-[#A855F7]" : source === "instagramLink" ? "accent-[#E1306C]" : "accent-[#1DB954]"}`} />
                        {source === "local" ? t.search.localSource : source === "youtube" ? "YouTube" : source === "spotify" ? "Spotify" : source === "youtubeLink" ? t.externalSearch.youtubeLink : t.externalSearch.instagramLink}
                      </label>
                    ))}
                </div>
                {searchTab === "search" && (
                  <>
                  <YoutubeLinkSearch
                    enabled={searchSources.youtubeLink}
                    youtubeKey={youtubeKey}
                    audioFormat={codecPreference.audioFormat}
                    downloadedIds={diskLibrary.downloadedExternalIds}
                    downloadedStems={diskLibrary.downloadedStems}
                    downloadedFormats={downloadedFormatsByExternalId}
                    likedIds={likedIdsWithAliases}
                    playlists={library.playlists}
                    onToggleLike={handleToggleExternalLike}
                    onAddToPlaylist={addExternalToPlaylistMessage}
                    onPlay={(track) => handlePlayExternal(track, true, `search:link:${track.id}`)}
                    downloadsEnabled={canDownload}
                    {...(canDownload ? {
                      downloadStates: searchDownloader.states,
                      onDownloaded: handleDownloaded,
                      onFeedback: setDownloadFeedback,
                      onDownloadTrack: (track: ExternalTrack, onSaved: (local: LocalTrack) => void, formatOverride?: AudioFormat, podcastQuality?: PodcastQuality) => {
                        rememberSearchTap(track);
                        return searchDownloader.download(track, onSaved, formatOverride, undefined, podcastQuality ? { quality: podcastQuality, podcast: true } : undefined);
                      },
                      onClearDownloadTrackError: searchDownloader.clearError,
                    } : {})}
                    podcast={searchMode === "podcast"}
                    podcastQuality={podcastQuality}
                    onPodcastQualityChange={handlePodcastQualityChange}
                    notice={isPwa ? t.externalSearch.pwaNotice : undefined}
                  />
                  <InstagramLinkSearch
                    enabled={searchSources.instagramLink}
                    audioFormat={codecPreference.audioFormat}
                    downloadedIds={diskLibrary.downloadedExternalIds}
                    downloadedStems={diskLibrary.downloadedStems}
                    downloadedFormats={downloadedFormatsByExternalId}
                    likedIds={likedIdsWithAliases}
                    playlists={library.playlists}
                    onToggleLike={handleToggleExternalLike}
                    onAddToPlaylist={addExternalToPlaylistMessage}
                    onPlay={(track) => handlePlayExternal(track, true, `search:link:${track.id}`)}
                    downloadsEnabled={canDownload}
                    {...(canDownload ? {
                      downloadStates: searchDownloader.states,
                      onDownloaded: handleDownloaded,
                      onFeedback: setDownloadFeedback,
                      onDownloadTrack: (track: ExternalTrack, onSaved: (local: LocalTrack) => void, formatOverride?: AudioFormat, podcastQuality?: PodcastQuality) => {
                        rememberSearchTap(track);
                        return searchDownloader.download(track, onSaved, formatOverride, undefined, podcastQuality ? { quality: podcastQuality, podcast: true } : undefined);
                      },
                      onClearDownloadTrackError: searchDownloader.clearError,
                    } : {})}
                    podcast={searchMode === "podcast"}
                    podcastQuality={podcastQuality}
                    onPodcastQualityChange={handlePodcastQualityChange}
                    notice={isPwa ? t.externalSearch.pwaNotice : undefined}
                  />
                  </>
                )}
              </section>
              {searchTab === "discover" && (
                <div role="tabpanel" id="discover-tabpanel" aria-labelledby="discover-tab">
                <MemoDiscover
                  state={discover.state}
                  onRetry={discoverOnRetry}
                  onPlay={discoverOnPlay}
                  playingId={pwaPlayingId ?? currentCatalogId}
                  isPlaying={pwaPlayingId !== null || player.isPlaying}
                  audioFormat={codecPreference.audioFormat}
                  likedIds={likedIdsWithAliases}
                  onToggleLike={discoverOnToggleLike}
                  downloadedIds={diskLibrary.downloadedExternalIds}
                  downloadedStems={diskLibrary.downloadedStems}
                  downloadStates={searchDownloader.states}
                  downloadsEnabled={canDownload}
                  podcastQuality={podcastQuality}
                  onPodcastQualityChange={handlePodcastQualityChange}
                  onDownload={discoverDownload}
                  onClearDownloadError={searchDownloader.clearError}
                  more={discoverMore}
                  loadingMore={discover.loadingMore}
                  moreError={discover.moreError}
                  onLoadMore={discover.loadMore}
                />
                </div>
              )}
              {searchTab === "search" && (searchResults === null || (searchSources.local && (searchResults.length > 0 || !externalSources))) && <section aria-labelledby="search-results-title">
                <h2 id="search-results-title" className="text-xl font-bold sm:text-2xl">
                  {searchResults === null
                    ? searchRecents.length > 0
                      ? t.search.recentsTitle
                      : t.search.promptTitle
                    : t.search.resultsCount({ count: searchResults.length })}
                </h2>
                {searchResults === null ? (
                  searchRecents.length > 0 ? (
                    <>
                    <ul className="mt-2 flex flex-col">
                      {searchRecents.map((track) => {
                        const likeState = resolveTrackLikeState(likedIdsWithAliases, track);
                        const recentsDownloadState = searchDownloader.states[track.id];
                        const isRecentsDownloading = recentsDownloadState?.stage === "downloading" || recentsDownloadState?.stage === "queued";
                        const isRecentsDownloaded =
                          diskLibrary.downloadedExternalIds.includes(track.id) ||
                          recentsDownloadState?.stage === "done";
                        const recentsPickerOpen = recentsPickerFor === track.id;
                        const recentsQualityOpen = recentsQualityFor === track.id;
                        return (
                          <li key={track.id} className={`relative flex flex-wrap select-none [-webkit-touch-callout:none] ${recentsQualityOpen ? "z-30" : ""}`} {...recentsMenu.triggerProps(track)}>
                            <button
                              type="button"
                              onClick={() => handlePlayExternal(track, true, `search:recent:${track.id}`)}
                              className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1 py-1 text-left transition-colors hover:bg-[#282828]/60 focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                            >
                              <img
                                src={track.cover}
                                alt=""
                                loading="lazy"
                                className="h-12 w-12 shrink-0 rounded object-cover"
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-[15px] font-medium text-white">
                                  {track.title}
                                  <span className="ml-2 inline-flex align-middle" role="img" aria-label={track.source === "spotify" ? t.trackList.badgeSpotify : track.podcast ? t.trackList.badgePodcast : t.trackList.badgeYoutube}>{track.source === "spotify" ? <SpotifyLogo className="h-4 w-4" /> : track.podcast ? <PodcastBadge className="h-4 w-4" /> : <YoutubeLogo className="h-4 w-4" />}</span>
                                </span>
                                <span className="block truncate text-sm text-[#B3B3B3]">{track.artist}</span>
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleExternalLike(track)}
                              aria-pressed={likeState.liked}
                              aria-label={likeState.liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
                              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors ${
                                likeState.liked ? "text-[#FF6B81]" : "text-[#B3B3B3] hover:text-[#FF6B81]"
                              }`}
                            >
                              <HeartIcon className="h-5 w-5" filled={likeState.liked} />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRecentsPickerFor(recentsPickerOpen ? null : track.id);
                                setRecentsPickerMessage(null);
                              }}
                              aria-expanded={recentsPickerOpen}
                              aria-label={t.trackList.addToList({ title: track.title })}
                              title={t.trackList.addToListTitle}
                              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                            >
                              <PlusIcon className="h-5 w-5" />
                            </button>
                            {canDownload && !isRecentsDownloaded && (
                              <span className="relative flex h-11 shrink-0 items-center" data-quality-menu>
                                <button
                                  type="button"
                                  disabled={isRecentsDownloading}
                                  aria-expanded={recentsQualityOpen}
                                  onClick={() => {
                                    rememberSearchTap(track);
                                    // A video always asks its quality first.
                                    if (track.podcast) {
                                      setRecentsQualityFor(recentsQualityOpen ? null : track.id);
                                      return;
                                    }
                                    void searchDownloader.download(track, handleDownloaded);
                                  }}
                                  aria-label={isRecentsDownloading ? `${t.download.downloading}: ${track.title}` : `${t.download.action} ${track.title}`}
                                  className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors ${
                                    isRecentsDownloading ? "text-[#1DB954]" : "text-[#B3B3B3] hover:text-white"
                                  }`}
                                >
                                  <DownloadIcon className={`h-5 w-5 ${isRecentsDownloading ? "animate-pulse" : ""}`} />
                                </button>
                                {recentsQualityOpen && (
                                  <ul role="menu" className="absolute right-0 top-full z-50 mt-1 w-44 overflow-hidden rounded-lg border border-[#3E3E3E] bg-[#202020] py-1 shadow-xl">
                                    {PODCAST_QUALITIES.map((q) => (
                                      <li key={q} role="none">
                                        <button
                                          type="button"
                                          role="menuitem"
                                          onClick={() => {
                                            setRecentsQualityFor(null);
                                            handlePodcastQualityChange(q);
                                            void searchDownloader.download(track, handleDownloaded, undefined, undefined, { quality: q, podcast: true });
                                          }}
                                          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-[#383838] focus-visible:outline-2 focus-visible:outline-[#F5C518]"
                                        >
                                          <span>{q === "audio" ? t.externalSearch.audioOnly : t.externalSearch.videoQuality({ height: q })}</span>
                                          {q === podcastQuality && (
                                            <span className="shrink-0 text-[10px] font-bold text-[#F5C518]">{t.externalSearch.defaultQualityTag}</span>
                                          )}
                                        </button>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                handleRemoveSearchRecent(track.id);
                              }}
                              aria-label={`${t.search.clear}: ${track.title}`}
                              title={t.search.clear}
                              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                            >
                              <CloseIcon className="h-5 w-5" />
                            </button>
                            {recentsPickerOpen && (
                              <div className="min-w-0 basis-full pl-1 sm:pl-10">
                                {library.playlists.length === 0 ? (
                                  <p className="rounded-lg bg-[#181818] px-3 py-2 text-sm text-[#B3B3B3]">
                                    {t.trackList.createFirst}
                                  </p>
                                ) : (
                                  <div className="rounded-lg bg-[#181818] p-2">
                                    <div className="flex items-center gap-2 pl-2 pr-1 pt-1">
                                      <p className="min-w-0 flex-1 text-sm font-medium text-white">
                                        {t.trackList.whichList}
                                      </p>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setRecentsPickerFor(null);
                                          setRecentsPickerMessage(null);
                                        }}
                                        aria-label={t.trackList.closePicker}
                                        title={t.trackList.closePicker}
                                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                                      >
                                        <CloseIcon className="h-4 w-4" />
                                      </button>
                                    </div>
                                    <ul className="plk-scroll mt-1 flex max-h-64 flex-col gap-1 overflow-y-auto">
                                      {library.playlists.map((p) => {
                                        const contains =
                                          p.trackIds.includes(track.id) ||
                                          (p.importedTracks ?? []).some((imp) => imp.id === track.id);
                                        return (
                                          <li key={p.id}>
                                            <button
                                              type="button"
                                              onClick={() => {
                                                const message = addExternalToPlaylistMessage(p.id, track);
                                                setRecentsPickerMessage(message);
                                              }}
                                              aria-label={`${p.name} (${t.playlistPanel.trackCount({ count: playlistTrackCount(p) })})`}
                                              className="flex min-h-[56px] w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[#282828] focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                                            >
                                              <img
                                                src={playlistArtwork(p)}
                                                alt=""
                                                loading="lazy"
                                                className="h-10 w-10 shrink-0 rounded object-cover"
                                              />
                                              <span className="min-w-0 flex-1">
                                                <span className="block truncate text-sm font-semibold text-white">
                                                  {p.name}
                                                </span>
                                                <span className="block text-xs text-[#B3B3B3]">
                                                  {t.playlistPanel.trackCount({ count: playlistTrackCount(p) })}
                                                </span>
                                              </span>
                                              {contains ? (
                                                <CheckIcon className="h-5 w-5 shrink-0 text-[#1DB954]" />
                                              ) : (
                                                <PlusIcon className="h-5 w-5 shrink-0 text-[#B3B3B3]" />
                                              )}
                                            </button>
                                          </li>
                                        );
                                      })}
                                    </ul>
                                    {recentsPickerMessage && (
                                      <p role="status" className="px-2 pb-1 pt-1 text-sm text-[#B3B3B3]">
                                        {recentsPickerMessage}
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
                    {recentsMenu.menu && (() => {
                      const menuTrack = recentsMenu.menu.item;
                      const menuLikeState = resolveTrackLikeState(likedIdsWithAliases, menuTrack);
                      return (
                        <TrackActionMenu
                          x={recentsMenu.menu.x}
                          y={recentsMenu.menu.y}
                          touch={recentsMenu.menu.touch}
                          title={menuTrack.title}
                          artist={menuTrack.artist}
                          cover={menuTrack.cover}
                          duration={menuTrack.duration}
                          liked={menuLikeState.liked}
                          likeLabel={menuLikeState.liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}
                          addLabel={t.trackList.addToListTitle}
                          onClose={recentsMenu.close}
                          onQueue={() => {
                            const result = trackQueue.addExternal(menuTrack);
                            if (result === "idle") handlePlayExternal(menuTrack);
                            return result;
                          }}
                          onToggleLike={() => handleToggleExternalLike(menuTrack)}
                          onAddToPlaylist={() => {
                            recentsMenu.close();
                            setRecentsPickerFor(menuTrack.id);
                            setRecentsPickerMessage(null);
                          }}
                          removeLabel={t.search.clear}
                          onRemove={() => {
                            recentsMenu.close();
                            handleRemoveSearchRecent(menuTrack.id);
                          }}
                        />
                      );
                    })()}
                    </>
                  ) : (
                    <p className="mt-2 flex items-center gap-2 text-[15px] text-[#B3B3B3]">
                      <MusicIcon className="h-5 w-5 shrink-0" />
                      {t.search.hint}
                    </p>
                  )
                ) : (
                  <div className="mt-2">
                    <TrackList
                      tracks={searchResults}
                      likedIds={likedIdsWithAliases}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage={t.search.noResults({ query: query.trim() })}
                      onPlay={(tr) =>
                        playInContext([tr], tr, `search:${query.trim()}`, true)
                      }
                      onToggleLike={handleToggleLike}
                      onAddToPlaylist={addToPlaylistMessage}
                      onRemoveTrack={handleRemoveTrack}
                      playlistTrackCounts={playlistTrackCounts}
                    />
                  </div>
                )}
              </section>}
              {searchTab === "search" && externalSources && <section aria-live="polite">
                {musicSearch.hasSearched && !musicSearch.isLoading && (
                  <h2 id="search-external-title" className="text-xl font-bold sm:text-2xl">
                    {t.search.resultsCount({ count: filteredExternalResults.length })}
                  </h2>
                )}
                <div className="mt-2">
                  <ExternalResults
                    tracks={filteredExternalResults}
                    isLoading={musicSearch.isLoading}
                    error={musicSearch.error}
                    warnings={musicSearch.warnings}
                    query={musicSearch.submittedQuery}
                    hasSearched={musicSearch.hasSearched}
                    onDownloaded={handleDownloaded}
                    onFeedback={setDownloadFeedback}
                    onPlay={handlePlayExternal}
                    onLoadMore={musicSearch.loadMore}
                    isLoadingMore={musicSearch.isLoadingMore}
                    loadMoreError={musicSearch.loadMoreError}
                    hasMore={musicSearch.hasMore}
                    downloadedIds={diskLibrary.downloadedExternalIds}
                    downloadedStems={diskLibrary.downloadedStems}
                    downloadedFormats={downloadedFormatsByExternalId}
                    downloadedVideoHeights={diskLibrary.videoHeightsByExternalId}
                    audioFormat={codecPreference.audioFormat}
                    podcastQuality={podcastQuality}
                    onPodcastQualityChange={handlePodcastQualityChange}
                    youtubeQuotaExceeded={musicSearch.youtubeQuotaExceeded}
                    needsYoutubeKey={musicSearch.needsYoutubeKey}
                    likedIds={likedIdsWithAliases}
                    playlists={library.playlists}
                    onToggleLike={handleToggleExternalLike}
                    onAddToPlaylist={addExternalToPlaylistMessage}
                    notice={isPwa ? t.externalSearch.pwaNotice : undefined}
                    {...(canDownload ? {
                      downloadStates: searchDownloader.states,
                      onDownloadTrack: (track, onSaved, formatOverride, quality) => {
                        rememberSearchTap(track);
                        return searchDownloader.download(track, onSaved, formatOverride, undefined, quality ? { quality, podcast: true } : undefined);
                      },
                      onClearDownloadTrackError: searchDownloader.clearError,
                    } : {})}
                  />
                </div>
                {downloadFeedback && (
                  <p role="status" className="mt-2 rounded-lg bg-[#1DB954] px-4 py-2 text-sm font-medium text-black">
                    {downloadFeedback}
                  </p>
                )}
              </section>}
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
                      accept={MEDIA_FILE_ACCEPT}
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

              <PlaylistPanel
                playlists={library.playlists}
                selectedPlaylistId={selectedPlaylistId}
                tracksById={tracksById}
                playlistTotalSeconds={playlistTotalSeconds}
                onSelect={handleSelectPlaylist}
                onCreate={(name, cover) => {
                  const result = library.createPlaylist(name, cover);
                  return result.message;
                }}
                onDelete={library.deletePlaylist}
                onAddToPlaylist={addToPlaylistMessage}
              />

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
                      likedIds={likedIdsWithAliases}
                      currentTrackId={player.currentTrackId}
                      isPlaying={player.isPlaying}
                      playlists={library.playlists}
                      emptyMessage={t.library.noFiles}
                      onPlay={(t) => playInContext(localTracks, t, "local")}
                      onToggleLike={handleToggleLike}
                      onAddToPlaylist={addToPlaylistMessage}
                      onRemoveTrack={handleRemoveTrack}
                      playlistTrackCounts={playlistTrackCounts}
                    />
                  </div>
                )}
              </section>

            </div>
          )}

          {view === "podcasts" && (
            <div className="flex flex-col gap-6">
              <section aria-labelledby="podcasts-title">
                <h1 id="podcasts-title" className="flex items-center gap-3 text-3xl font-bold tracking-tight sm:text-4xl">
                  <PodcastIcon className="h-8 w-8 shrink-0 text-[#F5C518]" />
                  {t.podcasts.title}
                </h1>
                <p className="mt-2 text-[15px] text-[#B3B3B3]">
                  {t.podcasts.subtitle({ count: podcastTracks.length })}
                </p>
                <div
                  role="tablist"
                  aria-label={t.podcasts.title}
                  className="mt-4 flex flex-wrap items-center gap-2"
                  onKeyDown={(event) => {
                    const next = nextTabKey(event, ["liked", "all"], podcastTab);
                    if (!next) return;
                    event.preventDefault();
                    setPodcastTab(next as HomeTab);
                    event.currentTarget.querySelector<HTMLElement>(`[data-tab-key="${next}"]`)?.focus();
                  }}
                >
                  {([
                    { key: "liked" as const, label: t.podcasts.likedTab, Icon: HeartIcon, count: likedPodcastTracks.length },
                    { key: "all" as const, label: t.podcasts.allTab, Icon: PodcastIcon, count: podcastTracks.length },
                  ]).map((tab) => {
                    const active = podcastTab === tab.key;
                    return (
                      <button
                        key={tab.key}
                        type="button"
                        role="tab"
                        id={`podcasts-tab-${tab.key}`}
                        aria-controls="podcasts-tabpanel"
                        aria-selected={active}
                        tabIndex={active ? 0 : -1}
                        data-tab-key={tab.key}
                        onClick={() => setPodcastTab(tab.key)}
                        className={`flex min-h-[44px] items-center gap-3 rounded-lg px-3 text-base font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5C518] ${
                          active ? "bg-[#282828] text-white" : "text-[#B3B3B3] hover:bg-[#282828] hover:text-white"
                        }`}
                      >
                        <tab.Icon className="h-5 w-5 shrink-0" />
                        <span>{tab.label}</span>
                        <CountBadge count={tab.count} active={active} />
                      </button>
                    );
                  })}
                </div>
                <div
                  role="tabpanel"
                  id="podcasts-tabpanel"
                  aria-labelledby={podcastTab === "liked" ? "podcasts-tab-liked" : "podcasts-tab-all"}
                  className="mt-4"
                >
                  <TrackList
                    tracks={podcastTab === "liked" ? likedPodcastTracks : podcastTracks}
                    likedIds={likedIdsWithAliases}
                    currentTrackId={player.currentTrackId}
                    isPlaying={player.isPlaying}
                    playlists={library.playlists}
                    emptyMessage={podcastTab === "liked" ? t.podcasts.likedEmpty : t.podcasts.empty}
                    onPlay={(t) =>
                      playInContext(
                        podcastTab === "liked" ? likedPodcastTracks : podcastTracks,
                        t,
                        podcastTab === "liked" ? "podcasts:liked" : "podcasts:all",
                      )
                    }
                    onToggleLike={handleToggleLike}
                    onAddToPlaylist={addToPlaylistMessage}
                    onRemoveTrack={podcastTab === "liked" ? handleRemoveLiked : handleRemoveTrack}
                    playlistTrackCounts={playlistTrackCounts}
                  />
                </div>
              </section>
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
                    likedIds={likedIdsWithAliases}
                    currentTrackId={player.currentTrackId}
                    isPlaying={player.isPlaying}
                    playlists={library.playlists}
                    emptyMessage={t.liked.empty}
                    hideRemove
                    onPlay={(t) => playInContext(likedTracks, t, "liked")}
                    onToggleLike={handleToggleLike}
                    onAddToPlaylist={addToPlaylistMessage}
                    onRemoveTrack={handleRemoveLiked}
                    playlistTrackCounts={playlistTrackCounts}
                  />
                </div>
              </section>
            </div>
          )}

          {view === "playlist" && (
            <div className="flex flex-col gap-6">
              <section aria-labelledby="playlist-view-title">
                <div className="flex items-center gap-4 sm:gap-5">
                  <button
                    type="button"
                    onClick={handleBackToLibrary}
                    aria-label={t.playlistView.backToLibrary}
                    title={t.playlistView.backToLibrary}
                    className="flex h-9 w-9 min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                  >
                    <BackIcon className="h-5 w-5" />
                  </button>
                  {selectedPlaylist && (
                    <div className="group relative shrink-0">
                      <img
                        src={playlistArtwork(selectedPlaylist)}
                        alt={t.playlistView.coverAlt({ name: selectedPlaylist.name })}
                        className="h-24 w-24 rounded-lg object-cover sm:h-32 sm:w-32"
                      />
                      {firstPlaylistTrack && (
                        <button
                          type="button"
                          onClick={togglePlaylistPlayback}
                          aria-label={isPlaylistPlaying ? t.playlistView.pausePlaylist({ name: selectedPlaylist.name }) : t.playlistView.playPlaylist({ name: selectedPlaylist.name })}
                          title={isPlaylistPlaying ? t.playlistView.pausePlaylist({ name: selectedPlaylist.name }) : t.playlistView.playPlaylist({ name: selectedPlaylist.name })}
                          className="absolute inset-0 flex items-center justify-center rounded-lg opacity-70 pointer-events-auto transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 md:opacity-0 md:pointer-events-none md:group-hover:pointer-events-auto md:group-hover:opacity-100"
                        >
                          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/70 text-white transition-transform hover:scale-105">
                            {isPlaylistPlaying ? (
                              <PauseIcon className="h-6 w-6" />
                            ) : (
                              <PlayIcon className="h-6 w-6" />
                            )}
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-3">
                  <h1 id="playlist-view-title" className="text-3xl font-bold tracking-tight sm:text-4xl">
                    {selectedPlaylist ? selectedPlaylist.name : t.playlistView.fallbackTitle}
                  </h1>
                  {selectedPlaylist && !playlistEditOpen && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlaylistEditOpen(true);
                        setPlaylistViewFeedback(null);
                      }}
                      aria-label={t.playlistPanel.editList}
                      title={t.playlistPanel.editList}
                      className="flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      <PencilIcon className="h-5 w-5" />
                    </button>
                  )}
                  {selectedPlaylist && !playlistAddOpen && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlaylistAddOpen(true);
                        setPlaylistViewFeedback(null);
                      }}
                      aria-expanded={playlistAddOpen}
                      aria-label={`${t.playlistPanel.addSongs}: ${selectedPlaylist.name}`}
                      title={t.playlistPanel.addSongs}
                      className="flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                    >
                      <PlusIcon className="h-5 w-5" />
                    </button>
                  )}
                  {/* This button disappears as the download starts: stop/cancel
                      buttons take its place, no disabled button lingers.
                      The whole thing stays hidden where downloading is
                      impossible (iOS). */}
                  {canDownload && selectedPlaylist &&
                    playlistDownloadTracks.length > 0 &&
                    !(
                      playlistBulkDownload?.playlistId === selectedPlaylist.id &&
                      (playlistBulkDownload.running || playlistBulkDownload.outcome === "stopped")
                    ) && (
                    <span className="relative" data-quality-menu>
                    <button
                      type="button"
                      onClick={() => {
                        if (pendingPlaylistDownloadTracks.length === 0) return;
                        if (pendingPlaylistHasPodcast) {
                          setBulkQualityMenuOpen((open) => !open);
                          return;
                        }
                        void handleDownloadSelectedPlaylist();
                      }}
                      disabled={pendingPlaylistDownloadTracks.length === 0}
                      aria-expanded={pendingPlaylistHasPodcast ? bulkQualityMenuOpen : undefined}
                      aria-label={t.download.allForPlaylist({ name: selectedPlaylist.name })}
                      title={
                        pendingPlaylistDownloadTracks.length === 0
                          ? t.download.nothingPending
                          : t.download.allAction
                      }
                      className={`flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954] disabled:cursor-default ${
                        pendingPlaylistDownloadTracks.length === 0
                          ? "text-[#1DB954]"
                          : "text-[#B3B3B3] hover:bg-[#282828] hover:text-white"
                      }`}
                    >
                      {pendingPlaylistDownloadTracks.length === 0 ? (
                        <CheckIcon className="h-5 w-5" />
                      ) : (
                        <DownloadIcon className="h-5 w-5" />
                      )}
                    </button>
                    {bulkQualityMenuOpen && pendingPlaylistHasPodcast && (
                      <div role="menu" className="absolute right-0 top-full z-50 mt-1 w-56 overflow-hidden rounded-lg border border-[#3E3E3E] bg-[#202020] py-1 shadow-xl">
                        <p role="presentation" className="px-3 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-[#B3B3B3]">
                          {t.download.bulkQualityTitle}
                        </p>
                        {PODCAST_QUALITIES.map((q) => (
                          <button
                            key={q}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setBulkQualityMenuOpen(false);
                              handlePodcastQualityChange(q);
                              void handleDownloadSelectedPlaylist(q);
                            }}
                            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-[#383838] focus-visible:outline-2 focus-visible:outline-[#F5C518]"
                          >
                            <span>{q === "audio" ? t.externalSearch.audioOnly : t.externalSearch.videoQuality({ height: q })}</span>
                            {q === podcastQuality && (
                              <span className="shrink-0 text-[10px] font-bold text-[#F5C518]">{t.externalSearch.defaultQualityTag}</span>
                            )}
                          </button>
                        ))}
                        <p role="presentation" className="border-t border-[#3E3E3E] px-3 pb-1 pt-2 text-[11px] leading-tight text-[#B3B3B3]">
                          {t.download.bulkQualityNote}
                        </p>
                      </div>
                    )}
                    </span>
                  )}
                  {selectedPlaylist &&
                    playlistBulkDownload?.playlistId === selectedPlaylist.id &&
                    playlistBulkDownload.running && (
                      <>
                        <button
                          type="button"
                          onClick={handleStopBulkDownload}
                          disabled={playlistBulkDownload.stopRequested}
                          aria-label={playlistBulkDownload.stopRequested ? t.download.bulkResume : t.download.bulkStop}
                          title={playlistBulkDownload.stopRequested ? t.download.bulkPausing : t.download.bulkStopHint}
                          className="flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954] disabled:cursor-wait disabled:text-[#1DB954]"
                        >
                          {playlistBulkDownload.stopRequested ? (
                            <PlayIcon className="h-5 w-5" />
                          ) : (
                            <PauseIcon className="h-5 w-5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingBulkCancel(true)}
                          aria-label={t.download.bulkCancel}
                          title={t.download.bulkCancelHint}
                          className="flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full text-[#B3B3B3] transition-colors hover:bg-[#282828] hover:text-[#E22134] focus-visible:outline-2 focus-visible:outline-[#E22134]"
                        >
                          <CloseIcon className="h-5 w-5" />
                        </button>
                      </>
                    )}
                  {selectedPlaylist &&
                    playlistBulkDownload?.playlistId === selectedPlaylist.id &&
                    !playlistBulkDownload.running &&
                    playlistBulkDownload.outcome === "stopped" && (
                      <button
                        type="button"
                        onClick={() => void handleDownloadSelectedPlaylist()}
                        aria-label={t.download.bulkResume}
                        title={t.download.bulkResumeHint}
                        className="flex h-9 w-9 min-h-[36px] min-w-[36px] items-center justify-center rounded-full text-[#1DB954] transition-colors hover:bg-[#282828] hover:text-white focus-visible:outline-2 focus-visible:outline-[#1DB954]"
                      >
                        <PlayIcon className="h-5 w-5" />
                      </button>
                    )}
                    </div>
                  </div>
                </div>
                {selectedPlaylist && playlistAddOpen && (
                  <div className="mt-3 max-w-2xl">
                    <PlaylistAddSongs
                      key={selectedPlaylist.id}
                      playlist={selectedPlaylist}
                      allTracks={allTracks}
                      onAddToPlaylist={addToPlaylistMessage}
                      onAdded={(message) => setPlaylistViewFeedback(message)}
                      onClose={() => setPlaylistAddOpen(false)}
                    />
                  </div>
                )}
                {selectedPlaylist && playlistEditOpen && (
                  <PlaylistEditForm
                    key={selectedPlaylist.id}
                    playlist={selectedPlaylist}
                    idPrefix="view-edit"
                    onSubmit={(playlistId, patch) =>
                      library.updatePlaylist(playlistId, patch).message
                    }
                    onSaved={(message) => {
                      setPlaylistViewFeedback(message);
                      setPlaylistEditOpen(false);
                    }}
                    onCancel={() => setPlaylistEditOpen(false)}
                  />
                )}
                {playlistViewFeedback && (
                  <p role="status" className="mt-2 text-sm text-[#B3B3B3]">
                    {playlistViewFeedback}
                  </p>
                )}
                {!selectedPlaylist ? (
                  <p className="mt-2 text-[15px] text-[#B3B3B3]">
                    {t.playlistView.notFound}
                  </p>
                ) : (
                  <>
                    <p className="mt-2 text-[15px] text-[#B3B3B3]">
                      {t.playlistView.trackCount({ count: selectedPlaylistTracks.length })}
                      {selectedPlaylistTotal && (
                        <>
                          {" "}
                          {selectedPlaylistTotal}
                        </>
                      )}
                    </p>
                    {selectedPlaylistTracks.length > 0 && (
                      <div className="mt-3 max-w-xl">
                        <input
                          type="search"
                          value={playlistSearch}
                          onChange={(e) => setPlaylistSearch(e.target.value)}
                          placeholder={t.playlistView.searchPlaceholder}
                          aria-label={t.playlistView.searchPlaceholder}
                          autoComplete="off"
                          className="min-h-[44px] w-full rounded-lg border border-[#282828] bg-[#181818] px-3 text-sm text-white placeholder:text-[#B3B3B3]/70 focus:outline-3 focus:outline-[#1DB954] focus:ring-0"
                        />
                      </div>
                    )}
                    {playlistBulkDownload?.playlistId === selectedPlaylist.id && (
                      <div className="mt-3 max-w-xl" aria-live="polite">
                        {playlistBulkDownload.running ? (
                          <>
                            <div className="mb-1.5 flex items-center justify-between gap-4 text-xs text-[#B3B3B3]">
                              <span className="min-w-0 truncate">
                                {playlistBulkDownload.currentTitle
                                  ? playlistBulkDownload.stopRequested
                                    ? t.download.bulkPausing
                                    : t.download.bulkCurrent({ title: playlistBulkDownload.currentTitle })
                                  : t.download.downloading}
                              </span>
                              <span className="flex shrink-0 items-baseline gap-2">
                                <span className="tabular-nums text-white">
                                  {t.download.bulkProgress({
                                    completed: playlistBulkDownload.completed,
                                    total: playlistBulkDownload.total,
                                  })}
                                </span>
                                {/* Failed tracks join the counter; the live miss count shows right. */}
                                {playlistBulkDownload.failed > 0 && (
                                  <span className="tabular-nums text-[#FFB4BC]">
                                    {t.download.bulkProgressFailed({
                                      failed: playlistBulkDownload.failed,
                                    })}
                                  </span>
                                )}
                              </span>
                            </div>
                            <div
                              role="progressbar"
                              aria-label={t.download.bulkProgressLabel}
                              aria-valuemin={0}
                              aria-valuemax={playlistBulkDownload.total}
                              aria-valuenow={playlistBulkDownload.completed}
                              className="h-1.5 overflow-hidden rounded-full bg-[#333333]"
                            >
                              <span
                                className="block h-full rounded-full bg-[#1DB954] transition-[width] duration-300"
                                style={{
                                  width: `${playlistBulkDownload.total > 0 ? (playlistBulkDownload.completed / playlistBulkDownload.total) * 100 : 0}%`,
                                }}
                              />
                            </div>
                          </>
                        ) : (
                          <p role="status" className={playlistBulkDownload.outcome === "done" ? (playlistBulkDownload.failed > 0 ? "text-sm text-[#FFB4BC]" : "text-sm text-[#1DB954]") : "text-sm text-[#B3B3B3]"}>
                            {playlistBulkDownload.outcome === "cancelled"
                              ? t.download.bulkCancelled({ completed: playlistBulkDownload.completed })
                              : playlistBulkDownload.outcome === "stopped"
                                ? t.download.bulkStopped({ completed: playlistBulkDownload.completed, total: playlistBulkDownload.total })
                              : playlistBulkDownload.failed > 0
                                ? t.download.bulkDoneWithErrors({
                                    count: playlistBulkDownload.completed - playlistBulkDownload.failed,
                                    failed: playlistBulkDownload.failed,
                                  })
                                : t.download.bulkDone({ count: playlistBulkDownload.completed })}
                          </p>
                        )}
                      </div>
                    )}
                    <div className="mt-4">
                      <TrackList
                        tracks={playlistSearchResults}
                        likedIds={likedIdsWithAliases}
                        currentTrackId={player.currentTrackId}
                        isPlaying={player.isPlaying}
                        playlists={library.playlists}
                        emptyMessage={playlistSearch.trim() ? t.search.noResults({ query: playlistSearch.trim() }) : t.playlistView.empty}
                        showRemove={{ playlistId: selectedPlaylist.id }}
                        onPlay={(t) =>
                          playInContext(
                            playlistSearchResults,
                            t,
                            `playlist:${selectedPlaylist.id}`,
                          )
                        }
                        onToggleLike={handleToggleLike}
                        onAddToPlaylist={addToPlaylistMessage}
                        onRemoveTrack={handleRemoveTrack}
                        onRemoveFromPlaylist={handleRemoveFromPlaylist}
                        {...(canDownload ? {
                          downloadTools: {
                            tracks: playlistDownloadTracks,
                            audioFormat: codecPreference.audioFormat,
                            downloadedIds: diskLibrary.downloadedExternalIds,
                            downloadedFormats: downloadedFormatsByExternalId,
                            states: playlistDownloader.states,
                            bulkRunning:
                              playlistBulkDownload?.playlistId === selectedPlaylist.id &&
                              playlistBulkDownload.running,
                            podcastQuality,
                            onPodcastQualityChange: handlePodcastQualityChange,
                            download: (track, onSaved, formatOverride, podcastOptions) =>
                              playlistDownloader.download(track, onSaved, formatOverride, undefined, podcastOptions),
                            onDownloaded: handleDownloaded,
                          },
                        } : {})}
                        playlistTrackCounts={playlistTrackCounts}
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
                <div className="mt-4">
                  <LocaleSwitcher />
                </div>
              </section>

              {!isPwa && (
                <CodecSettings
                  audioFormat={codecPreference.audioFormat}
                  hydrated={codecPreference.hydrated}
                  setAudioFormat={codecPreference.setAudioFormat}
                  onLibraryChanged={reloadDisk}
                  podcastQuality={podcastQuality}
                  onPodcastQualityChange={handlePodcastQualityChange}
                />
              )}

              <EqSettingsPanel eq={player.eq} onEq={player.setEq} />

                <UpdateSettings focusToken={updateFocusToken} />

                {keysReady && (
                  <SpotifyPlaylistImport
                    onImport={(name, cover, tracks, spotifyId) => library.importSpotifyPlaylist(name, cover, tracks, spotifyId)}
                  />
                )}

                {keysReady && (
                  <YoutubePlaylistImport
                    onImport={(name, cover, tracks, youtubeId) => library.importYoutubePlaylist(name, cover, tracks, youtubeId)}
                  />
                )}

                {keysReady && (
                  <YoutubePlaylistImport
                    podcast
                    onImport={(name, cover, tracks, youtubeId) => library.importYoutubePlaylist(name, cover, tracks, youtubeId)}
                  />
                )}

                {isPwa ? <PwaTransferImport /> : <DeviceSettings />}

                <ShareServerSettings />

                {!isPwa && <DataDeleteSettings />}

                {keysReady && (
                  <YoutubeKeyPanel
                    initialKey={youtubeKey?.apiKey ?? ""}
                    hasKey={youtubeKey !== null}
                    onSave={handleSaveYoutubeKey}
                    onRemove={handleRemoveYoutubeKey}
                  />
                )}


            </div>
          )}
        </main>
      </div>

      {pendingCurrentRemoval && (
        <ConfirmDialog
          title={t.trackList.removeConfirmTitle({ title: pendingCurrentRemoval.title })}
          message={t.trackList.removeConfirmMessage}
          confirmLabel={t.trackList.removeConfirmAction}
          cancelLabel={t.trackList.removeConfirmCancel}
          onConfirm={() => {
            handleRemoveCurrent(pendingCurrentRemoval);
            setPendingCurrentRemoval(null);
          }}
          onCancel={() => setPendingCurrentRemoval(null)}
        />
      )}

      {pendingBulkCancel && (
        <ConfirmDialog
          title={t.download.bulkCancelTitle}
          message={t.download.bulkCancelMessage}
          confirmLabel={t.download.bulkCancelConfirm}
          cancelLabel={t.download.bulkCancelKeep}
          onConfirm={handleCancelBulkDownload}
          onCancel={() => setPendingBulkCancel(false)}
        />
      )}

      {pwaVideo && (
        <PwaYoutubePlayer
          videoId={pwaVideo.videoId}
          title={pwaVideo.title}
          onClose={() => {
            pwaResolveSeq.current += 1;
            setPwaVideo(null);
          }}
        />
      )}

      <PodcastVideoDock
        track={player.currentTrack}
        videoUrl={videoDockOpen ? dockVideoUrl : null}
        isPlaying={player.isPlaying}
        currentTime={player.currentTime}
        duration={player.duration}
        playbackRate={player.remix.speed}
        onToggle={player.toggle}
        onSeek={player.seekTo}
        onPipDismissed={() => setVideoDockOpen(false)}
      />

      <Player
        currentTrack={player.currentTrack}
        isPlaying={player.isPlaying}
        currentTime={player.currentTime}
        duration={player.duration}
        volume={player.volume}
        muted={player.muted}
        playerError={player.playerError}
        isResolving={player.isResolving}
        canGoNext={player.canGoNext}
        canGoPrev={player.canGoPrev}
        repeatMode={player.repeatMode}
        onToggle={player.toggle}
        onSeek={player.seekTo}
        onVolume={player.setVolume}
        onToggleMute={player.toggleMute}
        onNext={player.playNext}
        onPrev={player.playPrev}
        onCycleRepeat={player.cycleRepeatMode}
        onCycleShuffle={player.cycleShuffle}
        shuffleMode={player.shuffleMode}
        isSmartSuggestion={player.isSmartSuggestion}
        radioNotice={player.radioNotice}
        navKey={view}
        nowPlayingContext={nowPlayingContext}
        isLiked={player.currentTrackId !== null && likedIdsWithAliases.includes(player.currentTrackId)}
        onToggleLike={() => {
          if (player.currentTrackId) handleToggleLike(player.currentTrackId);
        }}
        menuPlaylists={library.playlists}
        playlistDurations={playlistTotalSeconds}
        onAddToPlaylist={addToPlaylistMessage}
        onRemoveCurrent={() => setPendingCurrentRemoval(player.currentTrack ?? null)}
        menuDownloadable={menuSnapshot !== undefined && canDownload}
        menuDownloaded={menuDownloaded}
        menuDownloading={menuDownloadState?.stage === "downloading" || menuDownloadState?.stage === "queued"}
        menuDownloadError={
          menuDownloadState?.stage === "error" ? (menuDownloadState.message ?? null) : null
        }
        menuPodcast={menuSnapshot?.podcast === true}
        menuPodcastQuality={podcastQuality}
        onPodcastQualityChange={handlePodcastQualityChange}
        hasVideo={dockVideoUrl !== null}
        videoOpen={videoDockOpen}
        onToggleVideo={() => setVideoDockOpen((open) => !open)}
        onDownloadCurrent={(quality) => {
          if (!menuSnapshot) return;
          // The full-screen sheet calls this without a quality; a podcast then
          // falls back to the remembered one instead of the plain audio road.
          const isPodcastMenu = menuSnapshot.source === "youtube" && menuSnapshot.podcast === true;
          const effectiveQuality = quality ?? (isPodcastMenu ? podcastQuality : undefined);
          void searchDownloader.download(
            menuSnapshot,
            (local) => handleDownloaded(local),
            undefined,
            undefined,
            effectiveQuality ? { quality: effectiveQuality, podcast: true } : undefined,
          );
        }}
        onDismissError={player.dismissError}
        remix={player.remix}
        onRemix={player.setRemix}
        onSaveTrackRemix={player.saveTrackRemix}
        leveler={player.leveler}
        onLeveler={player.setLeveler}
        levelerFailed={player.levelerFailed}
        keyboardOpen={virtualKeyboardOpen}
        playQueue={player.playQueue}
        smartIds={onlyExternalSmartIds(player.smartIds, allTracks)}
        playlistTrackCounts={playlistTrackCounts}
      />
      <BackupKeyNotice />
      {wrappedOpen && wrappedSeason && (
        <WrappedStory
          year={wrappedSeason.year}
          tracks={wrappedMusicTracks}
          history={player.listeningHistory}
          onClose={closeWrapped}
        />
      )}
    </div>
    </TrackQueueContext.Provider>
  );
}
