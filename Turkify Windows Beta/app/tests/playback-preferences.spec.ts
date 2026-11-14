import { expect, test } from "@playwright/test";

import {
  loadRepeatMode,
  loadShuffleMode,
  REPEAT_KEY,
  saveRepeatMode,
  saveShuffleMode,
  SHUFFLE_KEY,
} from "../src/lib/smart-queue";

test("shuffle and repeat preferences survive a storage round trip", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });

  try {
    saveShuffleMode("smart");
    saveRepeatMode("context");
    expect(values.get(SHUFFLE_KEY)).toBe("smart");
    expect(values.get(REPEAT_KEY)).toBe("context");
    expect(loadShuffleMode()).toBe("smart");
    expect(loadRepeatMode()).toBe("context");
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("invalid saved playback preferences fall back to off", () => {
  const values = new Map<string, string>([
    [SHUFFLE_KEY, "invalid"],
    [REPEAT_KEY, "invalid"],
  ]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });

  try {
    expect(loadShuffleMode()).toBe("off");
    expect(loadRepeatMode()).toBe("off");
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
