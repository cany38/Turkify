"use client";

import { useEffect, useRef, useState } from "react";
import type { ImportedPlaylistTrack } from "../lib/types";
import { useI18n } from "./locale-provider";

interface Props {
  onImport: (
    name: string,
    cover: string | undefined,
    tracks: ImportedPlaylistTrack[],
    spotifyId: string,
  ) => void;
}

export function SpotifyPlaylistImport({ onImport }: Props) {
  const { t } = useI18n();
  const strings = t.spotifyPlaylist;
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Closing the modal unmounts this panel; cancel the in-flight import so the
  // server stops working and no callback fires into a closed view.
  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  async function importPlaylist() {
    if (!url.trim()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setMessage(null);
    setTruncated(false);
    try {
      const response = await fetch("/api/spotify/playlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
        signal: controller.signal,
      });
      const data = await response.json();
      // The phone has no fallback source: show a localized message, never raw
      // server text from the desktop route.
      if (!response.ok) {
        if (response.status === 404) throw new Error(strings.privateHint);
        throw new Error(strings.importError);
      }
      onImport(data.name, data.cover, data.tracks, data.id);
      setIsError(false);
      setMessage(strings.imported({ count: data.tracks.length, skipped: data.skipped ?? 0 }));
      setTruncated(data.truncated === true);
    } catch (error) {
      if (controller.signal.aborted) return;
      setIsError(true);
      setMessage(error instanceof Error && error.message ? error.message : strings.importError);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section className="flex max-w-2xl flex-col gap-3 border-t border-[#282828] pt-6">
      <h2 className="text-xl font-bold">{strings.title}</h2>
      <p className="text-sm text-[#B3B3B3]">{strings.intro}</p>
      <label htmlFor="spotify-playlist-url" className="text-sm font-medium">
        {strings.urlLabel}
      </label>
      <input
        id="spotify-playlist-url"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://open.spotify.com/playlist/..."
        autoComplete="off"
        spellCheck={false}
        className="min-h-[44px] rounded-lg border border-[#282828] bg-[#121212] px-3 text-sm text-white"
      />
      <div>
        <button
          type="button"
          disabled={busy || !url.trim()}
          onClick={() => void importPlaylist()}
          className="min-h-[44px] w-fit rounded-full bg-[#1DB954] px-5 text-sm font-bold text-black disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? strings.importing : strings.import}
        </button>
      </div>
      {message && (
        <p role={isError ? "alert" : "status"} className={`text-sm ${isError ? "text-[#FFB4BC]" : "text-[#B3B3B3]"}`}>
          {message}
        </p>
      )}
      {truncated && (
        <p role="alert" className="rounded-lg bg-[#FFB020]/10 px-3 py-2 text-sm text-[#FFCB6B]">
          {strings.truncated}
        </p>
      )}
      <p className="text-xs text-[#8A8A8A]">{strings.privateHint}</p>
      <p className="text-xs text-[#8A8A8A]">{strings.updateNote}</p>
    </section>
  );
}
