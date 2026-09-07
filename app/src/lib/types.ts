export type TrackSource = "demo" | "local";

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Süre (saniye). Bilinmiyorsa 0. */
  duration: number;
  /** /covers/... gibi lokal yol */
  cover: string;
  source: TrackSource;
  /** Gerçek önizleme URL'i (varsa, en fazla 30 sn). Uydurulmaz. */
  previewUrl?: string;
  /** Session'luk object URL (yalnızca local track'ler). Persist edilmez. */
  objectUrl?: string;
  /** Yüklenen dosyanın adı (yalnızca local). */
  fileName?: string;
}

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

export type MainView = "home" | "search" | "library" | "liked" | "playlist";

export interface CreatePlaylistResult {
  ok: boolean;
  message: string;
  playlist?: Playlist;
}

export interface PlaylistMutationResult {
  ok: boolean;
  message: string;
}
