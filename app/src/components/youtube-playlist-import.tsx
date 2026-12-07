"use client";

import { useEffect, useRef, useState } from "react";
import type { ImportedPlaylistTrack } from "../lib/types";
import type { Locale } from "../lib/i18n";
import { useI18n } from "./locale-provider";

interface Props {
  onImport: (
    name: string,
    cover: string | undefined,
    tracks: ImportedPlaylistTrack[],
    youtubeId: string,
  ) => void;
  /** A podcast list: the rows are tagged as podcasts and the title is yellow. */
  podcast?: boolean;
}

interface ImportStrings {
  title: string;
  intro: string;
  urlLabel: string;
  import: string;
  importing: string;
  imported: (p: { count: number; skipped: number }) => string;
  privateHint: string;
  errorInvalid: string;
  errorTemporary: string;
  errorGeneric: string;
  updateNote: string;
}

const MUSIC_STRINGS: Record<Locale, ImportStrings> = {
  tr: {
    title: "YouTube’dan playlist aktar",
    intro:
      "Herkese açık YouTube / YouTube Music playlist bağlantısını yapıştır, liste adı, kapağı ve tüm şarkılar Turkify’a kaydedilir. Giriş yapman gerekmez, ses dosyaları otomatik indirilmez, sonra satırdan indirirsin.",
    urlLabel: "Playlist bağlantısı (herkese açık olmalı)",
    import: "Playlisti aktar",
    importing: "Aktarılıyor…",
    imported: (p: { count: number; skipped: number }) =>
      `${p.count} parça aktarıldı.` + (p.skipped > 0 ? ` ${p.skipped} kayıt atlandı.` : ""),
    privateHint: "Gizli liste aktarılamaz. YouTube’da listeyi herkese açık yapıp bağlantıyı öyle yapıştır.",
    errorInvalid: "Geçerli bir playlist bağlantısı yapıştır.",
    errorTemporary: "Servis şu anda yanıt vermiyor. Biraz sonra tekrar dene.",
    errorGeneric: "Playlist okunamadı. Bağlantıyı kontrol edip tekrar dene.",
    updateNote: "Aynı YouTube listesini tekrar aktarırsan kopya oluşmaz, mevcut liste güncellenir.",
  },
  en: {
    title: "Import playlists from YouTube",
    intro:
      "Paste a public YouTube / YouTube Music playlist link, the name, cover and all tracks are saved to Turkify. No login needed, audio files are not downloaded automatically, download them per row later.",
    urlLabel: "Playlist link (must be public)",
    import: "Import playlist",
    importing: "Importing…",
    imported: (p: { count: number; skipped: number }) =>
      `${p.count} tracks imported.` + (p.skipped > 0 ? ` ${p.skipped} entries skipped.` : ""),
    privateHint: "Private lists cannot be imported. Make the list public on YouTube, then paste the link.",
    errorInvalid: "Paste a valid playlist link.",
    errorTemporary: "The service is not responding right now. Try again shortly.",
    errorGeneric: "The playlist could not be read. Check the link and try again.",
    updateNote: "Re-importing the same YouTube list updates it instead of duplicating.",
  },
  az: {
    title: "YouTube-dan pleylist idxal et",
    intro:
      "Hamı üçün açıq YouTube və ya YouTube Music pleylist keçidini yapışdırın; pleylistin adı, üz qabığı və bütün mahnıları Turkify-da saxlanılacaq. Hesaba daxil olmaq lazım deyil. Audio fayllar avtomatik endirilmir, onları daha sonra ayrı-ayrılıqda endirə bilərsiniz.",
    urlLabel: "Pleylist keçidi (hamı üçün açıq olmalıdır)",
    import: "Pleylisti idxal et",
    importing: "İdxal olunur…",
    imported: (p) =>
      `${p.count} mahnı idxal olundu.` + (p.skipped > 0 ? ` ${p.skipped} qeyd ötürüldü.` : ""),
    privateHint: "Məxfi pleylisti idxal etmək mümkün deyil. YouTube-da pleylisti hamı üçün açıq edin və keçidi yenidən yapışdırın.",
    errorInvalid: "Etibarlı pleylist keçidi yapışdırın.",
    errorTemporary: "Xidmət hazırda cavab vermir. Bir az sonra yenidən cəhd edin.",
    errorGeneric: "Pleylist oxunmadı. Keçidi yoxlayıb yenidən cəhd edin.",
    updateNote: "Eyni YouTube pleylistini yenidən idxal etdikdə surət yaradılmır, mövcud pleylist yenilənir.",
  },
};

const VIDEO_STRINGS: Record<Locale, ImportStrings> = {
  tr: {
    title: "Video listesi aktar",
    intro:
      "Herkese açık bir YouTube video listesi bağlantısını yapıştır; liste adı, kapağı ve tüm videolar video olarak kaydedilir. Videolar müzik sayılmaz, Videolar sayfasında görünür. Dosyalar otomatik inmez, sonra satırdan indirirsin.",
    urlLabel: "Playlist bağlantısı (herkese açık olmalı)",
    import: "Video listesini aktar",
    importing: "Aktarılıyor…",
    imported: (p: { count: number; skipped: number }) =>
      `${p.count} video aktarıldı.` + (p.skipped > 0 ? ` ${p.skipped} kayıt atlandı.` : ""),
    privateHint: "Gizli liste aktarılamaz. YouTube’da listeyi herkese açık yapıp bağlantıyı öyle yapıştır.",
    errorInvalid: "Geçerli bir playlist bağlantısı yapıştır.",
    errorTemporary: "Servis şu anda yanıt vermiyor. Biraz sonra tekrar dene.",
    errorGeneric: "Playlist okunamadı. Bağlantıyı kontrol edip tekrar dene.",
    updateNote: "Aynı YouTube listesini tekrar aktarırsan kopya oluşmaz, mevcut liste güncellenir.",
  },
  en: {
    title: "Import video playlists",
    intro:
      "Paste a public YouTube video playlist link; the name, cover and all videos are saved as videos. Videos are not treated as music and show on the Videos page. Files are not downloaded automatically, download them per row later.",
    urlLabel: "Playlist link (must be public)",
    import: "Import video list",
    importing: "Importing…",
    imported: (p: { count: number; skipped: number }) =>
      `${p.count} videos imported.` + (p.skipped > 0 ? ` ${p.skipped} entries skipped.` : ""),
    privateHint: "Private lists cannot be imported. Make the list public on YouTube, then paste the link.",
    errorInvalid: "Paste a valid playlist link.",
    errorTemporary: "The service is not responding right now. Try again shortly.",
    errorGeneric: "The playlist could not be read. Check the link and try again.",
    updateNote: "Re-importing the same YouTube list updates it instead of duplicating.",
  },
  az: {
    title: "Video pleylisti idxal et",
    intro:
      "Hamı üçün açıq YouTube video pleylist keçidini yapışdırın; pleylistin adı, üz qabığı və bütün videolar video kimi saxlanılacaq. Videolar mahnı sayılmır və Videolar səhifəsində görünür. Fayllar avtomatik endirilmir, onları daha sonra sətirdən endirə bilərsiniz.",
    urlLabel: "Pleylist keçidi (hamı üçün açıq olmalıdır)",
    import: "Video pleylistini idxal et",
    importing: "İdxal olunur…",
    imported: (p) =>
      `${p.count} video idxal olundu.` + (p.skipped > 0 ? ` ${p.skipped} qeyd ötürüldü.` : ""),
    privateHint: "Məxfi pleylisti idxal etmək mümkün deyil. YouTube-da pleylisti hamı üçün açıq edin və keçidi yenidən yapışdırın.",
    errorInvalid: "Etibarlı pleylist keçidi yapışdırın.",
    errorTemporary: "Xidmət hazırda cavab vermir. Bir az sonra yenidən cəhd edin.",
    errorGeneric: "Pleylist oxunmadı. Keçidi yoxlayıb yenidən cəhd edin.",
    updateNote: "Eyni YouTube pleylistini yenidən idxal etdikdə surət yaradılmır, mövcud pleylist yenilənir.",
  },
};

export function YoutubePlaylistImport({ onImport, podcast = false }: Props) {
  const { locale } = useI18n();
  const t = (podcast ? VIDEO_STRINGS : MUSIC_STRINGS)[locale];
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);
  const inputId = podcast ? "youtube-podcast-playlist-url" : "youtube-playlist-url";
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
    try {
      const response = await fetch("/api/youtube/playlist", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url, ...(podcast ? { podcast: true } : {}) }),
        signal: controller.signal,
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 404) throw new Error(t.privateHint);
        if (response.status === 400) throw new Error(t.errorInvalid);
        if (response.status === 503) throw new Error(t.errorTemporary);
        throw new Error(t.errorGeneric);
      }
      onImport(data.name, data.cover, data.tracks, data.id);
      setIsError(false);
      setMessage(t.imported({ count: data.tracks.length, skipped: data.skipped ?? 0 }));
    } catch (e) {
      if (controller.signal.aborted) return;
      setIsError(true);
      setMessage(e instanceof Error ? e.message : t.privateHint);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section className="flex max-w-2xl flex-col gap-3 border-t border-[#282828] pt-6">
      <h2 className="text-xl font-bold">{t.title}</h2>
      <p className="text-sm text-[#B3B3B3]">{t.intro}</p>
      <label htmlFor={inputId} className="text-sm font-medium">
        {t.urlLabel}
      </label>
      <input
        id={inputId}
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
          className={`min-h-[44px] w-fit rounded-full px-5 text-sm font-bold disabled:cursor-not-allowed disabled:opacity-40 ${
            podcast ? "bg-[#F5C518] text-black" : "bg-[#FF0000] text-white"
          }`}
        >
          {busy ? t.importing : t.import}
        </button>
      </div>
      {message && (
        <p role={isError ? "alert" : "status"} className={`text-sm ${isError ? "text-[#FFB4BC]" : "text-[#B3B3B3]"}`}>
          {message}
        </p>
      )}
      <p className="text-xs text-[#8A8A8A]">{t.privateHint}</p>
      <p className="text-xs text-[#8A8A8A]">{t.updateNote}</p>
    </section>
  );
}
