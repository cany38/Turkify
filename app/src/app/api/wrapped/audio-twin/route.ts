import {
  betterTwinCandidate,
  chooseTwinCity,
  chooseTwinGift,
  listenersFrom,
  normalizeTwin,
  selectTwinArtists,
  sharedTwinArtists,
  twinPeakWindow,
  type TwinArtistInput,
  type TwinCandidateScore,
  type TwinCityArtistStats,
} from "../../../../lib/audio-twin-core";
import { spotifyArtistCityStats } from "../../../../lib/spotify-web";

export const dynamic = "force-dynamic";

const USER_AGENT = "Turkify/1.6.5 (https://github.com/cany38/Turkify)";
const MB_WAIT_MS = 1100;

interface TwinRequest {
  year: number;
  artists: TwinArtistInput[];
  owned: Set<string>;
  userPeakHour: number | null;
}

interface Candidate {
  userName: string;
  directMatches: number;
  listenCount: number;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const unavailable = () => Response.json({ available: false });

function number(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000_000_000) return null;
  return Math.round(value);
}

function parseInput(value: unknown): TwinRequest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const year = number(body.year);
  if (year === null || year < 2000 || year > 2100 || !Array.isArray(body.topArtists)) return null;
  if (body.topArtists.length === 0 || body.topArtists.length > 15) return null;
  const artists: TwinArtistInput[] = [];
  for (const entry of body.topArtists) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name || [...name].length > 160) return null;
    artists.push({
      name,
      playCount: number(record.playCount) ?? 0,
      totalSeconds: number(record.totalSeconds) ?? 0,
    });
  }
  const owned = new Set<string>();
  const keys = Array.isArray(body.ownedTrackKeys) ? body.ownedTrackKeys.slice(0, 5000) : [];
  for (const key of keys) {
    if (typeof key !== "string" || !key.trim() || [...key].length > 400) continue;
    owned.add(key.trim());
    owned.add(normalizeTwin(key));
  }
  const peak = number(body.userPeakHour);
  return { year, artists, owned, userPeakHour: peak !== null && peak < 24 ? peak : null };
}

async function getJson(url: string): Promise<{ status: number; value: unknown } | null> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !["musicbrainz.org", "api.listenbrainz.org"].includes(parsed.hostname)) return null;
  try {
    const response = await fetch(parsed, {
      headers: { "User-Agent": USER_AGENT },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 204) return { status: 204, value: null };
    return { status: response.status, value: await response.json().catch(() => null) };
  } catch {
    return null;
  }
}

async function listenBrainz(path: string): Promise<unknown> {
  return (await getJson(`https://api.listenbrainz.org/1/${path}`))?.value ?? null;
}

async function musicBrainzId(artist: string): Promise<string | null> {
  const wanted = normalizeTwin(artist);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await wait(MB_WAIT_MS);
    const url = new URL("https://musicbrainz.org/ws/2/artist/");
    url.searchParams.set("query", `artist:"${artist}"`);
    url.searchParams.set("fmt", "json");
    url.searchParams.set("limit", "3");
    const reply = await getJson(url.toString());
    if (!reply) return null;
    if (reply.status === 503 && attempt === 0) continue;
    if (reply.status !== 200 || typeof reply.value !== "object" || reply.value === null) return null;
    const artists = (reply.value as Record<string, unknown>).artists;
    if (!Array.isArray(artists)) return null;
    for (const entry of artists) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (normalizeTwin(typeof record.name === "string" ? record.name : "") !== wanted) continue;
      if (typeof record.id === "string" && record.id.length === 36) return record.id;
    }
    return null;
  }
  return null;
}

function cityStats(value: unknown): TwinCityArtistStats | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const stats = value as Record<string, unknown>;
  const monthlyListeners = number(stats.monthlyListeners);
  if (monthlyListeners === null) return null;
  const top = stats.topCities;
  const items = typeof top === "object" && top !== null && !Array.isArray(top)
    ? (top as Record<string, unknown>).items
    : null;
  const cities = Array.isArray(items) ? items.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const item = entry as Record<string, unknown>;
    return [{
      city: typeof item.city === "string" ? item.city : "",
      country: typeof item.country === "string" ? item.country : "",
      region: typeof item.region === "string" ? item.region : "",
      listeners: number(item.numberOfListeners) ?? 0,
    }];
  }) : [];
  return { monthlyListeners, cities };
}

export async function POST(request: Request) {
  let raw: unknown;
  try {
    const text = await request.text();
    if (text.length > 1_000_000) return Response.json({ error: "İstek çok büyük." }, { status: 413 });
    raw = JSON.parse(text);
  } catch {
    return Response.json({ error: "Geçersiz istek." }, { status: 400 });
  }
  const input = parseInput(raw);
  if (!input) return Response.json({ error: "Geçersiz Audio Twin isteği." }, { status: 400 });

  const selected = selectTwinArtists(input.artists);
  const resolved: Array<{ artist: TwinArtistInput; mbid: string }> = [];
  for (let index = 0; index < selected.length; index += 1) {
    if (index > 0) await wait(MB_WAIT_MS);
    const artist = selected[index];
    const mbid = await musicBrainzId(artist.name);
    if (mbid) resolved.push({ artist, mbid });
  }
  if (resolved.length === 0) return unavailable();

  const candidates = new Map<string, Candidate>();
  for (const { mbid } of resolved) {
    let payload = await listenBrainz(`stats/artist/${mbid}/listeners?range=year`);
    if (listenersFrom(payload).length === 0) {
      payload = await listenBrainz(`stats/artist/${mbid}/listeners?range=all_time`);
    }
    for (const listener of listenersFrom(payload)) {
      const key = listener.userName.toLocaleLowerCase();
      const current = candidates.get(key);
      candidates.set(key, {
        userName: current?.userName ?? listener.userName,
        directMatches: (current?.directMatches ?? 0) + 1,
        listenCount: Math.max(current?.listenCount ?? 0, listener.listenCount),
      });
    }
  }
  const all = [...candidates.values()].sort((a, b) => b.directMatches - a.directMatches || a.listenCount - b.listenCount);
  const direct = all.filter((candidate) => candidate.directMatches >= 2);
  const pool = (direct.length > 0 ? direct : all).slice(0, 8);
  let best: (TwinCandidateScore & { userName: string }) | null = null;
  for (const candidate of pool) {
    const user = encodeURIComponent(candidate.userName);
    const shared = sharedTwinArtists(
      input.artists,
      await listenBrainz(`stats/user/${user}/artists?range=year&count=50`),
    );
    if (shared.length === 0) continue;
    const score = { shared, directMatches: candidate.directMatches, listenCount: candidate.listenCount, userName: candidate.userName };
    if (!best || betterTwinCandidate(score, best)) best = score;
  }
  if (!best) return unavailable();

  const user = encodeURIComponent(best.userName);
  const peakHours = twinPeakWindow(await listenBrainz(`stats/user/${user}/daily-activity?range=year`));
  const gift = chooseTwinGift(
    await listenBrainz(`stats/user/${user}/recordings?range=year&count=25`),
    input.owned,
  );
  const cityArtists: TwinCityArtistStats[] = [];
  for (const artist of best.shared) {
    try {
      const stats = cityStats(await spotifyArtistCityStats(artist));
      if (stats) cityArtists.push(stats);
    } catch {
      // City is optional; a Spotify failure never hides a real ListenBrainz twin.
    }
  }
  return Response.json({
    available: true,
    year: input.year,
    sharedArtists: best.shared,
    city: chooseTwinCity(cityArtists),
    peakHours,
    userPeakHour: input.userPeakHour,
    gift,
  });
}
