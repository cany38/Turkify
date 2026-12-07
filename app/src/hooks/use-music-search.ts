"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ExternalTrack, SearchApiResponse, YoutubeKey } from "../lib/types";
import { reportBackupKey } from "../lib/backup-key-signal";
import { mergeProviderWarnings } from "../lib/search-warnings";
import { useI18n } from "../components/locale-provider";

interface UseMusicSearchResult {
  query: string;
  setQuery: (q: string) => void;
  submitSearch: (q: string) => void;
  submittedQuery: string;
  results: ExternalTrack[];
  isLoading: boolean;
  isLoadingMore: boolean;
  /** Set when a page turn failed; the sentinel waits for an explicit retry. */
  loadMoreError: string | null;
  hasMore: boolean;
  error: string | null;
  hasSearched: boolean;
  warnings: string[];
  needsYoutubeKey: boolean;
  youtubeQuotaExceeded: boolean;
  loadMore: () => void;
}


export function useMusicSearch(youtubeKey: YoutubeKey | null, sources = "spotify,youtube"): UseMusicSearchResult {
  const { t } = useI18n();
  const [query, setQueryValue] = useState("");
  const [submission, setSubmission] = useState({ query: "", version: 0 });
  // An emptied box ends the search: the page goes back to the recent songs
  // instead of holding on to the last results with nothing typed.
  const setQuery = useCallback((value: string) => {
    setQueryValue(value);
    if (value.trim().length === 0) {
      setSubmission((previous) => (previous.query ? { query: "", version: previous.version + 1 } : previous));
    }
  }, []);
  const submitSearch = useCallback((q: string) => {
    setQueryValue(q);
    setSubmission((previous) => ({ query: q.trim(), version: previous.version + 1 }));
  }, []);
  const [results, setResults] = useState<ExternalTrack[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [needsYoutubeKey, setNeedsYoutubeKey] = useState(false);
  const [youtubeQuotaExceeded, setYoutubeQuotaExceeded] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Paging cursors pulling the rest of the pool; refs not state, since only
  // runSearch/loadMore read and write them.
  const nextSpotifyOffsetRef = useRef<number | undefined>(undefined);
  const nextYoutubePageTokenRef = useRef<string | undefined>(undefined);
  const activeQueryRef = useRef("");
  const loadingMoreRef = useRef(false);
  const youtubeApiKeyRef = useRef(youtubeKey?.apiKey ?? "");
  const tRef = useRef(t);
  useEffect(() => {
    youtubeApiKeyRef.current = youtubeKey?.apiKey ?? "";
    tRef.current = t;
  }, [youtubeKey?.apiKey, t]);

  const runSearch = useCallback(async (q: string) => {
    const trimmed = q.trim();
    abortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    loadingMoreRef.current = false;
    setIsLoadingMore(false);
    setLoadMoreError(null);
    if (trimmed.length < 2 || !sources) {
      activeQueryRef.current = "";
      nextSpotifyOffsetRef.current = undefined;
      nextYoutubePageTokenRef.current = undefined;
      setResults([]);
      setIsLoading(false);
      setHasSearched(false);
      setError(null);
      setWarnings([]);
      setNeedsYoutubeKey(false);
      reportBackupKey(false);
      setYoutubeQuotaExceeded(false);
      setHasMore(false);
      return;
    }

    // New query: pool and cursors reset, the first page overwrites.
    activeQueryRef.current = trimmed;
    nextSpotifyOffsetRef.current = undefined;
    nextYoutubePageTokenRef.current = undefined;
    setHasMore(false);

    const controller = new AbortController();
    abortRef.current = controller;
    setIsLoading(true);
    setError(null);
    setWarnings([]);
    setNeedsYoutubeKey(false);
    reportBackupKey(false);
    setYoutubeQuotaExceeded(false);

    try {
      // The backup key rides along when one is stored; the route only dials it
      // if the keyless road fails, so sending it costs nothing.
      const headers: Record<string, string> = {};
      if (youtubeApiKeyRef.current) headers["x-youtube-api-key"] = youtubeApiKeyRef.current;
      const res = await fetch(`/api/search?q=${encodeURIComponent(trimmed)}&sources=${encodeURIComponent(sources)}`, {
        signal: controller.signal,
        headers,
      });
      // An empty/cut body (server restart, dropped connection) is not JSON;
      // report it plainly instead of the raw "Unexpected end of JSON input".
      const raw = await res.text();
      let data: SearchApiResponse & { error?: string };
      try {
        data = (raw ? JSON.parse(raw) : {}) as SearchApiResponse & { error?: string };
      } catch {
        throw new Error(tRef.current.search.invalidResponse);
      }
      if (controller.signal.aborted || abortRef.current !== controller || activeQueryRef.current !== trimmed) return;
      if (!res.ok) {
        setNeedsYoutubeKey(data.needsYoutubeKey === true);
        setError(tRef.current.search.failed);
        setResults([]);
        setHasSearched(true);
        setHasMore(false);
        return;
      }
      setResults(data.results);
      nextSpotifyOffsetRef.current = data.nextSpotifyOffset;
      nextYoutubePageTokenRef.current = data.nextYoutubePageToken;
      setHasMore(data.nextSpotifyOffset !== undefined || !!data.nextYoutubePageToken);
      setWarnings(data.errors ?? []);
      setNeedsYoutubeKey(data.needsYoutubeKey === true);
      setYoutubeQuotaExceeded(data.youtubeQuotaExceeded === true);
      reportBackupKey(data.usedBackupKey === true);
      setHasSearched(true);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (abortRef.current !== controller || activeQueryRef.current !== trimmed) return;
      setError(err instanceof Error && err.message ? err.message : tRef.current.search.unknownError);
      setResults([]);
      setNeedsYoutubeKey(false);
      reportBackupKey(false);
      setHasSearched(true);
      setHasMore(false);
    } finally {
      if (!controller.signal.aborted) setIsLoading(false);
    }
  }, [sources]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current) return;
    const activeQuery = activeQueryRef.current;
    if (activeQuery.length < 2) return;
    const nextOffset = nextSpotifyOffsetRef.current;
    const nextToken = nextYoutubePageTokenRef.current;
    if (nextOffset === undefined && !nextToken) return;
    loadingMoreRef.current = true;
    setIsLoadingMore(true);
    setLoadMoreError(null);
    // Only a request that actually carries the YouTube cursor can refresh
    // YouTube's key/quota flags; a Spotify-only page must not clear them.
    const requestedYoutube = Boolean(nextToken);
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const isCurrent = () =>
      !controller.signal.aborted &&
      loadMoreAbortRef.current === controller &&
      activeQueryRef.current === activeQuery;
    try {
      const params = new URLSearchParams({ q: activeQuery, sources });
      if (nextOffset !== undefined) params.set("spotifyOffset", String(nextOffset));
      if (nextToken) params.set("youtubePageToken", nextToken);
      // Same backup key as the first page: a page turn must not lose the road
      // the first page fell back to.
      const headers: Record<string, string> = {};
      if (youtubeApiKeyRef.current) headers["x-youtube-api-key"] = youtubeApiKeyRef.current;
      const res = await fetch(`/api/search?${params.toString()}`, {
        signal: controller.signal,
        headers,
      });
      const raw = await res.text();
      let data: SearchApiResponse & { error?: string };
      try {
        data = (raw ? JSON.parse(raw) : {}) as SearchApiResponse & { error?: string };
      } catch {
        if (!isCurrent()) return;
        // The cursor stays put; only an explicit retry (or a new query) may
        // send the request again.
        setLoadMoreError(tRef.current.search.invalidResponse);
        return;
      }
      if (!isCurrent()) return;
      // Page two carries the same provider metadata as page one. Keep earlier
      // provider warnings when this page has no fresher one for that provider.
      setWarnings((previous) => mergeProviderWarnings(previous, data.errors ?? []));
      if (requestedYoutube || data.needsYoutubeKey === true) {
        setNeedsYoutubeKey(data.needsYoutubeKey === true);
      }
      if (requestedYoutube || data.youtubeQuotaExceeded === true) {
        setYoutubeQuotaExceeded(data.youtubeQuotaExceeded === true);
      }
      if (requestedYoutube || data.usedBackupKey === true) {
        reportBackupKey(data.usedBackupKey === true);
      }
      if (!res.ok) {
        setLoadMoreError(data.errors?.length ? data.errors.join(" • ") : tRef.current.search.failed);
        return;
      }
      const incoming = data.results ?? [];
      if (incoming.length > 0) {
        // No id enters twice; the pool grows, never overwrites.
        setResults((prev) => {
          const seen = new Set(prev.map((t) => t.id));
          const fresh = incoming.filter((t) => !seen.has(t.id));
          return fresh.length > 0 ? [...prev, ...fresh] : prev;
        });
      }
      nextSpotifyOffsetRef.current = data.nextSpotifyOffset;
      nextYoutubePageTokenRef.current = data.nextYoutubePageToken;
      setHasMore(data.nextSpotifyOffset !== undefined || !!data.nextYoutubePageToken);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (!isCurrent()) return;
      // A paging error never corrupts the pool or the cursor; the sentinel
      // stops until the user explicitly retries or starts a new search.
      setLoadMoreError(tRef.current.search.unknownError);
    } finally {
      if (loadMoreAbortRef.current === controller) {
        loadingMoreRef.current = false;
        setIsLoadingMore(false);
      }
    }
  }, [sources]);

  useEffect(() => {
    const trimmed = submission.query;
    const timer = setTimeout(() => {
      void runSearch(trimmed);
    }, 0);
    debounceRef.current = timer;
    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [submission, runSearch]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  return { query, setQuery, submitSearch, submittedQuery: submission.query, results, isLoading, isLoadingMore, loadMoreError, hasMore, error, hasSearched, warnings, needsYoutubeKey, youtubeQuotaExceeded, loadMore };
}
