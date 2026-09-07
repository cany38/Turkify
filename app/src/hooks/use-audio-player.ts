"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Track } from "../lib/types";
import type { Messages } from "../lib/i18n";
import { useI18n } from "../components/locale-provider";
import {
  DEFAULT_REMIX,
  createRemixChain,
  readStoredRemix,
  sanitizeRemix,
  writeStoredRemix,
} from "../lib/audio-effects";
import type { RemixChain, RemixSettings } from "../lib/audio-effects";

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

interface PitchPreservingMediaElement {
  preservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
}

/** Hiz grafik disi: tarayicinin yuksek kaliteli yeniden orneklemesi kullanilir. */
function applySpeedToElement(el: HTMLAudioElement, speed: number): void {
  try {
    el.playbackRate = speed;
  } catch {
    // yok say
  }
  try {
    const target = el as unknown as PitchPreservingMediaElement;
    target.preservesPitch = false;
    target.webkitPreservesPitch = false;
    target.mozPreservesPitch = false;
  } catch {
    // yok say
  }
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
  // Ilk render her zaman DEFAULT_REMIX (hidrasyon guvenligi); depolanmis
  // deger mount sonrasi async okunup uygulanir.
  const [remix, setRemixState] = useState<RemixSettings>(DEFAULT_REMIX);
  const remixRef = useRef<RemixSettings>(DEFAULT_REMIX);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const chainRef = useRef<RemixChain | null>(null);
  const sourceRef = useRef<MediaElementAudioSourceNode | null>(null);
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

  /** Tembel Web Audio kurulumu: yalnizca kullanici kaynakli calma aninda. */
  const ensureAudioGraph = useCallback(() => {
    try {
      if (typeof window === "undefined") return;
      const el = audioRef.current;
      if (!el) return;
      // Hiz grafige bagli degil; Web Audio desteksizse bile uygulanir.
      applySpeedToElement(el, remixRef.current.speed);
      const Ctor = window.AudioContext;
      if (typeof Ctor !== "function") return;
      let ctx = audioCtxRef.current;
      if (!ctx) {
        try {
          ctx = new Ctor();
        } catch {
          // yok say: efektsiz normal oynatma surer
          return;
        }
        audioCtxRef.current = ctx;
      }
      if (ctx.state === "suspended") {
        try {
          const resumed = ctx.resume();
          if (resumed && typeof resumed.catch === "function") {
            resumed.catch(() => {
              // yok say
            });
          }
        } catch {
          // yok say
        }
      }
      let chain = chainRef.current;
      if (!chain) {
        try {
          chain = createRemixChain(ctx);
        } catch {
          // yok say
          return;
        }
        chainRef.current = chain;
        try {
          chain.output.connect(ctx.destination);
        } catch {
          // yok say
        }
      }
      // Zincir ilk kurulumda da sonradan da o anki ayarlari yansirsin.
      {
        const activeChain = chainRef.current;
        if (activeChain) {
          try {
            activeChain.apply(remixRef.current);
          } catch {
            // yok say
          }
        }
      }
      // createMediaElementSource bir eleman icin yalnizca bir kez cagrilabilir.
      if (!sourceRef.current) {
        try {
          const src = ctx.createMediaElementSource(el);
          sourceRef.current = src;
          try {
            src.connect(chain.input);
          } catch {
            // yok say
          }
        } catch {
          // InvalidStateError: zaten bagli; sessiz gec
        }
      }
    } catch {
      // Web Audio desteksizse uygulama cokmez, normal oynatma surer.
    }
  }, []);

  const startPlayback = useCallback((track: Track, nextQueue: Track[]) => {
    ensureAudioGraph();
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
      // Kaynak degisimi hizi sifirlayabilir; guncel ayari kaynagin ardindan
      // yeniden uygula ki parca degisiminde ayar korunur.
      applySpeedToElement(el, remixRef.current.speed);
      const activeChain = chainRef.current;
      if (activeChain) {
        try {
          activeChain.apply(remixRef.current);
        } catch {
          // yok say
        }
      }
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
  }, [ensureAudioGraph]);

  useEffect(() => {
    startPlaybackRef.current = startPlayback;
  }, [startPlayback]);

  // Tek HTMLAudioElement + gerçek media eventleri.
  useEffect(() => {
    const el = new Audio();
    el.preload = "metadata";
    el.volume = 0.9;
    // Yeni eleman o andaki hizla baslasin; zincir tembel kuruldugunda da
    // guncel ayarla baslatilir (ensureAudioGraph).
    applySpeedToElement(el, remixRef.current.speed);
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
      try {
        chainRef.current?.dispose();
      } catch {
        // yok say
      }
      chainRef.current = null;
      sourceRef.current = null;
      const graphCtx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (graphCtx) {
        try {
          void graphCtx.close();
        } catch {
          // yok say
        }
      }
      audioRef.current = null;
    };
  }, []);

  // Hidrasyon guvenligi: depolanmis remix mount sonrasi async okunur
  // (locale-provider ile ayni iptal edilebilir desen).
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => readStoredRemix())
      .then((stored) => {
        if (cancelled) return;
        if (stored === null) return;
        remixRef.current = stored;
        setRemixState(stored);
        const el = audioRef.current;
        if (el) applySpeedToElement(el, stored.speed);
        const chain = chainRef.current;
        if (chain) {
          try {
            chain.apply(stored);
          } catch {
            // yok say
          }
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Etkin ayar her degistiginde (hidrasyonla gelen kayitli ayar dahil) sese
  // uygula: state degisikligi imperatif zamanlamayi kacirsa bile ses
  // senkron kalir. State yazimi yok, yalnizca mevcut eleman/zincire uygular.
  useEffect(() => {
    const el = audioRef.current;
    if (el) applySpeedToElement(el, remix.speed);
    const chain = chainRef.current;
    if (chain) {
      try {
        chain.apply(remix);
      } catch {
        // yok say
      }
    }
  }, [remix]);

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
      ensureAudioGraph();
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
  }, [ensureAudioGraph]);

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

  const setRemix = useCallback((next: RemixSettings) => {
    const sanitized = sanitizeRemix(next);
    remixRef.current = sanitized;
    setRemixState(sanitized);
    writeStoredRemix(sanitized);
    const el = audioRef.current;
    if (el) applySpeedToElement(el, sanitized.speed);
    const chain = chainRef.current;
    if (chain) {
      try {
        chain.apply(sanitized);
      } catch {
        // yok say
      }
    }
  }, []);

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
    remix,
    setRemix,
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
