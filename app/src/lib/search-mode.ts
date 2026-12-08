/**
 * Search mode: whether the search box looks for music or for podcasts.
 *
 * The choice is remembered on the device, so the next visit opens on the
 * mode the user left off on.
 */
export type SearchMode = "music" | "podcast";

export const SEARCH_MODE_STORAGE_KEY = "turkify:search-mode:v1";
export const DEFAULT_SEARCH_MODE: SearchMode = "music";

export function parseSearchMode(value: unknown): SearchMode | null {
  return value === "music" || value === "podcast" ? value : null;
}

export function readStoredSearchMode(): SearchMode {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return DEFAULT_SEARCH_MODE;
    return parseSearchMode(window.localStorage.getItem(SEARCH_MODE_STORAGE_KEY)) ?? DEFAULT_SEARCH_MODE;
  } catch {
    return DEFAULT_SEARCH_MODE;
  }
}

export function writeStoredSearchMode(mode: SearchMode): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(SEARCH_MODE_STORAGE_KEY, mode);
    invalidateSearchSettings();
    return true;
  } catch {
    return false;
  }
}

/**
 * Which result sources are ticked. Music and podcasts each keep their own set;
 * Discover keeps a third one of its own, so its choices never follow the search
 * box's mode.
 */
export interface SearchSources {
  local: boolean;
  youtube: boolean;
  spotify: boolean;
  youtubeLink: boolean;
  instagramLink: boolean;
}

export const DEFAULT_SEARCH_SOURCES: SearchSources = { local: true, youtube: true, spotify: true, youtubeLink: false, instagramLink: false };

/** A stored source set: one per search mode, plus Discover's own. */
export type SearchSourceScope = SearchMode | "discover";

const searchSourcesKey = (scope: SearchSourceScope) => `turkify:search-sources:${scope}:v1`;

export function readStoredSearchSources(scope: SearchSourceScope): SearchSources {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return DEFAULT_SEARCH_SOURCES;
    const stored = JSON.parse(window.localStorage.getItem(searchSourcesKey(scope)) ?? "null") as Partial<SearchSources> | null;
    const pick = (key: keyof SearchSources) =>
      typeof stored?.[key] === "boolean" ? (stored[key] as boolean) : DEFAULT_SEARCH_SOURCES[key];
    return { local: pick("local"), youtube: pick("youtube"), spotify: pick("spotify"), youtubeLink: pick("youtubeLink"), instagramLink: pick("instagramLink") };
  } catch {
    return DEFAULT_SEARCH_SOURCES;
  }
}

export function writeStoredSearchSources(scope: SearchSourceScope, sources: SearchSources): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(searchSourcesKey(scope), JSON.stringify(sources));
    invalidateSearchSettings();
    return true;
  } catch {
    return false;
  }
}

/** Discover's own source set, kept apart from the music/podcast modes. */
export function readStoredDiscoverSources(): SearchSources {
  return readStoredSearchSources("discover");
}

export function writeStoredDiscoverSources(sources: SearchSources): boolean {
  return writeStoredSearchSources("discover", sources);
}

/**
 * Which of the search tab's two panes the user left off on: the search box or
 * Discover. Remembered so reopening the app lands on the same one.
 */
export type SearchTab = "search" | "discover";

export const SEARCH_TAB_STORAGE_KEY = "turkify:search-tab:v1";
export const DEFAULT_SEARCH_TAB: SearchTab = "search";

export function parseSearchTab(value: unknown): SearchTab | null {
  return value === "search" || value === "discover" ? value : null;
}

export function readStoredSearchTab(): SearchTab {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return DEFAULT_SEARCH_TAB;
    return parseSearchTab(window.localStorage.getItem(SEARCH_TAB_STORAGE_KEY)) ?? DEFAULT_SEARCH_TAB;
  } catch {
    return DEFAULT_SEARCH_TAB;
  }
}

export function writeStoredSearchTab(tab: SearchTab): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(SEARCH_TAB_STORAGE_KEY, tab);
    invalidateSearchSettings();
    return true;
  } catch {
    return false;
  }
}

/** The three remembered search choices, read together. */
export interface SearchSettings {
  mode: SearchMode;
  sources: SearchSources;
  tab: SearchTab;
}

const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
  mode: DEFAULT_SEARCH_MODE,
  sources: DEFAULT_SEARCH_SOURCES,
  tab: DEFAULT_SEARCH_TAB,
};

/**
 * Reads the stored search settings in a single pass: the mode decides which
 * source set is loaded, so the three values never disagree. On the server
 * (no `window`) this returns the defaults, which keeps the first render stable.
 */
export function readStoredSearchSettings(): SearchSettings {
  const mode = readStoredSearchMode();
  return { mode, sources: readStoredSearchSources(mode), tab: readStoredSearchTab() };
}

const SEARCH_SETTINGS_EVENT = "turkify:search-settings";

let cachedSearchSettings: SearchSettings | null = null;

/** Drops the cached snapshot and tells subscribers the stored values changed. */
function invalidateSearchSettings(): void {
  cachedSearchSettings = null;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SEARCH_SETTINGS_EVENT));
}

/**
 * `useSyncExternalStore` glue. The server snapshot is the default, so the first
 * paint is stable; the client snapshot is read once and cached, so the stored
 * values are applied in a single pass instead of a post-mount effect. Writes
 * and other tabs notify subscribers.
 */
export function subscribeSearchSettings(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  // A write in another tab arrives as a `storage` event; drop the cached
  // snapshot first, or `getSearchSettingsSnapshot` would hand back the same
  // object and React would skip the re-render.
  const onStorage = () => {
    cachedSearchSettings = null;
    onStoreChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(SEARCH_SETTINGS_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(SEARCH_SETTINGS_EVENT, onStoreChange);
  };
}

export function getSearchSettingsSnapshot(): SearchSettings {
  return (cachedSearchSettings ??= readStoredSearchSettings());
}

export function getSearchSettingsServerSnapshot(): SearchSettings {
  return DEFAULT_SEARCH_SETTINGS;
}
