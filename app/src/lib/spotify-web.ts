import type { SpotifyTrack } from "./types";

/**
 * Spotify search without the Web API: the anonymous session and GraphQL
 * ("pathfinder") queries the open.spotify.com web player itself uses.
 *
 * Since March 2026 the Web API answers every call from an app whose owner has
 * no Premium with 403, so Turkify keeps no Spotify keys at all. The web
 * player needs none: an embed page hands out an anonymous token, and each
 * query is named by a hash that sits in the player's own JS files.
 *
 * Hashes change when Spotify ships a new web player; a rejected hash (412) is
 * looked up again once. Failures throw `SpotifyWebError` with a readable
 * message; nothing falls back to another source.
 *
 * Server side only.
 */

const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const HOME_URL = "https://open.spotify.com/";
const CHUNK_BASE_URL = "https://open.spotifycdn.com/cdn/build/web-player/";
const PATHFINDER_URL = "https://api-partner.spotify.com/pathfinder/v2/query";
// Any public embed page carries the anonymous token; a long-lived classic keeps it stable.
const TOKEN_EMBED_URL = "https://open.spotify.com/embed/track/4u7EnebtmKWzUH433cf5Qv";
const REQUEST_TIMEOUT_MS = 20_000;
const FALLBACK_COVER = "/covers/demo-01.svg";
// Spotify's 640 px album cover id; used when the sizes are not given.
const LARGE_COVER_MARK = "ab67616d0000b273";

const NEXT_DATA_RE = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]+?)<\/script>/;
const MAIN_BUNDLE_RE = /https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[0-9a-f]+\.js/;
const OPERATION_RE = /"(\w+)","(?:query|mutation)","([0-9a-f]{64})"/g;
const CHUNK_MAP_RE = /\{\d+:"[^"]+"(?:,\d+:"[^"]+")*\}/g;
const CHUNK_ENTRY_RE = /(\d+):"([^"]+)"/g;
const CHUNK_HASH_RE = /^[0-9a-f]{6,16}$/;

// Operations the web player loads lazily, with the route chunk defining them.
// Everything else (queryArtistOverview, fetchPlaylist...) is in the main file.
const OPERATION_CHUNKS: Record<string, string> = {
  searchTracks: "xpui-routes-search",
  searchArtists: "xpui-routes-search",
};

const SEARCH_FLAGS = {
  numberOfTopResults: 5,
  includeAudiobooks: false,
  includePreReleases: false,
  includeLocalConcertsField: false,
  includeArtistHasConcertsField: false,
};

// Related artists whose top tracks follow the seed artist's own.
const SIMILAR_RELATED_ARTISTS = 5;
const SIMILAR_MAX_TRACKS = 30;
/** Below this many usable Spotify hits the YouTube Mix fallback is asked. */
export const SIMILAR_MIN_SPOTIFY_RESULTS = 3;

export class SpotifyWebError extends Error {}

let tokenCache: { token: string; expiresAt: number } | null = null;
export function resetSpotifyTokenCache(): void {
  tokenCache = null;
}
const hashCache = new Map<string, string>();
let hashLookup: Promise<void> | null = null;

interface PathfinderImage {
  url?: unknown;
  width?: unknown;
}

/** A track as the search, playlist and artist queries all describe it. */
export interface PathfinderTrack {
  id?: unknown;
  uri?: unknown;
  name?: unknown;
  artists?: { items?: Array<{ profile?: { name?: unknown } } | null> };
  albumOfTrack?: { name?: unknown; coverArt?: { sources?: PathfinderImage[] } };
  duration?: { totalMilliseconds?: unknown };
  trackDuration?: { totalMilliseconds?: unknown };
}

async function fetchText(url: string, init: RequestInit = {}): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      cache: "no-store",
      signal: controller.signal,
      headers: { "User-Agent": DESKTOP_USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
    });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    const reason = controller.signal.aborted ? "zaman aşımı" : err instanceof Error ? err.message : String(err);
    throw new SpotifyWebError(`Spotify'a ulaşılamadı (${reason.slice(0, 120)}).`);
  } finally {
    clearTimeout(timer);
  }
}

/** The anonymous token and its expiry inside an embed page, or null. */
export function parseEmbedSession(html: string): { token: string; expiresAt: number | null } | null {
  const match = NEXT_DATA_RE.exec(html);
  if (!match) return null;
  let session: { accessToken?: unknown; accessTokenExpirationTimestampMs?: unknown } | undefined;
  try {
    session = JSON.parse(match[1])?.props?.pageProps?.state?.settings?.session;
  } catch {
    return null;
  }
  if (typeof session?.accessToken !== "string" || !session.accessToken) return null;
  const expires = session.accessTokenExpirationTimestampMs;
  return { token: session.accessToken, expiresAt: typeof expires === "number" ? expires : null };
}

async function anonymousToken(fresh = false): Promise<string> {
  if (fresh) tokenCache = null;
  // The token lives about ten minutes; renew a little before it runs out.
  if (!fresh && tokenCache && Date.now() < tokenCache.expiresAt - 30_000) return tokenCache.token;
  const { status, text } = await fetchText(TOKEN_EMBED_URL);
  if (status !== 200) {
    tokenCache = null;
    throw new SpotifyWebError(`Spotify oturumu açılamadı (embed ${status}).`);
  }
  const session = parseEmbedSession(text);
  if (!session) {
    tokenCache = null;
    throw new SpotifyWebError("Spotify embed sayfasında oturum anahtarı yok.");
  }
  tokenCache = { token: session.token, expiresAt: session.expiresAt ?? Date.now() + 5 * 60_000 };
  return session.token;
}

function parseChunkMap(literal: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of literal.matchAll(CHUNK_ENTRY_RE)) map.set(entry[1], entry[2]);
  return map;
}

/**
 * Address of a lazily loaded route chunk, from the two id maps in the main
 * file: one maps chunk ids to names, the other to content hashes.
 */
export function findChunkUrl(mainScript: string, chunk: string): string | null {
  const maps = (mainScript.match(CHUNK_MAP_RE) ?? []).map(parseChunkMap);
  for (const names of maps) {
    const id = [...names].find(([, name]) => name === chunk)?.[0];
    if (!id) continue;
    const hashes = maps.find((map) => map !== names && CHUNK_HASH_RE.test(map.get(id) ?? ""));
    if (hashes) return `${CHUNK_BASE_URL}${chunk}.${hashes.get(id)}.js`;
  }
  return null;
}

function collectOperations(script: string): void {
  for (const match of script.matchAll(OPERATION_RE)) hashCache.set(match[1], match[2]);
}

async function lookUpHashes(): Promise<void> {
  const home = await fetchText(HOME_URL);
  if (home.status !== 200) throw new SpotifyWebError(`Spotify ana sayfası açılamadı (${home.status}).`);
  const mainUrl = MAIN_BUNDLE_RE.exec(home.text)?.[0];
  if (!mainUrl) throw new SpotifyWebError("Spotify web oynatıcı dosyası bulunamadı.");
  const main = await fetchText(mainUrl);
  if (main.status !== 200) throw new SpotifyWebError(`Spotify web oynatıcı dosyası açılamadı (${main.status}).`);
  collectOperations(main.text);
  for (const chunk of new Set(Object.values(OPERATION_CHUNKS))) {
    const url = findChunkUrl(main.text, chunk);
    if (!url) continue;
    const part = await fetchText(url);
    if (part.status === 200) collectOperations(part.text);
  }
}

async function operationHash(operation: string, fresh = false): Promise<string> {
  if (fresh) {
    hashCache.clear();
    hashLookup = null;
  }
  if (!hashCache.has(operation)) {
    // Concurrent calls share one lookup instead of each pulling the 4 MB file.
    hashLookup ??= lookUpHashes().finally(() => {
      hashLookup = null;
    });
    await hashLookup;
  }
  const hash = hashCache.get(operation);
  if (!hash) throw new SpotifyWebError(`Spotify web oynatıcısında ${operation} sorgusu bulunamadı.`);
  return hash;
}

/** One web player query; a stale token (401) or hash (412) is renewed once each. */
async function pathfinder<T>(operation: string, variables: Record<string, unknown>): Promise<T> {
  let token = await anonymousToken();
  let hash = await operationHash(operation);
  let renewedToken = false;
  let renewedHash = false;
  for (;;) {
    const { status, text } = await fetchText(PATHFINDER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json;charset=UTF-8",
        "App-Platform": "WebPlayer",
      },
      body: JSON.stringify({
        operationName: operation,
        variables,
        extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
      }),
    });
    if (status === 401) {
      tokenCache = null;
      if (!renewedToken) {
        renewedToken = true;
        token = await anonymousToken(true);
        continue;
      }
    }
    if (status === 412 && !renewedHash) {
      renewedHash = true;
      hash = await operationHash(operation, true);
      continue;
    }
    if (status !== 200) {
      throw new SpotifyWebError(`Spotify sorguyu reddetti (${status}) ${text.slice(0, 120)}`.trim());
    }
    let parsed: { data?: T; errors?: unknown } | null = null;
    try {
      parsed = JSON.parse(text) as { data?: T; errors?: unknown };
    } catch {
      parsed = null;
    }
    if (!parsed?.data) {
      const detail = parsed?.errors ? JSON.stringify(parsed.errors) : text;
      throw new SpotifyWebError(`Spotify yanıtı beklenmedik biçimde: ${detail.slice(0, 160)}`);
    }
    return parsed.data;
  }
}

function bestCover(sources: PathfinderImage[] | undefined): string {
  const usable = (sources ?? []).filter(
    (source): source is { url: string; width?: unknown } => typeof source?.url === "string" && source.url.length > 0,
  );
  if (usable.length === 0) return FALLBACK_COVER;
  const sized = usable.filter((source) => typeof source.width === "number");
  if (sized.length > 0) {
    return sized.reduce((best, source) => ((source.width as number) > (best.width as number) ? source : best)).url;
  }
  return (usable.find((source) => source.url.includes(LARGE_COVER_MARK)) ?? usable[0]).url;
}

/** A web player track to the search result shape; null for anything unusable. */
export function mapPathfinderTrack(track: PathfinderTrack | null | undefined): SpotifyTrack | null {
  if (!track) return null;
  const uri = typeof track.uri === "string" ? track.uri : "";
  const id =
    typeof track.id === "string" && track.id
      ? track.id
      : uri.startsWith("spotify:track:")
        ? uri.slice("spotify:track:".length)
        : "";
  const title = typeof track.name === "string" ? track.name.trim() : "";
  if (!id || !title) return null;
  const artist = (track.artists?.items ?? [])
    .map((item) => (typeof item?.profile?.name === "string" ? item.profile.name.trim() : ""))
    .filter(Boolean)
    .join(", ");
  const albumName = track.albumOfTrack?.name;
  const milliseconds = track.duration?.totalMilliseconds ?? track.trackDuration?.totalMilliseconds;
  return {
    id: `spotify-${id}`,
    title,
    artist: artist || "Bilinmeyen sanatçı",
    album: typeof albumName === "string" && albumName.trim() ? albumName.trim() : "Spotify",
    duration: typeof milliseconds === "number" && milliseconds > 0 ? Math.round(milliseconds / 1000) : 0,
    cover: bestCover(track.albumOfTrack?.coverArt?.sources),
    source: "spotify",
    externalUrl: `https://open.spotify.com/track/${id}`,
    previewUrl: null,
  };
}

function compact(tracks: Array<SpotifyTrack | null>): SpotifyTrack[] {
  return tracks.filter((track): track is SpotifyTrack => track !== null);
}

/**
 * One page of Spotify's track search, ranked as the Spotify app ranks it.
 *
 * Spotify's pages overlap a little (it re-ranks per page), and a page may hold
 * fewer tracks than asked; `nextOffset` is Spotify's own cursor, undefined
 * once the results run out. The client drops ids it already shows.
 */
export async function searchSpotifyTracks(
  term: string,
  offset: number,
  limit: number,
): Promise<{ tracks: SpotifyTrack[]; nextOffset: number | undefined }> {
  const data = await pathfinder<{
    searchV2?: {
      tracksV2?: {
        totalCount?: unknown;
        pagingInfo?: { nextOffset?: unknown };
        items?: Array<{ item?: { data?: PathfinderTrack } } | null>;
      };
    };
  }>("searchTracks", { searchTerm: term, offset, limit, ...SEARCH_FLAGS });
  const page = data.searchV2?.tracksV2;
  const tracks = compact((page?.items ?? []).map((entry) => mapPathfinderTrack(entry?.item?.data)));
  const cursor = page?.pagingInfo?.nextOffset;
  // Spotify's cursor is the only safe way to ask for the next page. A missing
  // or stale cursor means the end; inventing `offset + limit` can request a
  // page the upstream never issued and loop or repeat results.
  const next = typeof cursor === "number" && cursor > offset ? cursor : undefined;
  const total = typeof page?.totalCount === "number" ? page.totalCount : 0;
  return { tracks, nextOffset: tracks.length > 0 && next !== undefined && next < total ? next : undefined };
}

function normalizeName(value: unknown): string {
  return typeof value === "string"
    ? value.toLocaleLowerCase("tr-TR").normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim()
    : "";
}

interface RelatedArtist {
  uri: string;
  name: string;
}

async function artistOverview(uri: string): Promise<{ topTracks: SpotifyTrack[]; related: RelatedArtist[] }> {
  const data = await pathfinder<{
    artistUnion?: {
      discography?: { topTracks?: { items?: Array<{ track?: PathfinderTrack } | null> } };
      relatedContent?: {
        relatedArtists?: {
          items?: Array<{ uri?: unknown; profile?: { name?: unknown } } | null>;
        };
      };
    };
  }>("queryArtistOverview", { uri, locale: "", includePrerelease: false });
  const artist = data.artistUnion;
  const related: RelatedArtist[] = [];
  for (const entry of artist?.relatedContent?.relatedArtists?.items ?? []) {
    const relatedUri = entry?.uri;
    if (typeof relatedUri !== "string" || !relatedUri) continue;
    related.push({
      uri: relatedUri,
      name: typeof entry?.profile?.name === "string" ? entry.profile.name.trim() : "",
    });
  }
  return {
    topTracks: compact((artist?.discography?.topTracks?.items ?? []).map((entry) => mapPathfinderTrack(entry?.track))),
    related,
  };
}

/** Real `stats.topCities` for the Wrapped Audio Twin; null when no exact artist matches. */
export async function spotifyArtistCityStats(artist: string): Promise<Record<string, unknown> | null> {
  const found = await pathfinder<{
    searchV2?: {
      artists?: {
        items?: Array<{ data?: { uri?: unknown; profile?: { name?: unknown } } } | null>;
      };
    };
  }>("searchArtists", { searchTerm: artist, offset: 0, limit: 5, ...SEARCH_FLAGS });
  const wanted = compactName(artist);
  const entry = (found.searchV2?.artists?.items ?? []).find(
    (item) => compactName(item?.data?.profile?.name) === wanted,
  );
  const uri = entry?.data?.uri;
  if (typeof uri !== "string" || !uri) return null;
  const overview = await pathfinder<{
    artistUnion?: { stats?: Record<string, unknown> };
  }>("queryArtistOverview", { uri, locale: "", includePrerelease: false });
  return overview.artistUnion?.stats ?? null;
}

/** Artist fields that name nobody; they never seed suggestions. */
const PLACEHOLDER_ARTISTS = new Set(["bilinmeyen sanatci", "unknown artist", "youtube", "various artists", "cesitli sanatcilar"]);

function isPlaceholderArtist(value: string): boolean {
  // Turkish lowercasing leaves a dotless i ("sanatçı", "ARTIST" -> "artıst").
  return PLACEHOLDER_ARTISTS.has(normalizeName(value).replace(/ı/g, "i"));
}

/** Name without spaces and punctuation: "SezenAksu" and "Sezen Aksu" compare equal. */
function compactName(value: unknown): string {
  return normalizeName(value).replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Version words that describe an upload, never the artist before the dash. */
const VERSION_ARTIST_RE =
  /^(?:slowed|super\s+slowed|sped\s+up|speed\s*up|reverb|nightcore|phonk|remix|remaster(?:ed)?|cover|live|official|audio|video|lyrics?|instrumental|acoustic|piano|8d)\b/i;

/**
 * The artist a YouTube upload names in its title: "playboi carti - cathedral
 * (prod. yngcloud) (Reversed intro + slowed)" gives "playboi carti". Channels
 * are often only reuploaders, so the title is the better seed there. Anything
 * that looks like a song or a version word gives no name.
 */
export function cleanTitleArtist(title: string): string {
  const match = /^(.{1,80}?)\s+[-\u2013\u2014]\s+(\S.*)$/.exec((title ?? "").trim());
  if (!match) return "";
  // "Yesterday - Remastered 2009" is one song, not artist "Yesterday".
  if (VERSION_ARTIST_RE.test(match[2].trim())) return "";
  const candidate = match[1]
    .replace(/\s*[([].*$/, "")
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
    .trim();
  if (candidate.length < 2 || candidate.length > 60) return "";
  if (VERSION_ARTIST_RE.test(candidate)) return "";
  if (/\b(?:slowed|reverb|sped\s+up|phonk|remix|remaster(?:ed)?|cover|lyrics?)\b/i.test(candidate)) return "";
  return isPlaceholderArtist(candidate) ? "" : candidate;
}

/**
 * Names to look a seed artist up by, most specific first. A YouTube channel
 * loses its " - Topic" / "VEVO" / "Official" dress; a track's "A, B" artist
 * list is tried whole first ("Tyler, The Creator" is one artist), then by its
 * lead artist. A title that names the real artist after a channel upload is
 * the last candidate. Placeholders give no names.
 */
export function similarSeedNames(artist: string, title = ""): string[] {
  const cleaned = artist
    .trim()
    .replace(/\s*-\s*topic$/i, "")
    .replace(/\s*vevo$/i, "")
    .replace(/\s+(?:official|resmi)(?:\s+(?:channel|kanal[ıi]?))?$/i, "")
    .trim();
  const names: string[] = [];
  if (cleaned && !isPlaceholderArtist(cleaned)) {
    // "Tyler, The Creator, Kali Uchis" holds its lead artist in the first two parts.
    const parts = cleaned.split(",").map((part) => part.trim());
    names.push(cleaned, parts.slice(0, 2).join(", "), parts[0] ?? "");
  }
  const fromTitle = cleanTitleArtist(title);
  if (fromTitle) {
    // "JohnnysEgo / playboi carti" names both the channel and the artist.
    for (const name of [fromTitle, ...fromTitle.split(/\s*[/&]\s*/)]) {
      if (name && !isPlaceholderArtist(name)) names.push(name);
    }
  }
  return [...new Set(names.filter((name) => name && !isPlaceholderArtist(name)))];
}

/**
 * Candidates for the smart mix: the seed artist's top tracks first, then the
 * top tracks of its five closest related artists, taken in turns so no single
 * artist fills the list. At most 30, each song once. The related artist names
 * travel back with the tracks: the player uses them to recognise the same
 * artists inside the user's own library.
 *
 * Only an artist whose name matches the seed counts: Spotify's first search
 * hit for a channel name like "Netd Müzik" is somebody else, whose songs
 * would be suggested as if they were related. No match answers no tracks.
 */
export async function spotifySimilarTracks(
  artist: string,
  title = "",
): Promise<{ tracks: SpotifyTrack[]; relatedArtists: string[] }> {
  const names = similarSeedNames(artist, title);
  if (names.length === 0) return { tracks: [], relatedArtists: [] };
  const wanted = new Set(names.map(compactName));
  let uri: string | undefined;
  for (const name of names) {
    const found = await pathfinder<{
      searchV2?: { artists?: { items?: Array<{ data?: { uri?: unknown; profile?: { name?: unknown } } } | null> } };
    }>("searchArtists", { searchTerm: name, offset: 0, limit: 5, ...SEARCH_FLAGS });
    const match = (found.searchV2?.artists?.items ?? [])
      .find((entry) => wanted.has(compactName(entry?.data?.profile?.name)));
    if (typeof match?.data?.uri === "string" && match.data.uri) {
      uri = match.data.uri;
      break;
    }
  }
  if (!uri) return { tracks: [], relatedArtists: [] };

  const own = await artistOverview(uri);
  const closest = own.related.slice(0, SIMILAR_RELATED_ARTISTS);
  const relatedPages = await Promise.all(
    closest.map((relatedArtist) =>
      artistOverview(relatedArtist.uri).then(
        (overview) => overview.topTracks,
        // One related artist failing leaves the others.
        () => [] as SpotifyTrack[],
      ),
    ),
  );
  const ordered = [...own.topTracks];
  const longest = Math.max(0, ...relatedPages.map((page) => page.length));
  for (let index = 0; index < longest; index += 1) {
    for (const page of relatedPages) {
      if (page[index]) ordered.push(page[index]);
    }
  }
  const seen = new Set<string>();
  const merged: SpotifyTrack[] = [];
  for (const track of ordered) {
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    merged.push(track);
    if (merged.length >= SIMILAR_MAX_TRACKS) break;
  }
  const relatedArtists = [
    ...new Set(closest.map((relatedArtist) => relatedArtist.name).filter(Boolean)),
  ];
  return { tracks: merged, relatedArtists };
}

export interface SpotifyWebPlaylist {
  name: string;
  cover: string;
  tracks: SpotifyTrack[];
  totalCount: number;
}

/**
 * Fetches a Spotify playlist with pagination for playlists longer than 100 tracks.
 * Pages through the playlist using the web player's Pathfinder GraphQL query until all tracks are fetched.
 */
export async function fetchSpotifyPlaylistWeb(
  playlistId: string,
  limitPerPage = 100,
): Promise<SpotifyWebPlaylist> {
  const match = /(?:playlist[/:])([A-Za-z0-9]{10,40})(?:[/?&#]|$)/.exec(playlistId.trim());
  const cleanId = match?.[1] ?? (
    /^[A-Za-z0-9]{10,40}$/.test(playlistId.trim())
      ? playlistId.trim()
      : playlistId.replace(/^spotify:playlist:/, "").replace(/\?.*$/, "").trim()
  );
  const uri = `spotify:playlist:${cleanId}`;
  const requestedPageSize =
    Number.isFinite(limitPerPage) && limitPerPage > 0 ? Math.floor(limitPerPage) : 100;
  // Spotify caps a page at 100 rows even when more is requested. Comparing
  // against the caller's number would mistake that cap for the last page.
  const pageLimit = Math.min(requestedPageSize, 100);

  let offset = 0;
  let playlistName = "Spotify playlist";
  let coverUrl = "";
  let totalCount = 0;
  const allTracks: SpotifyTrack[] = [];
  const seenIds = new Set<string>();

  while (true) {
    const data = await pathfinder<{
      playlistV2?: {
        __typename?: unknown;
        name?: unknown;
        images?: { items?: Array<{ sources?: PathfinderImage[] } | null> };
        content?: {
          totalCount?: unknown;
          pagingInfo?: { offset?: unknown; limit?: unknown; nextOffset?: unknown };
          items?: Array<{
            itemV2?: {
              __typename?: string;
              data?: PathfinderTrack;
            };
            item?: { data?: PathfinderTrack };
          } | null>;
        };
      };
    }>("fetchPlaylist", { uri, offset, limit: requestedPageSize, enableWatchFeedEntrypoint: false });

    const pl = data.playlistV2;
    if (!pl) break;
    // A missing or private list answers `__typename: "NotFound"` with 200, not null.
    if (pl.__typename === "NotFound") {
      throw new SpotifyWebError("Spotify listesi bulunamadı ya da gizli.");
    }

    if (offset === 0) {
      if (typeof pl.name === "string" && pl.name.trim()) {
        playlistName = pl.name.trim();
      }
      const firstImageSources = pl.images?.items?.[0]?.sources;
      coverUrl = bestCover(firstImageSources);
      if (typeof pl.content?.totalCount === "number") {
        totalCount = pl.content.totalCount;
      }
    }

    const items = pl.content?.items ?? [];
    if (items.length === 0) break;

    let addedAny = false;
    for (const entry of items) {
      const rawTrack = entry?.itemV2?.data ?? entry?.item?.data;
      const track = mapPathfinderTrack(rawTrack);
      if (track && !seenIds.has(track.id)) {
        seenIds.add(track.id);
        allTracks.push(track);
        addedAny = true;
      }
    }

    const reportedTotal =
      typeof pl.content?.totalCount === "number" ? pl.content.totalCount : totalCount;
    if (reportedTotal > totalCount) totalCount = reportedTotal;

    const nextOffset = pl.content?.pagingInfo?.nextOffset;
    if (typeof nextOffset === "number" && nextOffset > offset) {
      offset = nextOffset;
    } else {
      offset += items.length;
    }

    // A full page can have more behind it even when totalCount is missing or
    // wrong; only a short page proves the end. `!addedAny` also stops an
    // upstream that ignores the offset and repeats the same page forever.
    if (!addedAny || items.length < pageLimit) break;
  }

  return {
    name: playlistName,
    cover: coverUrl || FALLBACK_COVER,
    tracks: allTracks,
    totalCount: Math.max(totalCount, allTracks.length),
  };
}
