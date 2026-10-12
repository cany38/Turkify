"use client";

import { useState } from "react";
import type { ImportedPlaylistTrack } from "../lib/types";
import { useI18n } from "./locale-provider";

interface Props {
  onImport: (
    name: string,
    cover: string | undefined,
    tracks: ImportedPlaylistTrack[],
    youtubeId: string,
  ) => void;
}

export function YoutubePlaylistImport({ onImport }: Props) {
  const { t } = useI18n();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  async function importPlaylist() {
    if (!url.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/youtube/playlist", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(t.youtubePlaylist.importError);
      onImport(data.name, data.cover, data.tracks, data.id);
      setIsError(false);
      setMessage(t.youtubePlaylist.imported({ count: data.tracks.length, skipped: data.skipped ?? 0 }));
    } catch {
      setIsError(true);
      setMessage(t.youtubePlaylist.importError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex max-w-2xl flex-col gap-3 border-t border-[#282828] pt-6">
      <h2 className="text-xl font-bold">{t.youtubePlaylist.title}</h2>
      <p className="text-sm text-[#B3B3B3]">{t.youtubePlaylist.intro}</p>
      <label htmlFor="youtube-playlist-url" className="text-sm font-medium">
        {t.youtubePlaylist.urlLabel}
      </label>
      <input
        id="youtube-playlist-url"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://www.youtube.com/playlist?list=..."
        autoComplete="off"
        spellCheck={false}
        className="min-h-[44px] rounded-lg border border-[#282828] bg-[#121212] px-3 text-sm text-white"
      />
      <div>
        <button
          type="button"
          disabled={busy || !url.trim()}
          onClick={() => void importPlaylist()}
          className="min-h-[44px] w-fit rounded-full bg-[#FF0000] px-5 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? t.youtubePlaylist.importing : t.youtubePlaylist.import}
        </button>
      </div>
      {message && (
        <p role={isError ? "alert" : "status"} className={`text-sm ${isError ? "text-[#FFB4BC]" : "text-[#B3B3B3]"}`}>
          {message}
        </p>
      )}
      <p className="text-xs text-[#8A8A8A]">{t.youtubePlaylist.privateHint}</p>
      <p className="text-xs text-[#8A8A8A]">{t.youtubePlaylist.updateNote}</p>
    </section>
  );
}
