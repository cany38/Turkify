import { expect, test } from "@playwright/test";

import {
  attachAudioOutputGuard,
  audioOutputSnapshot,
  diffAudioOutputs,
  pauseIfPlaying,
  shouldPauseForOutputChange,
  type AudioOutputDeviceLike,
} from "../src/lib/audio-output-guard";

type Listener = () => void;

class FakeEmitter {
  private listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener): void {
    const bucket = this.listeners.get(type) ?? new Set<Listener>();
    bucket.add(listener);
    this.listeners.set(type, bucket);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

class FakeMediaDevices extends FakeEmitter {
  devices: AudioOutputDeviceLike[];

  constructor(devices: AudioOutputDeviceLike[]) {
    super();
    this.devices = devices;
  }

  async enumerateDevices(): Promise<AudioOutputDeviceLike[]> {
    return this.devices.map((device) => ({ ...device }));
  }
}

const output = (deviceId: string): AudioOutputDeviceLike => ({ kind: "audiooutput", deviceId });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeAudio(paused = false) {
  return {
    paused,
    pauses: 0,
    pause() {
      this.pauses += 1;
      this.paused = true;
    },
  };
}

test("a removed headphone or Bluetooth output pauses a playing element immediately", async () => {
  const audio = fakeAudio();
  const devices = new FakeMediaDevices([output("speaker"), output("headphones")]);
  const cleanup = attachAudioOutputGuard({
    mediaDevices: devices as unknown as Pick<MediaDevices, "addEventListener" | "removeEventListener" | "enumerateDevices">,
    events: new FakeEmitter() as unknown as Pick<EventTarget, "addEventListener" | "removeEventListener">,
    onOutputLost: () => {
      pauseIfPlaying(audio);
    },
  });
  await wait(20);

  devices.devices = [output("speaker")];
  devices.emit("devicechange");
  await wait(260);

  expect(audio.pauses).toBe(1);
  expect(audio.paused).toBe(true);
  cleanup();
});

test("a newly plugged output device alone never pauses playback", async () => {
  const audio = fakeAudio();
  const devices = new FakeMediaDevices([output("speaker")]);
  const cleanup = attachAudioOutputGuard({
    mediaDevices: devices as unknown as Pick<MediaDevices, "addEventListener" | "removeEventListener" | "enumerateDevices">,
    events: new FakeEmitter() as unknown as Pick<EventTarget, "addEventListener" | "removeEventListener">,
    onOutputLost: () => {
      pauseIfPlaying(audio);
    },
  });
  await wait(20);

  devices.devices = [output("speaker"), output("bluetooth-headset")];
  devices.emit("devicechange");
  await wait(260);

  expect(audio.pauses).toBe(0);
  expect(audio.paused).toBe(false);
  cleanup();
});

test("an output removed while already paused never starts sound", async () => {
  const audio = fakeAudio(true);
  const devices = new FakeMediaDevices([output("speaker"), output("headphones")]);
  const cleanup = attachAudioOutputGuard({
    mediaDevices: devices as unknown as Pick<MediaDevices, "addEventListener" | "removeEventListener" | "enumerateDevices">,
    events: new FakeEmitter() as unknown as Pick<EventTarget, "addEventListener" | "removeEventListener">,
    onOutputLost: () => {
      pauseIfPlaying(audio);
    },
  });
  await wait(20);

  devices.devices = [output("speaker")];
  devices.emit("devicechange");
  await wait(260);

  expect(audio.pauses).toBe(0);
  expect(audio.paused).toBe(true);
  cleanup();
});

test("the default route switching away from a removed output counts as a removal", () => {
  const previous = audioOutputSnapshot([output("default"), output("USB DAC")]);
  const next = audioOutputSnapshot([output("speaker")]);
  expect(previous.defaultId).toBe("default");
  expect(diffAudioOutputs(previous, next).removed).toEqual(["USB DAC", "default"]);
  expect(shouldPauseForOutputChange(previous, next)).toBe(true);
});

test("the first snapshot is only a baseline, and an unchanged list never repeats a pause", async () => {
  const audio = fakeAudio();
  const devices = new FakeMediaDevices([output("speaker")]);
  const cleanup = attachAudioOutputGuard({
    mediaDevices: devices as unknown as Pick<MediaDevices, "addEventListener" | "removeEventListener" | "enumerateDevices">,
    events: new FakeEmitter() as unknown as Pick<EventTarget, "addEventListener" | "removeEventListener">,
    onOutputLost: () => {
      pauseIfPlaying(audio);
    },
  });
  await wait(20);
  expect(audio.pauses).toBe(0);

  devices.emit("devicechange");
  await wait(260);
  expect(audio.pauses).toBe(0);
  cleanup();
});

test("a shell disconnect event pauses even when device ids stay anonymous", async () => {
  const audio = fakeAudio();
  const events = new FakeEmitter();
  const cleanup = attachAudioOutputGuard({
    onOutputLost: () => {
      pauseIfPlaying(audio);
    },
    events: events as unknown as Pick<EventTarget, "addEventListener" | "removeEventListener">,
  });
  await wait(10);

  events.emit("turkify:audio-output-disconnected");
  expect(audio.pauses).toBe(1);
  cleanup();
});

test("cleanup removes both the device listener and the shell listener", async () => {
  const audio = fakeAudio();
  const devices = new FakeMediaDevices([output("speaker")]);
  const events = new FakeEmitter();
  const cleanup = attachAudioOutputGuard({
    mediaDevices: devices as unknown as Pick<MediaDevices, "addEventListener" | "removeEventListener" | "enumerateDevices">,
    events: events as unknown as Pick<EventTarget, "addEventListener" | "removeEventListener">,
    onOutputLost: () => {
      pauseIfPlaying(audio);
    },
  });
  await wait(20);
  cleanup();

  devices.devices = [];
  devices.emit("devicechange");
  events.emit("turkify:audio-output-disconnected");
  await wait(260);
  expect(audio.pauses).toBe(0);
});

test("an unlisten that resolves after cleanup is released immediately", async () => {
  let releaseListen: (value: unknown) => void = () => {};
  const pending = new Promise((resolve) => {
    releaseListen = resolve;
  });
  let unlistened = 0;
  const cleanup = attachAudioOutputGuard({
    onOutputLost: () => {},
    tauriListen: () => pending,
  });

  cleanup();
  releaseListen(() => {
    unlistened += 1;
  });
  await wait(0);

  expect(unlistened).toBe(1);
});
