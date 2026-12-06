/**
 * Favourite-song soundbed for Wrapped. It only ever touches playable local
 * tracks, fades between 15–20 second excerpts and cleans the element up.
 */

import { primaryArtistKey, type WrappedSourceTrack, type WrappedStats } from "./wrapped";

export interface WrappedAudioTrack {
  id: string;
  title: string;
  artist: string;
  url: string;
  duration: number;
  externalId?: string;
  fileName?: string;
  previousFileNames?: string[];
  previousLibraryIds?: string[];
  backupTracks?: WrappedAudioTrack[];
}

export type WrappedAudioSlot = WrappedAudioTrack | null;

export interface WrappedAudioState {
  track: WrappedAudioTrack | null;
  muted: boolean;
  blocked: boolean;
}

const FADE_MS = 550;
const MAX_VOLUME = 0.55;
const EXCERPT_SECONDS = 17;

export function wrappedSegmentStart(duration: number): number {
  if (!Number.isFinite(duration) || duration <= 45) return 0;
  return Math.min(Math.round(duration * 0.3), Math.max(0, duration - EXCERPT_SECONDS));
}

function playableUrl(track: WrappedSourceTrack): string | undefined {
  const source = track as WrappedSourceTrack & { source?: string; url?: string; objectUrl?: string };
  return source.source === "local" ? source.objectUrl : source.url;
}

/**
 * Slot map: intro #1, age #2, top artist's top song, persona #3, collage #1,
 * summary #4. A missing URL stays silent instead of playing a different song.
 */
export function buildWrappedAudioSlots(stats: WrappedStats, tracks: WrappedSourceTrack[]): WrappedAudioSlot[] {
  const playableEntries = tracks
    .map((track) => ({ track, url: playableUrl(track) }))
    .filter((entry): entry is { track: WrappedSourceTrack; url: string } => typeof entry.url === "string" && entry.url.length > 0);
  const playable: WrappedAudioTrack[] = [...playableEntries]
    .sort((a, b) => {
      const priority = ({ track, url }: { track: WrappedSourceTrack; url: string }): number =>
        (track as WrappedSourceTrack & { source?: string }).source === "local" ? 0 : isStreamUrl(url) ? 2 : 1;
      return priority(a) - priority(b);
    })
    .map(({ track, url }) => ({
      id: track.id,
      title: track.title,
      artist: track.artist,
      url,
      duration: track.duration,
      externalId: track.externalId,
      fileName: track.fileName,
      previousFileNames: track.previousFileNames,
      previousLibraryIds: track.previousLibraryIds,
    }));
  if (playable.length === 0) return [];

  const canonicalId = (id: string): string => id.normalize("NFC");
  const matchText = (value: string): string => canonicalId(value.trim().replace(/\s+/g, " "))
    .toLocaleLowerCase("en-US");
  const byId = new Map<string, WrappedAudioTrack>();
  const aliases = new Map<string, string>();
  const ambiguousAliases = new Set<string>();
  const addAlias = (alias: string, trackKey: string) => {
    const key = canonicalId(alias);
    if (!key.trim() || ambiguousAliases.has(key)) return;
    const previous = aliases.get(key);
    if (previous && previous !== trackKey) {
      aliases.delete(key);
      ambiguousAliases.add(key);
      return;
    }
    aliases.set(key, trackKey);
  };
  const diskStem = (id: string): string | null => {
    if (!/^disk-/i.test(id)) return null;
    const extension = /\.[a-z0-9]{1,6}$/i.exec(id)?.[0];
    return extension ? `stem:${matchText(id.slice(0, -extension.length))}` : null;
  };
  for (const track of playable) {
    const trackKey = canonicalId(track.id);
    if (!byId.has(trackKey)) byId.set(trackKey, track);
    if (track.externalId) addAlias(track.externalId, trackKey);
    const fileNames = [track.fileName, ...(track.previousFileNames ?? [])]
      .filter((name): name is string => typeof name === "string" && name.length > 0);
    for (const fileName of fileNames) {
      const diskId = `disk-${fileName}`;
      addAlias(diskId, trackKey);
      const stem = diskStem(diskId);
      if (stem) addAlias(stem, trackKey);
    }
    for (const previousId of track.previousLibraryIds ?? []) {
      if (previousId) addAlias(/^download-/i.test(previousId) ? previousId : `download-${previousId}`, trackKey);
    }
  }
  const lookup = (id: string | undefined): WrappedAudioTrack | undefined => {
    if (!id) return undefined;
    const key = canonicalId(id);
    const stem = diskStem(key);
    const target = aliases.get(key) ?? (stem ? aliases.get(stem) : undefined) ?? key;
    return byId.get(target);
  };

  // The obvious favourites come first, but each song is used on one slide
  // only. The rest of the library fills the remaining slides, so six slides
  // never collapse onto the same top track.
  const preferredIds = [
    stats.topTracks[0]?.id,
    stats.topTracks[1]?.id,
    stats.topArtists[0]?.topTrack?.id,
    stats.topTracks[2]?.id,
    stats.topTracks[3]?.id,
    stats.topTracks[4]?.id,
    ...stats.topArtists.map((artist) => artist.topTrack?.id),
    ...tracks.map((track) => track.id),
  ];
  const distinct: WrappedAudioTrack[] = [];
  const used = new Set<string>();
  for (const id of preferredIds) {
    const track = lookup(id);
    if (!track || used.has(canonicalId(track.id))) continue;
    used.add(canonicalId(track.id));
    distinct.push(track);
  }
  if (distinct.length === 0) return [];

  const artistKey = primaryArtistKey(stats.topArtists[0]?.name ?? "");
  const sameArtist = (track: { artist: string }): boolean =>
    artistKey.length > 0 && primaryArtistKey(track.artist) === artistKey;
  const artistCandidates: WrappedAudioTrack[] = [];
  const addArtistCandidate = (id: string | undefined) => {
    const track = lookup(id);
    if (!track || !sameArtist(track) || artistCandidates.some((item) => canonicalId(item.id) === canonicalId(track.id))) return;
    artistCandidates.push(track);
  };
  addArtistCandidate(stats.topArtists[0]?.topTrack?.id);
  for (const id of stats.topArtists[0]?.rankedTrackIds ?? []) addArtistCandidate(id);
  for (const row of [...stats.topTracks]
    .filter(sameArtist)
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds || b.lastPlayed - a.lastPlayed)) {
    addArtistCandidate(row.id);
  }
  for (const track of distinct) {
    if (sameArtist(track)) addArtistCandidate(track.id);
  }
  const artistTrack = artistCandidates[0]
    ? {
        ...artistCandidates[0],
        ...(artistCandidates.length > 1 ? { backupTracks: artistCandidates.slice(1) } : {}),
      }
    : undefined;
  const regular = distinct.filter((track) => canonicalId(track.id) !== canonicalId(artistTrack?.id ?? ""));
  // With enough other songs, reserve the artist track for slide three. In a
  // two-song library, putting it first is the only way to avoid a repeated
  // song immediately before and after that slide.
  const general = artistTrack && regular.length < 2
    ? [artistTrack, ...regular]
    : regular.length >= 2 ? regular : distinct;

  const slots: WrappedAudioSlot[] = [];
  const taken = new Set<string>();
  const push = (track: WrappedAudioTrack | undefined): boolean => {
    if (!track) return false;
    taken.add(canonicalId(track.id));
    slots.push(track);
    return true;
  };
  for (let index = 0; index < 6; index += 1) {
    if (index === 2) {
      // Never switch to another artist here. Ranked backups stay on this slot
      // so a broken stream can advance without changing to arbitrary disk order.
      if (push(artistTrack)) continue;
      slots.push(null);
      continue;
    }
    const previous = slots[index - 1]?.id;
    const pool = general.length > 0 ? general : distinct;
    const next = pool.find((track) => !taken.has(canonicalId(track.id)) && track.id !== previous)
      ?? pool.find((track) => !taken.has(canonicalId(track.id)))
      ?? pool.find((track) => track.id !== previous)
      ?? pool[0];
    if (push(next)) continue;
    slots.push(null);
  }
  return slots;
}

function isStreamUrl(url: string): boolean {
  return url.startsWith("/api/stream");
}

async function prepareStream(url: string, signal: AbortSignal): Promise<boolean> {
  if (!isStreamUrl(url)) return true;
  const queryIndex = url.indexOf("?");
  const search = queryIndex >= 0 ? url.slice(queryIndex + 1) : "";
  try {
    const response = await fetch(`/api/stream/resolve?${search}`, { cache: "no-store", signal });
    return response.ok;
  } catch {
    return false;
  }
}

let primedAudio: HTMLAudioElement | null = null;

/**
 * Starts the first excerpt inside the Wrapped button's click event. The
 * story then takes this same element, so WebView autoplay rules see the
 * original user gesture instead of a later effect.
 */
export function primeWrappedAudio(track: WrappedAudioTrack | null | undefined): void {
  if (typeof window === "undefined" || typeof Audio === "undefined") return;
  if (!track || isStreamUrl(track.url)) {
    // The main player resolves these URLs before touching its media element;
    // Wrapped follows the same contract instead of hanging on a cold stream.
    releasePrimedAudio();
    return;
  }
  if (primedAudio === null) primedAudio = new Audio();
  const audio = primedAudio;
  const target = new URL(track.url, window.location.href).href;
  audio.preload = "auto";
  audio.volume = 0.001;
  audio.muted = false;
  if (audio.src !== target) audio.src = track.url;
  try {
    void audio.play().catch(() => { /* The story retries from its own element. */ });
  } catch {
    /* The story retries from its own element. */
  }
}

export function releasePrimedAudio(): void {
  const audio = primedAudio;
  primedAudio = null;
  if (!audio) return;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

function takePrimedAudio(): HTMLAudioElement | null {
  const audio = primedAudio;
  primedAudio = null;
  return audio;
}

function sameTrack(a: WrappedAudioSlot, b: WrappedAudioSlot): boolean {
  return a === null || b === null ? a === b : a.id === b.id && a.url === b.url;
}

export class WrappedAudioEngine {
  private slots: WrappedAudioSlot[];
  private readonly onChange: (state: WrappedAudioState) => void;
  private audio: HTMLAudioElement | null = null;
  private activeTrack: WrappedAudioSlot = null;
  private endedListener: (() => void) | null = null;
  private metadataListener: (() => void) | null = null;
  private slot = -1;
  private startAt = 0;
  private endAt = 0;
  private fadeTimer: number | null = null;
  private fadeCancel: ((completed: boolean) => void) | null = null;
  private loopTimer: number | null = null;
  private muted = false;
  private blocked = false;
  private closed = false;
  private playRequest = 0;
  private preparing = false;
  private resolveController: AbortController | null = null;

  constructor(slots: WrappedAudioSlot[], onChange: (state: WrappedAudioState) => void) {
    this.slots = slots;
    this.onChange = onChange;
    this.emit();
  }

  setSlots(slots: WrappedAudioSlot[]): void {
    if (this.closed || this.slots === slots) return;
    this.slots = slots;
    if (this.slot < 0) {
      this.emit();
      return;
    }
    const next = this.track;
    if (sameTrack(this.activeTrack, next)) {
      this.activeTrack = next;
      this.emit();
      return;
    }
    void this.play(this.slot);
  }

  private get track(): WrappedAudioTrack | null {
    return this.slots[this.slot] ?? null;
  }

  private emit(): void {
    this.onChange({ track: this.activeTrack, muted: this.muted, blocked: this.blocked });
  }

  private clearFade(): void {
    if (this.fadeTimer !== null) {
      window.clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
    const cancel = this.fadeCancel;
    this.fadeCancel = null;
    cancel?.(false);
  }

  private fadeTo(target: number, duration = FADE_MS, done?: (completed: boolean) => void): void {
    const audio = this.audio;
    this.clearFade();
    if (!audio) {
      done?.(true);
      return;
    }
    const from = audio.volume;
    const started = performance.now();
    const finish = () => {
      if (this.fadeTimer !== null) window.clearInterval(this.fadeTimer);
      this.fadeTimer = null;
      this.fadeCancel = null;
      audio.volume = target;
      done?.(true);
    };
    this.fadeCancel = done ?? null;
    if (duration <= 0 || typeof window === "undefined") {
      finish();
      return;
    }
    this.fadeTimer = window.setInterval(() => {
      const progress = Math.min(1, (performance.now() - started) / duration);
      audio.volume = Math.max(0, Math.min(1, from + (target - from) * progress));
      if (progress >= 1) finish();
    }, 16);
  }

  private fadeDown(duration: number): Promise<boolean> {
    if (!this.audio || this.audio.paused || !this.audio.src) return Promise.resolve(true);
    return new Promise((resolve) => this.fadeTo(0, duration, resolve));
  }

  private stopLoop(): void {
    if (this.loopTimer !== null) {
      window.clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
  }

  private removeTrackListeners(audio: HTMLAudioElement | null): void {
    if (audio && this.endedListener) audio.removeEventListener("ended", this.endedListener);
    if (audio && this.metadataListener) audio.removeEventListener("loadedmetadata", this.metadataListener);
    this.endedListener = null;
    this.metadataListener = null;
  }

  private clearSource(audio: HTMLAudioElement): void {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    audio.volume = 0;
  }

  private releaseAudio(): void {
    const audio = this.audio;
    this.clearFade();
    this.stopLoop();
    this.removeTrackListeners(audio);
    this.audio = null;
    if (audio) this.clearSource(audio);
  }

  private restartExcerpt(audio: HTMLAudioElement): void {
    if (this.audio !== audio || this.closed) return;
    this.clearFade();
    audio.volume = 0;
    try { audio.currentTime = this.startAt; } catch { /* metadata may still be loading */ }
    const resume = () => {
      if (this.audio !== audio || this.closed) return;
      this.fadeTo(this.muted ? 0 : MAX_VOLUME, 320);
    };
    if (!audio.paused && !audio.ended) {
      resume();
      return;
    }
    void audio.play().then(resume).catch(() => {
      if (this.audio !== audio || this.closed) return;
      this.blocked = true;
      this.emit();
    });
  }

  private startLoopGuard(audio: HTMLAudioElement): void {
    if (this.loopTimer !== null) window.clearInterval(this.loopTimer);
    this.loopTimer = window.setInterval(() => {
      if (this.audio !== audio || this.closed || audio.currentTime < this.endAt) return;
      this.restartExcerpt(audio);
    }, 400);
  }

  async play(slot: number): Promise<void> {
    if (this.closed || this.slots.length === 0) return;
    const nextSlot = Math.max(0, Math.min(this.slots.length - 1, slot));
    const track = this.slots[nextSlot] ?? null;
    if (this.slot === nextSlot && sameTrack(this.activeTrack, track)) {
      if (!track || this.preparing || (this.audio && !this.audio.paused)) return;
    }
    const request = ++this.playRequest;
    this.resolveController?.abort();
    this.resolveController = null;
    this.preparing = false;
    this.clearFade();
    this.stopLoop();
    this.removeTrackListeners(this.audio);
    const previousTrack = this.activeTrack;
    this.slot = nextSlot;
    this.activeTrack = track;
    this.blocked = false;

    if (this.audio && !sameTrack(previousTrack, track)) {
      const faded = await this.fadeDown(320);
      if (!faded || this.closed || request !== this.playRequest) return;
      this.clearSource(this.audio);
    }
    if (!track) {
      this.emit();
      return;
    }

    const candidates = [track, ...(track.backupTracks ?? [])];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      this.activeTrack = candidate;
      if (isStreamUrl(candidate.url)) {
        const controller = new AbortController();
        this.resolveController = controller;
        this.preparing = true;
        this.emit();
        const ready = await prepareStream(candidate.url, controller.signal);
        if (this.closed || request !== this.playRequest) return;
        this.preparing = false;
        this.resolveController = null;
        if (!ready) {
          if (index < candidates.length - 1) continue;
          this.blocked = true;
          this.emit();
          return;
        }
      }

      const audio = this.audio ?? takePrimedAudio() ?? new Audio();
      this.audio = audio;
      const target = new URL(candidate.url, window.location.href).href;
      if (audio.src !== target) {
        if (audio.src) this.clearSource(audio);
        audio.src = candidate.url;
        audio.load();
      }
      audio.preload = "auto";
      audio.volume = 0;
      audio.muted = this.muted;
      this.startAt = wrappedSegmentStart(candidate.duration);
      this.endAt = Math.max(this.startAt + 8, Math.min(candidate.duration || this.startAt + EXCERPT_SECONDS, this.startAt + EXCERPT_SECONDS));
      this.removeTrackListeners(audio);
      const seek = () => {
        if (this.startAt > 0) {
          try { audio.currentTime = this.startAt; } catch { /* not seekable yet */ }
        }
      };
      this.metadataListener = seek;
      audio.addEventListener("loadedmetadata", seek, { once: true });
      this.endedListener = () => this.restartExcerpt(audio);
      audio.addEventListener("ended", this.endedListener);
      seek();
      this.startLoopGuard(audio);
      this.blocked = false;
      this.emit();
      try {
        await audio.play();
        if (this.closed || request !== this.playRequest || this.audio !== audio) return;
        this.fadeTo(this.muted ? 0 : MAX_VOLUME);
        return;
      } catch (error) {
        if (this.closed || request !== this.playRequest || this.audio !== audio) return;
        const name = typeof error === "object" && error !== null && "name" in error
          ? String(error.name)
          : "";
        if (name === "AbortError") {
          this.emit();
          return;
        }
        if (name !== "NotAllowedError" && index < candidates.length - 1) continue;
        this.blocked = true;
        this.emit();
        return;
      }
    }
  }

  async toggleMute(): Promise<void> {
    // The first tap after an autoplay refusal is "start the sound", not
    // "mute the silence".
    if (this.blocked && !this.muted) {
      if (!this.audio) {
        await this.play(this.slot);
        return;
      }
      try {
        await this.audio.play();
        this.blocked = false;
        this.fadeTo(MAX_VOLUME);
      } catch {
        this.blocked = true;
      }
      this.emit();
      return;
    }
    this.muted = !this.muted;
    if (this.audio) {
      this.audio.muted = this.muted;
      if (!this.muted && this.audio.volume < MAX_VOLUME) this.fadeTo(MAX_VOLUME, 320);
    }
    this.emit();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.playRequest += 1;
    this.preparing = false;
    this.resolveController?.abort();
    this.resolveController = null;
    this.activeTrack = null;
    this.releaseAudio();
    releasePrimedAudio();
  }
}
