"use client";

import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_AUDIO_FORMAT,
  parseAudioFormat,
  readStoredAudioFormat,
  writeStoredAudioFormat,
} from "../lib/audio-format";
import type { AudioFormat } from "../lib/audio-format";

export function useAudioFormat() {
  const [audioFormat, setAudioFormatState] = useState<AudioFormat>(DEFAULT_AUDIO_FORMAT);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => readStoredAudioFormat())
      .then((stored) => {
        if (cancelled) return;
        if (stored !== null) setAudioFormatState(stored);
        setHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keeps a second instance of this hook in step with the first: the setter
  // below announces the change, so every listener adopts the same value.
  useEffect(() => {
    const onChanged = (event: Event) => {
      const parsed = parseAudioFormat((event as CustomEvent<unknown>).detail);
      if (!parsed.ok || parsed.value === null) return;
      setAudioFormatState(parsed.value);
      setHydrated(true);
    };
    window.addEventListener("turkify:audio-format-changed", onChanged);
    return () => window.removeEventListener("turkify:audio-format-changed", onChanged);
  }, []);

  const setAudioFormat = useCallback((format: AudioFormat): boolean => {
    if (!writeStoredAudioFormat(format)) return false;
    setAudioFormatState(format);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("turkify:audio-format-changed", { detail: format }));
    }
    return true;
  }, []);

  return { audioFormat, hydrated, setAudioFormat };
}
