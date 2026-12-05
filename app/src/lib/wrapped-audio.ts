/**
 * Favourite-song soundbed for Wrapped. It only ever touches playable local
 * tracks, fades between 15–20 second excerpts and cleans the element up.
 */

import type { WrappedSourceTrack, WrappedStats } from "./wrapped";

export interface WrappedAudioTrack {
  id: string;
  title: string;
  artist: string;
  url: string;
  duration: number;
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
  const playable = tracks
    .map((track) => ({ track, url: playableUrl(track) }))
    .filter((entry): entry is { track: WrappedSourceTrack; url: string } => typeof entry.url === "string" && entry.url.length > 0)
    .map(({ track, url }) => ({
      id: track.id,
      title: track.title,
      artist: track.artist,
      url,
      duration: track.duration,
    }));
  if (playable.length === 0) return [];
  const byId = new Map(playable.map((track) => [track.id, track]));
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
    if (!id) continue;
    const track = byId.get(id);
    if (!track || used.has(track.id)) continue;
    used.add(track.id);
    distinct.push(track);
  }
  if (distinct.length === 0) return [];

  const topArtist = stats.topArtists[0]?.name ?? "";
  const artistKey = topArtist
    .split(/\s*(?:,|;|&|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+)\s*/i)[0]
    ?.trim()
    .toLocaleLowerCase("en-US") ?? "";
  const artistTrackId = stats.topArtists[0]?.topTrack?.id;
  const sameArtist = (track: Pick<WrappedAudioTrack, "id" | "artist">): boolean =>
    artistKey.length > 0
    && track.artist.split(/\s*(?:,|;|&|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+)\s*/i)[0]
      ?.trim().toLocaleLowerCase("en-US") === artistKey;
  const artistTrack = (artistTrackId ? byId.get(artistTrackId) : undefined)
    ?? stats.topTracks
      .filter(sameArtist)
      .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds)
      .map((row) => byId.get(row.id))
      .find((track) => track !== undefined)
    ?? distinct.find(sameArtist);
  const regular = distinct.filter((track) => track.id !== artistTrack?.id);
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
    taken.add(track.id);
    slots.push(track);
    return true;
  };
  for (let index = 0; index < 6; index += 1) {
    if (index === 2) {
      // Never switch to another artist here. If the exact top song has no
      // playable URL, artistTrack is already that artist's next favourite.
      if (push(artistTrack)) continue;
      slots.push(null);
      continue;
    }
    const previous = slots[index - 1]?.id;
    const pool = general.length > 0 ? general : distinct;
    const next = pool.find((track) => !taken.has(track.id) && track.id !== previous)
      ?? pool.find((track) => !taken.has(track.id))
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
  private slot = -1;
  private startAt = 0;
  private endAt = 0;
  private fadeTimer: number | null = null;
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
    this.onChange({ track: this.track, muted: this.muted, blocked: this.blocked });
  }

  private clearFade(): void {
    if (this.fadeTimer !== null) {
      window.clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private fadeTo(target: number, duration = FADE_MS, done?: () => void): void {
    const audio = this.audio;
    this.clearFade();
    if (!audio) {
      done?.();
      return;
    }
    const from = audio.volume;
    const started = performance.now();
    const finish = () => {
      this.clearFade();
      audio.volume = target;
      done?.();
    };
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

  private stopAudio(duration = FADE_MS): void {
    const audio = this.audio;
    this.clearFade();
    if (this.loopTimer !== null) {
      window.clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    if (audio && this.endedListener) audio.removeEventListener("ended", this.endedListener);
    this.endedListener = null;
    this.audio = null;
    if (!audio) return;
    const retire = () => {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    };
    if (duration <= 0) {
      audio.volume = 0;
      retire();
      return;
    }
    // A retiring element gets its own timer: the incoming song must not
    // cancel the outgoing fade and leave it sounding forever.
    const from = audio.volume;
    const started = performance.now();
    const timer = window.setInterval(() => {
      const progress = Math.min(1, (performance.now() - started) / duration);
      audio.volume = from * (1 - progress);
      if (progress < 1) return;
      window.clearInterval(timer);
      retire();
    }, 16);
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
    this.slot = nextSlot;
    this.stopAudio(320);
    this.activeTrack = track;
    this.blocked = false;
    if (!track) {
      this.emit();
      return;
    }
    if (isStreamUrl(track.url)) {
      const controller = new AbortController();
      this.resolveController = controller;
      this.preparing = true;
      this.emit();
      const ready = await prepareStream(track.url, controller.signal);
      if (this.closed || request !== this.playRequest) return;
      this.preparing = false;
      this.resolveController = null;
      if (!ready) {
        this.blocked = true;
        this.emit();
        return;
      }
    }
    const primed = takePrimedAudio();
    const audio = primed ?? new Audio(track.url);
    const target = new URL(track.url, window.location.href).href;
    if (primed && audio.src !== target) {
      audio.src = track.url;
      audio.load();
    }
    audio.preload = "auto";
    audio.volume = 0;
    audio.muted = this.muted;
    this.audio = audio;
    this.startAt = wrappedSegmentStart(track.duration);
    this.endAt = Math.max(this.startAt + 8, Math.min(track.duration || this.startAt + EXCERPT_SECONDS, this.startAt + EXCERPT_SECONDS));
    const seek = () => {
      if (this.startAt > 0) {
        try { audio.currentTime = this.startAt; } catch { /* not seekable yet */ }
      }
    };
    audio.addEventListener("loadedmetadata", seek, { once: true });
    this.endedListener = () => this.restartExcerpt(audio);
    audio.addEventListener("ended", this.endedListener);
    seek();
    this.startLoopGuard(audio);
    this.emit();
    try {
      await audio.play();
      if (this.closed || request !== this.playRequest || this.audio !== audio) return;
      this.fadeTo(this.muted ? 0 : MAX_VOLUME);
    } catch {
      if (this.closed || request !== this.playRequest || this.audio !== audio) return;
      this.blocked = true;
      this.emit();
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
    this.stopAudio(0);
    releasePrimedAudio();
  }
}
