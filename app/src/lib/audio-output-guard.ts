/**
 * Desktop output-route watchdog.
 *
 * The browser exposes an `audiooutput` list only when the WebView has already
 * been granted device access; without it Chromium reports a single anonymous
 * sink and no unplug can be seen. The packaged shell therefore forwards its
 * own OS notification as `turkify:audio-output-disconnected`, and this module
 * also watches `devicechange` for the cases where real device ids are visible.
 * Whichever signal arrives first pauses playback before the next sample can
 * reach a speaker.
 */

export interface AudioOutputDeviceLike {
  kind?: string;
  deviceId?: string;
  groupId?: string;
}

export interface AudioOutputSnapshot {
  /** Real audio-output ids, sorted; anonymous entries are dropped. */
  ids: string[];
  defaultId: string | null;
}

export interface AudioOutputDiff {
  added: string[];
  removed: string[];
  pause: boolean;
}

export interface PausableMedia {
  paused: boolean;
  pause(): void;
}

const OUTPUT_DEVICE_LOST_EVENT = "turkify:audio-output-disconnected";
const OUTPUT_DEVICE_CHANGED_EVENT = "turkify:audio-output-changed";
const DEVICE_REFRESH_DELAY_MS = 150;

function outputIds(devices: readonly AudioOutputDeviceLike[]): string[] {
  const ids = new Set<string>();
  for (const device of devices) {
    if (device.kind !== undefined && device.kind !== "audiooutput") continue;
    const id = typeof device.deviceId === "string" ? device.deviceId : "";
    // Empty ids are the anonymous "default" pseudo-device Chromium shows
    // before permission; they cannot identify an unplug and must not be
    // mistaken for one.
    if (id.length > 0) ids.add(id);
  }
  return [...ids].sort();
}

export function audioOutputSnapshot(devices: readonly AudioOutputDeviceLike[]): AudioOutputSnapshot {
  const ids = outputIds(devices);
  return {
    ids,
    defaultId: ids.includes("default") ? "default" : ids[0] ?? null,
  };
}

export function diffAudioOutputs(
  previous: AudioOutputSnapshot,
  next: AudioOutputSnapshot,
): AudioOutputDiff {
  const before = new Set(previous.ids);
  const after = new Set(next.ids);
  const removed = previous.ids.filter((id) => !after.has(id));
  const added = next.ids.filter((id) => !before.has(id));
  // Any vanished output may be the one that was playing. Added devices are
  // silent on their own, so they never cause a pause.
  const pause = removed.length > 0;
  return { added, removed, pause };
}

export function shouldPauseForOutputChange(
  previous: AudioOutputSnapshot | null,
  next: AudioOutputSnapshot,
): boolean {
  if (!previous) return false;
  return diffAudioOutputs(previous, next).pause;
}

/** Pauses only a playing element, so a removed device can never start sound. */
export function pauseIfPlaying(element: PausableMedia | null | undefined): boolean {
  if (!element || element.paused) return false;
  try {
    element.pause();
    return true;
  } catch {
    return false;
  }
}

export interface AudioOutputGuardOptions {
  onOutputLost: (removed: string[]) => void;
  mediaDevices?: Pick<MediaDevices, "addEventListener" | "removeEventListener" | "enumerateDevices">;
  /** DOM target for the custom shell events; defaults to `window`. */
  events?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  /** Tauri event bridge, feature-detected; absent in a plain browser. */
  tauriListen?: (event: string, handler: () => void) => Promise<unknown> | unknown;
  /** Extra safety poll; 0 disables it. */
  pollMs?: number;
}

/**
 * Watches output-route changes until the returned cleanup runs. The first
 * enumeration only establishes a baseline: starting the app must never pause.
 */
export function attachAudioOutputGuard(options: AudioOutputGuardOptions): () => void {
  const mediaDevices = options.mediaDevices;
  const events = options.events;
  let disposed = false;
  let previous: AudioOutputSnapshot | null = null;
  let refreshing = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let unlisten: (() => void) | null = null;

  const reportLoss = (removed: string[]) => {
    if (disposed) return;
    options.onOutputLost(removed);
  };

  const refresh = async () => {
    if (disposed || !mediaDevices || refreshing) return;
    refreshing = true;
    try {
      const devices = await mediaDevices.enumerateDevices();
      if (disposed) return;
      const next = audioOutputSnapshot(devices as readonly AudioOutputDeviceLike[]);
      if (previous && shouldPauseForOutputChange(previous, next)) {
        reportLoss(diffAudioOutputs(previous, next).removed);
      }
      previous = next;
    } catch {
      // Enumeration can fail while the OS rebuilds its device list; the next
      // devicechange or poll tries again.
    } finally {
      refreshing = false;
    }
  };

  const scheduleRefresh = () => {
    if (disposed) return;
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    // Chromium updates enumerateDevices a moment after the event.
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, DEVICE_REFRESH_DELAY_MS);
  };

  const onDeviceChange = () => scheduleRefresh();
  const onShellDisconnect = () => reportLoss([]);
  const onShellChanged = () => scheduleRefresh();

  if (mediaDevices) {
    mediaDevices.addEventListener("devicechange", onDeviceChange);
    void refresh();
    if ((options.pollMs ?? 0) > 0) {
      pollTimer = setInterval(() => void refresh(), options.pollMs);
    }
  }
  if (events) {
    events.addEventListener(OUTPUT_DEVICE_LOST_EVENT, onShellDisconnect);
    events.addEventListener(OUTPUT_DEVICE_CHANGED_EVENT, onShellChanged);
  }
  if (options.tauriListen) {
    void Promise.resolve(options.tauriListen(OUTPUT_DEVICE_LOST_EVENT, onShellDisconnect))
      .then((value) => {
        if (typeof value !== "function") return;
        // The component may have unmounted while the bridge was resolving.
        // Nobody will run the cleanup again, so release the listener here.
        if (disposed) {
          (value as () => void)();
          return;
        }
        unlisten = value as () => void;
      })
      .catch(() => {
        // Older shells may not expose the event bridge; the DOM event stays.
      });
  }

  return () => {
    disposed = true;
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    if (pollTimer !== null) clearInterval(pollTimer);
    mediaDevices?.removeEventListener("devicechange", onDeviceChange);
    events?.removeEventListener(OUTPUT_DEVICE_LOST_EVENT, onShellDisconnect);
    events?.removeEventListener(OUTPUT_DEVICE_CHANGED_EVENT, onShellChanged);
    unlisten?.();
  };
}
