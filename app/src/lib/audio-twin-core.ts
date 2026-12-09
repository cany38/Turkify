export interface TwinArtistInput {
  name: string;
  playCount: number;
  totalSeconds: number;
}

export interface TwinListener {
  userName: string;
  listenCount: number;
}

export interface TwinCandidateScore {
  shared: string[];
  directMatches: number;
  listenCount: number;
}

export interface TwinPeakWindow {
  start: number;
  end: number;
}

export interface TwinGift {
  trackName: string;
  artistName: string;
  releaseName: string;
  caaReleaseMbid?: string;
}

export interface TwinCityItem {
  city: string;
  country: string;
  region: string;
  listeners: number;
}

export interface TwinCityArtistStats {
  monthlyListeners: number;
  cities: TwinCityItem[];
}

export interface TwinSharedCity {
  city: string;
  country: string;
  region: string;
  artistCount: number;
}

export function normalizeTwin(value: string): string {
  return value.normalize("NFKD").toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry))
    : [];
}

function fields(value: unknown, key: string): Record<string, unknown>[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return records((value as Record<string, unknown>)[key]);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

export function ownedTwinKey(trackName: string, artistName: string): string {
  return `${normalizeTwin(trackName)}|${normalizeTwin(artistName)}`;
}

export function selectTwinArtists(artists: TwinArtistInput[]): TwinArtistInput[] {
  const selected: TwinArtistInput[] = [];
  const seen = new Set<string>();
  for (const artist of artists.slice(0, 2)) {
    if (seen.has(normalizeTwin(artist.name))) continue;
    seen.add(normalizeTwin(artist.name));
    selected.push(artist);
  }
  const niche = artists.slice(2).sort((a, b) => a.playCount - b.playCount || a.totalSeconds - b.totalSeconds);
  for (const artist of niche) {
    if (selected.length >= 4) break;
    if (seen.has(normalizeTwin(artist.name))) continue;
    seen.add(normalizeTwin(artist.name));
    selected.push(artist);
  }
  return selected;
}

export function listenersFrom(payload: unknown): TwinListener[] {
  return fields(payload, "listeners").flatMap((entry) => {
    const userName = text(entry.user_name);
    const listenCount = count(entry.listen_count);
    if (!userName || [...userName].length > 80 || listenCount <= 0 || listenCount > 50_000) return [];
    return [{ userName, listenCount }];
  });
}

export function sharedTwinArtists(wrapped: TwinArtistInput[], payload: unknown): string[] {
  const twin = new Set(fields(payload, "artists").map((entry) => normalizeTwin(text(entry.artist_name))));
  return wrapped.filter((artist) => twin.has(normalizeTwin(artist.name))).map((artist) => artist.name);
}

export function betterTwinCandidate(candidate: TwinCandidateScore, current: TwinCandidateScore): boolean {
  return candidate.shared.length > current.shared.length
    || (candidate.shared.length === current.shared.length
      && (candidate.directMatches > current.directMatches
        || (candidate.directMatches === current.directMatches && candidate.listenCount < current.listenCount)));
}

export function twinPeakWindow(payload: unknown): TwinPeakWindow | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const activity = (payload as Record<string, unknown>).daily_activity;
  if (typeof activity !== "object" || activity === null || Array.isArray(activity)) return null;
  const hours = Array.from({ length: 24 }, () => 0);
  let found = false;
  for (const entries of Object.values(activity as Record<string, unknown>)) {
    for (const entry of records(entries)) {
      const hour = count(entry.hour);
      const listens = count(entry.listen_count);
      if (hour >= 24) continue;
      hours[hour] += listens;
      found ||= listens > 0;
    }
  }
  if (!found) return null;
  let start = 0;
  let best = 0;
  for (let index = 0; index < 24; index += 1) {
    const total = hours[index] + hours[(index + 1) % 24] + hours[(index + 2) % 24];
    if (total > best) {
      best = total;
      start = index;
    }
  }
  return { start, end: (start + 3) % 24 };
}

export function chooseTwinGift(payload: unknown, owned: ReadonlySet<string>): TwinGift | null {
  const seen = new Set<string>();
  for (const entry of fields(payload, "recordings")) {
    const trackName = text(entry.track_name);
    const artistName = text(entry.artist_name);
    if (!trackName || !artistName) continue;
    const key = ownedTwinKey(trackName, artistName);
    if (owned.has(key) || seen.has(key)) continue;
    seen.add(key);
    const caaReleaseMbid = text(entry.caa_release_mbid);
    return {
      trackName,
      artistName,
      releaseName: text(entry.release_name),
      ...(caaReleaseMbid ? { caaReleaseMbid } : {}),
    };
  }
  return null;
}

export function chooseTwinCity(artists: TwinCityArtistStats[]): TwinSharedCity | null {
  const cities = new Map<string, TwinSharedCity & { density: number }>();
  for (const artist of artists) {
    if (artist.monthlyListeners <= 0) continue;
    for (const item of artist.cities) {
      if (!item.city.trim() || !item.country.trim()) continue;
      const key = `${normalizeTwin(item.city)}|${normalizeTwin(item.country)}`;
      const density = item.listeners / artist.monthlyListeners;
      const current = cities.get(key);
      if (current) {
        current.density += density;
        current.artistCount += 1;
      } else {
        cities.set(key, { city: item.city, country: item.country, region: item.region, artistCount: 1, density });
      }
    }
  }
  let best: (TwinSharedCity & { density: number; score: number }) | null = null;
  for (const city of cities.values()) {
    const score = city.density * (1 + 0.25 * (city.artistCount - 1));
    if (!best || score > best.score) best = { ...city, score };
  }
  return best ? { city: best.city, country: best.country, region: best.region, artistCount: best.artistCount } : null;
}
