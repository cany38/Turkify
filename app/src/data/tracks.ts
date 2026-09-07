import type { Track } from "../lib/types";

/**
 * Kurgusal demo kayıtlar. Hepsi `source: "demo"` ve çalınabilir
 * gerçek bir ses URL'i yok (previewUrl uydurulmuyor).
 * Kapaklar lokal geometrik SVG'lerdir.
 */
export const DEMO_TRACKS: Track[] = [
  {
    id: "demo-01",
    title: "Gece Işıkları",
    artist: "Işıl Aydın",
    album: "Şehir Işıkları",
    duration: 214,
    cover: "/covers/demo-01.svg",
    source: "demo",
  },
  {
    id: "demo-02",
    title: "Boğaz Esintisi",
    artist: "Deniz Çelik",
    album: "İstanbul Sabahı",
    duration: 186,
    cover: "/covers/demo-02.svg",
    source: "demo",
  },
  {
    id: "demo-03",
    title: "Çöl Güneşi",
    artist: "Güneş Işık",
    album: "Sarı Ufuklar",
    duration: 243,
    cover: "/covers/demo-03.svg",
    source: "demo",
  },
  {
    id: "demo-04",
    title: "Kar Tanesi",
    artist: "Ilgın Su",
    album: "Kış Masalı",
    duration: 198,
    cover: "/covers/demo-04.svg",
    source: "demo",
  },
  {
    id: "demo-05",
    title: "Ihlamur Kokusu",
    artist: "Irmak Derin",
    album: "Yaz Akşamı",
    duration: 227,
    cover: "/covers/demo-01.svg",
    source: "demo",
  },
  {
    id: "demo-06",
    title: "Şimşek Dansı",
    artist: "Sarp Işın",
    album: "Fırtına Öncesi",
    duration: 175,
    cover: "/covers/demo-02.svg",
    source: "demo",
  },
  {
    id: "demo-07",
    title: "Gölge Oyunu",
    artist: "Öykü Işıklar",
    album: "Perde Arkası",
    duration: 205,
    cover: "/covers/demo-03.svg",
    source: "demo",
  },
  {
    id: "demo-08",
    title: "Çağlayan",
    artist: "Çınar Irmak",
    album: "Su Sesi",
    duration: 231,
    cover: "/covers/demo-04.svg",
    source: "demo",
  },
  {
    id: "demo-09",
    title: "Sisli Sabah",
    artist: "İlker Güneş",
    album: "Gri Gökyüzü",
    duration: 192,
    cover: "/covers/demo-01.svg",
    source: "demo",
  },
  {
    id: "demo-10",
    title: "Üsküdar Gecesi",
    artist: "Selin Işıtan",
    album: "Martı Çığlığı",
    duration: 218,
    cover: "/covers/demo-02.svg",
    source: "demo",
  },
];

/** Türkçe uyumlu küçük harf (İ/I/ı/i, Ş/ş, Ğ/ğ, Ü/ü, Ö/ö, Ç/ç). */
export function toTurkishLower(value: string): string {
  return value.toLocaleLowerCase("tr-TR");
}

export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "--:--";
  const s = Math.floor(totalSeconds);
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return `${m}:${rest.toString().padStart(2, "0")}`;
}
