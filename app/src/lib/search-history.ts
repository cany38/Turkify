export const SEARCH_HISTORY_STORAGE_KEY = "turkify:search-history:v1";
export const DISMISSED_SEARCHES_STORAGE_KEY = "turkify:search-history-dismissed:v1";

export type SearchSuggestionItem = {
  value: string;
  fromHistory: boolean;
};

type SearchHistoryUpdate = {
  history: string[];
  dismissed: string[];
};

function normalized(value: string, locale: string) {
  return value.normalize("NFKC").toLocaleLowerCase(locale);
}

/** Folds Turkish letters and diacritics so ASCII searches match local history. */
function foldSearch(value: string, locale: string) {
  return normalized(value, locale)
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFKC");
}

function cleanEntries(value: unknown, locale: string) {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length < 2 || trimmed.length > 200) continue;
    const key = normalized(trimmed, locale);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(trimmed);
  }
  return entries;
}

function parseEntries(raw: string | null, locale: string) {
  try {
    return cleanEntries(JSON.parse(raw ?? "[]"), locale);
  } catch {
    return [];
  }
}

export function parseSearchHistory(raw: string | null, locale: string) {
  return parseEntries(raw, locale);
}

export function parseDismissedSearches(raw: string | null, locale: string) {
  return parseEntries(raw, locale);
}

export function addSearchHistoryEntry(
  history: string[],
  dismissed: string[],
  value: string,
  locale: string,
): SearchHistoryUpdate {
  const trimmed = value.trim();
  if (trimmed.length < 2 || trimmed.length > 200) return { history, dismissed };
  const key = normalized(trimmed, locale);
  return {
    history: [trimmed, ...history.filter((item) => normalized(item, locale) !== key)],
    dismissed: dismissed.filter((item) => normalized(item, locale) !== key),
  };
}

export function removeSearchHistoryEntry(
  history: string[],
  dismissed: string[],
  value: string,
  locale: string,
): SearchHistoryUpdate {
  const key = normalized(value, locale);
  return {
    history: history.filter((item) => normalized(item, locale) !== key),
    dismissed: [value, ...dismissed.filter((item) => normalized(item, locale) !== key)],
  };
}

export function buildSearchSuggestionItems(
  history: string[],
  providerSuggestions: string[],
  dismissed: string[],
  query: string,
  locale: string,
  limit = 10,
): SearchSuggestionItem[] {
  const foldedQuery = foldSearch(query.trim(), locale);
  const dismissedKeys = new Set(cleanEntries(dismissed, locale).map((item) => normalized(item, locale)));
  const seen = new Set<string>();
  const result: SearchSuggestionItem[] = [];

  const append = (value: string, fromHistory: boolean) => {
    const key = normalized(value, locale);
    if (dismissedKeys.has(key) || seen.has(key) || result.length >= limit) return;
    seen.add(key);
    result.push({ value, fromHistory });
  };

  const cleanHistory = cleanEntries(history, locale);
  if (!foldedQuery) {
    for (const item of cleanHistory) append(item, true);
    return result;
  }

  for (const item of cleanHistory) {
    if (foldSearch(item, locale).startsWith(foldedQuery)) append(item, true);
  }
  for (const item of cleanHistory) {
    if (foldSearch(item, locale).includes(foldedQuery)) append(item, true);
  }
  // Provider suggestions already match or spell-correct the typed query, so keep them.
  for (const item of cleanEntries(providerSuggestions, locale)) append(item, false);
  return result;
}
