/** Which provider a route warning belongs to, when the text names one. */
export type SearchWarningProvider = "spotify" | "youtube";

function warningProvider(value: string): SearchWarningProvider | null {
  if (/spotify/i.test(value)) return "spotify";
  if (/youtube|anahtar/i.test(value)) return "youtube";
  return null;
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

/**
 * Merge a page's provider warnings into the ones already shown.
 *
 * A page only reports the providers it actually queried. When it carries a
 * fresh warning for a provider, that replaces the provider's older line;
 * otherwise the older line stays, so a warning from an earlier page is not
 * lost just because the next page failed somewhere else.
 */
export function mergeProviderWarnings(previous: string[], incoming: string[]): string[] {
  const previousByProvider: Record<SearchWarningProvider | "other", string[]> = {
    spotify: [],
    youtube: [],
    other: [],
  };
  const incomingByProvider: Record<SearchWarningProvider | "other", string[]> = {
    spotify: [],
    youtube: [],
    other: [],
  };
  for (const warning of previous) previousByProvider[warningProvider(warning) ?? "other"].push(warning);
  for (const warning of incoming) incomingByProvider[warningProvider(warning) ?? "other"].push(warning);

  return unique([
    ...(incomingByProvider.spotify.length > 0 ? incomingByProvider.spotify : previousByProvider.spotify),
    ...(incomingByProvider.youtube.length > 0 ? incomingByProvider.youtube : previousByProvider.youtube),
    ...previousByProvider.other,
    ...incomingByProvider.other,
  ]);
}