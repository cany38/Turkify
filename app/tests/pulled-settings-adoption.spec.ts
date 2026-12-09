import { expect, test } from "@playwright/test";
import { fingerprintPulledSettings, markPulledSettingsAdopted, planPulledSettingsAdoption, pulledSettingsReady } from "../src/lib/pulled-settings";

const bundle = { audioFormat: "aac", eq: [5, 6, 3, -1, -6, -10, -17, -20], remix: { speed: 0.9, reverb: 0.2, bass: 0.1 } };
const blanks = { youtube: false, audioFormat: false, eq: false, remix: false };
const chosen = { youtube: true, audioFormat: true, eq: true, remix: true };

test("stored flat/default choices win and a new packet fills blanks only once", () => {
  const flat = planPulledSettingsAdoption(bundle, null, { ...blanks, eq: true });
  expect(flat.apply.eq).toBe(false);
  const first = planPulledSettingsAdoption(bundle, null, blanks);
  expect(first.apply).toEqual({ youtube: true, audioFormat: true, eq: true, remix: true });
  expect(planPulledSettingsAdoption(bundle, first.fingerprint, blanks).apply).toEqual({ youtube: false, audioFormat: false, eq: false, remix: false });
  expect(planPulledSettingsAdoption(bundle, null, chosen).apply).toEqual({ youtube: false, audioFormat: false, eq: false, remix: false });
});

test("changed packets re-arm without overwriting and fingerprints hide keys", () => {
  const first = planPulledSettingsAdoption(bundle, null, blanks);
  expect(planPulledSettingsAdoption({ ...bundle, eq: [...bundle.eq].reverse() }, first.fingerprint, chosen).isNew).toBe(true);
  const secret = "test-secret-not-a-real-key";
  const left = { youtube: { apiKey: secret }, eq: bundle.eq };
  const right = { eq: bundle.eq, youtube: { apiKey: secret } };
  expect(fingerprintPulledSettings(left)).toBe(fingerprintPulledSettings(right));
  expect(fingerprintPulledSettings(left)).not.toContain(secret);
});

test("marker failures are honest and adoption waits for hydration", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { setItem() { throw new Error("quota"); } } } });
  try {
    expect(markPulledSettingsAdopted("0123456789abcdef")).toBe(false);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
  expect(pulledSettingsReady({ keysReady: true, formatHydrated: false, playerHydrated: true })).toBe(false);
  expect(pulledSettingsReady({ keysReady: true, formatHydrated: true, playerHydrated: false })).toBe(false);
  expect(pulledSettingsReady({ keysReady: true, formatHydrated: true, playerHydrated: true })).toBe(true);
});
