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
    return true;
  } catch {
    return false;
  }
}

/** Which result sources are ticked. Music and videos each keep their own. */
export interface SearchSources {
  local: boolean;
  youtube: boolean;
  spotify: boolean;
  youtubeLink: boolean;
}

export const DEFAULT_SEARCH_SOURCES: SearchSources = { local: true, youtube: true, spotify: true, youtubeLink: false };

const searchSourcesKey = (mode: SearchMode) => `turkify:search-sources:${mode}:v1`;

export function readStoredSearchSources(mode: SearchMode): SearchSources {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return DEFAULT_SEARCH_SOURCES;
    const stored = JSON.parse(window.localStorage.getItem(searchSourcesKey(mode)) ?? "null") as Partial<SearchSources> | null;
    const pick = (key: keyof SearchSources) =>
      typeof stored?.[key] === "boolean" ? (stored[key] as boolean) : DEFAULT_SEARCH_SOURCES[key];
    return { local: pick("local"), youtube: pick("youtube"), spotify: pick("spotify"), youtubeLink: pick("youtubeLink") };
  } catch {
    return DEFAULT_SEARCH_SOURCES;
  }
}

export function writeStoredSearchSources(mode: SearchMode, sources: SearchSources): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(searchSourcesKey(mode), JSON.stringify(sources));
    return true;
  } catch {
    return false;
  }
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
    return true;
  } catch {
    return false;
  }
}
