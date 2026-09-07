export type TrackSource = "library" | "local";

interface BaseTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Süre (saniye). Bilinmiyorsa 0. */
  duration: number;
  /** /covers/... gibi lokal yol */
  cover: string;
}

/** Yerel kütüphane kaydı: `public/audio` altındaki tam parça. */
export interface LibraryTrack extends BaseTrack {
  source: "library";
  /** Kök-göreli tam parça URL'i (örn. `/audio/ben-boyleyim.mp3`). */
  url: string;
}

/** Kullanıcının oturumluk yüklediği dosya. */
export interface LocalTrack extends BaseTrack {
  source: "local";
  /** Session'luk object URL (yalnızca local track'ler). Persist edilmez. */
  objectUrl?: string;
  /** Yüklenen dosyanın adı (yalnızca local). */
  fileName?: string;
}

export type Track = LibraryTrack | LocalTrack;

export interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: number;
}

export interface LibraryState {
  likedIds: string[];
  playlists: Playlist[];
}

export type MainView = "home" | "search" | "library" | "liked" | "playlist" | "settings";

export interface CreatePlaylistResult {
  ok: boolean;
  message: string;
  playlist?: Playlist;
}

export interface PlaylistMutationResult {
  ok: boolean;
  message: string;
}
