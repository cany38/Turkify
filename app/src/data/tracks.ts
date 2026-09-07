import type { Track } from "../lib/types";
import { localeTag } from "../lib/i18n";
import type { Locale } from "../lib/i18n";

/**
 * Kullanıcının kendi yerel müzik dosyaları (`public/audio` altında).
 * Ses dosyaları `.gitignore` ile repo dışında tutulur; bu dosya yalnızca
 * üstveriyi (başlık/sanatçı/albüm/süre/kapak) ve kök-göreli `url`'yi tutar.
 * Hepsi tam parça olarak çalınabilir. Kapaklar lokal geometrik SVG'lerdir.
 */
export const LIBRARY_TRACKS: Track[] = [
  {
    id: "ben-boyleyim",
    title: "Ben Böyleyim",
    artist: "Ayten Alpman",
    album: "Türkçe Klasikler",
    duration: 202,
    cover: "/covers/demo-01.svg",
    source: "library",
    url: "/audio/ben-boyleyim.mp3",
  },
  {
    id: "bu-partide-yalnizsin",
    title: "Bu Partide Yalnızsın (Orkestral)",
    artist: "lin pesto",
    album: "Orkestral Yorumlar",
    duration: 280,
    cover: "/covers/demo-02.svg",
    source: "library",
    url: "/audio/bu-partide-yalnizsin.mp3",
  },
  {
    id: "rondo-alla-turca",
    title: "Rondo Alla Turca",
    artist: "Mozart",
    album: "Türk Marşı",
    duration: 243,
    cover: "/covers/demo-03.svg",
    source: "library",
    url: "/audio/rondo-alla-turca.mp3",
  },
  {
    id: "clair-de-lune",
    title: "Clair de Lune",
    artist: "Debussy",
    album: "Suite bergamasque",
    duration: 314,
    cover: "/covers/demo-04.svg",
    source: "library",
    url: "/audio/clair-de-lune.mp3",
  },
  {
    id: "vivaldi-winter",
    title: "Winter",
    artist: "Vivaldi",
    album: "The Four Seasons",
    duration: 240,
    cover: "/covers/demo-05.svg",
    source: "library",
    url: "/audio/vivaldi-winter.mp3",
  },
  {
    id: "aria-math",
    title: "Aria Math",
    artist: "C418",
    album: "Minecraft Volume Beta",
    duration: 173,
    cover: "/covers/demo-06.svg",
    source: "library",
    url: "/audio/aria-math.mp3",
  },
  {
    id: "megalovania-piano",
    title: "MEGALOVANIA (Piyano)",
    artist: "Undertale OST",
    album: "Piyano Yorumlar",
    duration: 247,
    cover: "/covers/demo-07.svg",
    source: "library",
    url: "/audio/megalovania-piano.mp3",
  },
  {
    id: "can-you-feel-my-heart",
    title: "Can You Feel My Heart",
    artist: "Bring Me The Horizon",
    album: "Sempiternal",
    duration: 228,
    cover: "/covers/demo-08.svg",
    source: "library",
    url: "/audio/can-you-feel-my-heart.mp3",
  },
  {
    id: "winner-takes-it-all-piano",
    title: "The Winner Takes It All (Piyano)",
    artist: "ABBA",
    album: "Piyano Yorumlar",
    duration: 356,
    cover: "/covers/demo-09.svg",
    source: "library",
    url: "/audio/winner-takes-it-all-piano.mp3",
  },
  {
    id: "exit-music-orchestra",
    title: "Exit Music (For a Film)",
    artist: "Radiohead",
    album: "Orkestral Yorumlar",
    duration: 295,
    cover: "/covers/demo-10.svg",
    source: "library",
    url: "/audio/exit-music-orchestra.mp3",
  },
];

/** Türkçe uyumlu küçük harf (İ/I/ı/i, Ş/ş, Ğ/ğ, Ü/ü, Ö/ö, Ç/ç). */
export function toTurkishLower(value: string): string {
  return value.toLocaleLowerCase("tr-TR");
}

/** Dile duyarlı küçük harf; arama normalizasyonu aktif dile göre çalışır. */
export function toLocaleLower(value: string, locale: Locale): string {
  return value.toLocaleLowerCase(localeTag(locale));
}

export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "--:--";
  const s = Math.floor(totalSeconds);
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return `${m}:${rest.toString().padStart(2, "0")}`;
}
