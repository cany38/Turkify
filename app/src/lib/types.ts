interface BaseTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Duration (seconds). 0 when unknown. */
  duration: number;
  /** Local path like /covers/... or a remote cover URL */
  cover: string;
  /** Local fallback when the primary cover fails to load. */
  fallbackCover?: string;
}

export type TrackSource = "library" | "local" | "spotify" | "youtube";

/** Spotify search hit: external catalog record, not directly playable. */
export interface SpotifyTrack extends BaseTrack {
  source: "spotify";
  /** Spotify web URL */
  externalUrl: string;
  /** 30s preview URL (when present) */
  previewUrl: string | null;
}

/** YouTube search hit: external catalog record, not directly playable. */
export interface YoutubeTrack extends BaseTrack {
  source: "youtube";
  /** YouTube video ID */
  videoId: string;
  /** YouTube watch URL */
  externalUrl: string;
}

export type ExternalTrack = SpotifyTrack | YoutubeTrack;

export type SearchSource = "local" | "spotify" | "youtube" | "mixed";

export interface SearchApiResponse {
  source: SearchSource;
  query: string;
  results: ExternalTrack[];
  /** Provider-level error messages on partial failure */
  errors?: string[];
  /** Spotify key missing or rejected; the UI shows the key entry panel */
  needsSpotifyKeys?: boolean;
  needsYoutubeKey?: boolean;
  /** YouTube daily quota spent (429); a short warning replaces the raw error text */
  youtubeQuotaExceeded?: boolean;
  /** Offset for the next Spotify page; undefined once Spotify is exhausted. */
  nextSpotifyOffset?: number;
  /** Page token YouTube gave; undefined on the last page. */
  nextYoutubePageToken?: string;
}

/** Spotify API keys stored in the browser (for external search). */
export interface SpotifyKeys {
  clientId: string;
  clientSecret: string;
}

export interface ImportedPlaylistTrack extends BaseTrack {
  /** Source service; missing on old records, read as spotify. */
  source: "spotify" | "youtube";
  spotifyId?: string;
  spotifyUrl?: string;
  youtubeId?: string;
  youtubeUrl?: string;
  localTrackId?: string;
}

/** YouTube Data API v3 key; browser storage only. */
export interface YoutubeKey {
  apiKey: string;
}

/** Local library record: a full track under `public/audio`. */
export interface LibraryTrack extends BaseTrack {
  source: "library";
  /** Root-relative full track URL (e.g. `/audio/ben-boyleyim.mp3`). */
  url: string;
}

/** A file the user uploaded for the session. */
export interface LocalTrack extends BaseTrack {
  source: "local";
  /** Session object URL (local tracks only). Never persisted. */
  objectUrl?: string;
  /** Name of the uploaded file (local only). */
  fileName?: string;
  /** Cover image file name inside the music folder (native only). */
  coverFile?: string;
  /** Local file size in bytes; for average bitrate math. */
  fileSize?: number;
  /**
   * Which service the track was downloaded from. Undefined on files the
   * user uploaded themselves; the badge only shows when this is set.
   */
  origin?: "spotify" | "youtube";
  /** The external catalog record that started the download; for local playback mapping. */
  externalId?: string;
}

export type Track = LibraryTrack | LocalTrack;

export interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
  importedTracks?: ImportedPlaylistTrack[];
  spotifyId?: string;
  youtubeId?: string;
  createdAt: number;
  /** Playlist cover: data URL of the user's chosen image. Default look when missing. */
  cover?: string;
}

export interface LibraryState {
  likedIds: string[];
  playlists: Playlist[];
  /** Permanent ids of tracks the user removed from the app catalog. */
  removedTrackIds: string[];
  /**
   * Stored copy of undownloaded search hits so they can play in the
   * Liked/list views (matched by id).
   */
  externalTracks: ExternalTrack[];
}

export type RepeatMode = "off" | "context" | "one";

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
