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
  /**
   * A podcast: found through the Podcast source or downloaded as one. Rows
   * wear the yellow microphone badge and stay out of the song lists.
   */
  podcast?: boolean;
  /** The external catalog record that started the download; for local playback mapping. */
  externalId?: string;
}

export type TrackSource = "library" | "local" | "spotify" | "youtube" | "instagram" | "podcast";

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

export type ExternalTrack = SpotifyTrack | YoutubeTrack | InstagramTrack;

/** Instagram reel/post resolved through the local yt-dlp route. */
export interface InstagramTrack extends BaseTrack {
  source: "instagram";
  /** Canonical public Instagram shortcode. */
  shortcode: string;
  /** Canonical public Instagram page URL. */
  externalUrl: string;
}

export type SearchSource = "local" | "spotify" | "youtube" | "podcast" | "mixed";

export interface SearchApiResponse {
  source: SearchSource;
  query: string;
  results: ExternalTrack[];
  /** Provider-level error messages on partial failure */
  errors?: string[];
  needsYoutubeKey?: boolean;
  /** The keyless road failed and the stored backup key answered instead. */
  usedBackupKey?: boolean;
  /** YouTube daily quota spent (403/quotaExceeded); a short warning replaces the raw error text */
  youtubeQuotaExceeded?: boolean;
  /** Offset for the next Spotify page; undefined once Spotify is exhausted. */
  nextSpotifyOffset?: number;
  /** Page token YouTube gave; undefined on the last page. */
  nextYoutubePageToken?: string;
}

export interface ImportedPlaylistTrack extends BaseTrack {
  /** Source service; missing on old records, read as spotify. */
  source: "spotify" | "youtube" | "instagram";
  spotifyId?: string;
  spotifyUrl?: string;
  youtubeId?: string;
  youtubeUrl?: string;
  localTrackId?: string;
  /** A podcast added to the list: the row wears the yellow badge. */
  podcast?: boolean;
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
  /** Names this track had before codec or transfer renames. */
  previousFileNames?: string[];
  /** Stable library ids from before a transfer remapped the track. */
  previousLibraryIds?: string[];
  /** Cover image file name inside the music folder (native only). */
  coverFile?: string;
  /** Local file size in bytes; for average bitrate math. */
  fileSize?: number;
  /**
   * Which service the track was downloaded from. Undefined on files the
   * user uploaded themselves; the badge only shows when this is set.
   */
  origin?: "spotify" | "youtube" | "instagram";
  /** Video height in pixels of a downloaded video podcast; absent for audio-only. */
  videoHeight?: number;
  /** The file itself carries a picture (a video the user added, or a video podcast). */
  hasVideo?: boolean;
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
  /**
   * Set when the user intentionally emptied the library. It lets another tab
   * tell a real clear from a fresh tab's empty write.
   */
  clearedAt?: number;
}

export type RepeatMode = "off" | "context" | "one";

export type MainView = "home" | "search" | "library" | "podcasts" | "liked" | "playlist" | "settings";

export interface CreatePlaylistResult {
  ok: boolean;
  message: string;
  playlist?: Playlist;
}

export interface PlaylistMutationResult {
  ok: boolean;
  message: string;
}
