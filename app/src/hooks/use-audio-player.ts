"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Track } from "../lib/types";
import type { Messages } from "../lib/i18n";
import { useI18n } from "../components/locale-provider";

export function getPlayableUrl(track: Track | null | undefined): string | undefined {
  if (!track) return undefined;
  if (track.source === "local") return track.objectUrl;
  return track.url;
}

export function canPlayTrack(track: Track | null | undefined): boolean {
  const url = getPlayableUrl(track);
  return typeof url === "string" && url.length > 0;
}

function getUnplayableMessage(
  track: Track | null,
  errors: Messages["playerErrors"],
): string {
  return track?.source === "local" ? errors.corruptFile : errors.noAudio;
}

function getPlayErrorName(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "name" in err) {
    const name = (err as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return undefined;
}

interface Options {
  onLocalDuration?: (trackId: string, seconds: number) => void;
}

export function useAudioPlayer(options: Options = {}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const queueRef = useRef<Track[]>([]);
  const currentRef = useRef<Track | null>(null);
  const requestRef = useRef(0);
  const onDurationRef = useRef(options.onLocalDuration);

  useEffect(() => {
    onDurationRef.current = options.onLocalDuration;
  }, [options.onLocalDuration]);
  const startPlaybackRef = useRef<(track: Track, nextQueue: Track[]) => void>(() => {});

  const [queue, setQueue] = useState<Track[]>([]);
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const { t } = useI18n();
  const errorsRef = useRef(t.playerErrors);

  useEffect(() => {
    errorsRef.current = t.playerErrors;
  }, [t.playerErrors]);

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    currentRef.current = currentTrack;
  }, [currentTrack]);

  const startPlayback = useCallback((track: Track, nextQueue: Track[]) => {
    const el = audioRef.current;
    const myRequest = ++requestRef.current;
    const url = getPlayableUrl(track);
    if (!el || !url) {
      requestRef.current += 1;
      if (el) {
        try {
          el.pause();
        } catch {
          // yok say
        }
        el.removeAttribute("src");
        el.load();
      }
      setIsPlaying(false);
      setPlayerError(
        track.source === "local"
          ? errorsRef.current.missingSource
          : errorsRef.current.noAudio,
      );
      return;
    }
    setPlayerError(null);
    setQueue(nextQueue);
    setCurrentTrack(track);
    queueRef.current = nextQueue;
    currentRef.current = track;
    setCurrentTime(0);
    setDuration(track.duration);
    try {
      el.src = url;
      el.currentTime = 0;
      const promise = el.play();
      if (promise && typeof promise.catch === "function") {
        promise.catch((err: unknown) => {
          // Stale event: başka bir track'e geçildiyse hata yazma.
          if (requestRef.current !== myRequest) return;
          const name = getPlayErrorName(err);
          if (name === "AbortError") return;
          if (name === "NotSupportedError") {
            setIsPlaying(false);
            setPlayerError(getUnplayableMessage(track, errorsRef.current));
            return;
          }
          // Kaynak hatasi (handleError) zaten varsa genel mesajla ezme.
          try {
            if (el.error) return;
          } catch {
            // yok say
          }
          setIsPlaying(false);
          setPlayerError(
            name === "NotAllowedError"
              ? errorsRef.current.blocked
              : errorsRef.current.startFailed,
          );
        });
      }
    } catch {
      if (requestRef.current !== myRequest) return;
      setPlayerError(errorsRef.current.startFailed);
    }
  }, []);

  useEffect(() => {
    startPlaybackRef.current = startPlayback;
  }, [startPlayback]);

  // Tek HTMLAudioElement + gerçek media eventleri.
  useEffect(() => {
    const el = new Audio();
    el.preload = "metadata";
    el.volume = 0.9;
    audioRef.current = el;

    const handleTimeUpdate = () => {
      const track = currentRef.current;
      if (!track) return;
      setCurrentTime(el.currentTime);
    };

    const handleLoadedMetadata = () => {
      const track = currentRef.current;
      if (!track) return;
      const d = Number.isFinite(el.duration) ? el.duration : 0;
      setDuration(d);
      if (track.source === "local" && d > 0 && onDurationRef.current) {
        onDurationRef.current(track.id, d);
      }
    };

    const handlePlay = () => setIsPlaying(true);
    const handlePause = () => setIsPlaying(false);

    const handleEnded = () => {
      const q = queueRef.current;
      const cur = currentRef.current;
      if (!cur || q.length === 0) {
        setIsPlaying(false);
        return;
      }
      const idx = q.findIndex((t) => t.id === cur.id);
      const rest = idx >= 0 ? q.slice(idx + 1) : [];
      const next = rest.find((t) => canPlayTrack(t));
      if (next) {
        startPlaybackRef.current(next, q);
      } else {
        setIsPlaying(false);
      }
    };

    const handleError = () => {
      // Kaynak temizligi (aktif parca kaldirma / bosa alma) sonrasi bos-kaynak
      // error eventi kullaniciya hata olarak gosterilmez.
      try {
        if (!el.currentSrc && !el.getAttribute("src")) return;
      } catch {
        // yok say
      }
      const track = currentRef.current;
      if (!track) return;
      setIsPlaying(false);
      setPlayerError(getUnplayableMessage(track, errorsRef.current));
    };

    el.addEventListener("timeupdate", handleTimeUpdate);
    el.addEventListener("loadedmetadata", handleLoadedMetadata);
    el.addEventListener("play", handlePlay);
    el.addEventListener("pause", handlePause);
    el.addEventListener("ended", handleEnded);
    el.addEventListener("error", handleError);

    return () => {
      el.pause();
      el.removeEventListener("timeupdate", handleTimeUpdate);
      el.removeEventListener("loadedmetadata", handleLoadedMetadata);
      el.removeEventListener("play", handlePlay);
      el.removeEventListener("pause", handlePause);
      el.removeEventListener("ended", handleEnded);
      el.removeEventListener("error", handleError);
      el.removeAttribute("src");
      el.load();
      audioRef.current = null;
    };
  }, []);

  const playTracks = useCallback(
    (tracks: Track[], startId: string) => {
      const start = tracks.find((t) => t.id === startId);
      if (!start) return;
      if (!canPlayTrack(start)) {
        requestRef.current += 1;
        const staleEl = audioRef.current;
        if (staleEl) {
          try {
            staleEl.pause();
          } catch {
            // yok say
          }
          staleEl.removeAttribute("src");
          staleEl.load();
        }
        setQueue(tracks);
        queueRef.current = tracks;
        setCurrentTrack(start);
        currentRef.current = start;
        setCurrentTime(0);
        setDuration(start.duration);
        setIsPlaying(false);
        setPlayerError(
          start.source === "local"
            ? errorsRef.current.missingSource
            : errorsRef.current.noAudio,
        );
        return;
      }
      startPlayback(start, tracks);
    },
    [startPlayback],
  );

  const toggle = useCallback(() => {
    const el = audioRef.current;
    const track = currentRef.current;
    if (!el || !track) return;
    if (!canPlayTrack(track)) return;
    if (el.paused) {
      setPlayerError(null);
      const myRequest = requestRef.current;
      const promise = el.play();
      if (promise && typeof promise.catch === "function") {
        promise.catch((err: unknown) => {
          if (requestRef.current !== myRequest) return;
          const name = getPlayErrorName(err);
          if (name === "AbortError") return;
          if (name === "NotSupportedError") {
            setIsPlaying(false);
            setPlayerError(getUnplayableMessage(track, errorsRef.current));
            return;
          }
          // Kaynak hatasi (handleError) zaten varsa genel mesajla ezme.
          try {
            if (el.error) return;
          } catch {
            // yok say
          }
          setIsPlaying(false);
          setPlayerError(
            name === "NotAllowedError"
              ? errorsRef.current.blocked
              : errorsRef.current.startFailed,
          );
        });
      }
    } else {
      el.pause();
    }
  }, []);

  const seekTo = useCallback((seconds: number) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(el.duration)) return;
    const max = el.duration;
    const clamped = Math.max(0, Math.min(seconds, max || 0));
    try {
      el.currentTime = clamped;
      setCurrentTime(clamped);
    } catch {
      // seek desteklenmiyorsa sessiz geç
    }
  }, []);

  const setVolume = useCallback((value: number) => {
    const el = audioRef.current;
    const clamped = Math.max(0, Math.min(1, value));
    setVolumeState(clamped);
    if (el) {
      el.volume = clamped;
      if (clamped > 0 && el.muted) {
        el.muted = false;
        setMuted(false);
      }
    }
  }, []);

  const toggleMute = useCallback(() => {
    const el = audioRef.current;
    setMuted((prev) => {
      const next = !prev;
      if (el) el.muted = next;
      return next;
    });
  }, []);

  const playableQueue = useMemo(() => queue.filter((t) => canPlayTrack(t)), [queue]);

  const currentIndex = useMemo(() => {
    if (!currentTrack) return -1;
    return playableQueue.findIndex((t) => t.id === currentTrack.id);
  }, [playableQueue, currentTrack]);

  const canGoNext = currentIndex >= 0 && currentIndex < playableQueue.length - 1;
  const canGoPrev = currentIndex > 0;

  const playNext = useCallback(() => {
    if (!canGoNext) return;
    const next = playableQueue[currentIndex + 1];
    if (next) startPlayback(next, queueRef.current);
  }, [canGoNext, playableQueue, currentIndex, startPlayback]);

  const playPrev = useCallback(() => {
    const el = audioRef.current;
    // Baştan çalınıyorsa önce başa sar.
    if (el && el.currentTime > 3) {
      seekTo(0);
      return;
    }
    if (!canGoPrev) {
      seekTo(0);
      return;
    }
    const prev = playableQueue[currentIndex - 1];
    if (prev) startPlayback(prev, queueRef.current);
  }, [canGoPrev, playableQueue, currentIndex, startPlayback, seekTo]);

  const dismissError = useCallback(() => setPlayerError(null), []);

  /** Kaldirilan yerel dosya queue/current'te takilip tekrar calmasin. */
  const removeTrack = useCallback((trackId: string) => {
    requestRef.current += 1;
    const nextQueue = queueRef.current.filter((t) => t.id !== trackId);
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    if (currentRef.current?.id === trackId) {
      // Hata bastirma icin referansi once temizle: bos-kaynak load() error'u
      // eski parcaya yazilmasin.
      currentRef.current = null;
      const el = audioRef.current;
      if (el) {
        try {
          el.pause();
        } catch {
          // yok say
        }
        try {
          el.currentTime = 0;
        } catch {
          // yok say
        }
        el.removeAttribute("src");
        el.load();
      }
      setCurrentTrack(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
      setPlayerError(null);
    }
  }, []);

  return {
    queue,
    currentTrack,
    currentTrackId: currentTrack?.id ?? null,
    isPlaying,
    currentTime,
    duration,
    volume,
    muted,
    playerError,
    canGoNext,
    canGoPrev,
    playTracks,
    toggle,
    seekTo,
    setVolume,
    toggleMute,
    playNext,
    playPrev,
    dismissError,
    removeTrack,
  };
}
