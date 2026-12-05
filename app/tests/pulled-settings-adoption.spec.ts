import { expect, test } from "@playwright/test";

const bundle = {
  audioFormat: "aac",
  eq: [5, 6, 3, -1, -6, -10, -17, -20],
  remix: { speed: 0.9, reverb: 0.2, bass: 0.1 },
};

const noStoredChoices = { youtube: false, audioFormat: false, eq: false, remix: false };
const allStoredChoices = { youtube: true, audioFormat: true, eq: true, remix: true };

async function adoptionModule() {
  return await import("../src/lib/pulled-settings").catch(() => null);
}

test("a stored flat EQ wins over an old pulled bundle", async () => {
  const module = await adoptionModule();
  expect(module, "pulled-settings adoption planner must exist").not.toBeNull();
  if (!module) return;
  const plan = module.planPulledSettingsAdoption(bundle, null, {
    ...noStoredChoices,
    eq: true,
  });
  expect(plan.apply.eq).toBe(false);
});

test("a new bundle fills only missing choices once", async () => {
  const module = await adoptionModule();
  expect(module).not.toBeNull();
  if (!module) return;
  const first = module.planPulledSettingsAdoption(bundle, null, noStoredChoices);
  expect(first.isNew).toBe(true);
  expect(first.apply).toEqual({
    youtube: true,
    audioFormat: true,
    eq: true,
    remix: true,
  });
  const second = module.planPulledSettingsAdoption(bundle, first.fingerprint, noStoredChoices);
  expect(second.isNew).toBe(false);
  expect(second.apply).toEqual({ youtube: false, audioFormat: false, eq: false, remix: false });
});

test("stored default format and remix choices are not treated as blanks", async () => {
  const module = await adoptionModule();
  expect(module).not.toBeNull();
  if (!module) return;
  const plan = module.planPulledSettingsAdoption(bundle, null, allStoredChoices);
  expect(plan.apply).toEqual({ youtube: false, audioFormat: false, eq: false, remix: false });
});

test("a changed bundle is new but still cannot overwrite stored choices", async () => {
  const module = await adoptionModule();
  expect(module).not.toBeNull();
  if (!module) return;
  const first = module.planPulledSettingsAdoption(bundle, null, noStoredChoices);
  const changed = { ...bundle, eq: [...bundle.eq].reverse() };
  const second = module.planPulledSettingsAdoption(changed, first.fingerprint, allStoredChoices);
  expect(second.isNew).toBe(true);
  expect(second.apply).toEqual({ youtube: false, audioFormat: false, eq: false, remix: false });
});

test("packet fingerprints ignore object key order and never contain API keys", async () => {
  const module = await adoptionModule();
  expect(module).not.toBeNull();
  if (!module) return;
  const secret = "test-secret-key-value-not-a-real-credential";
  const left = { youtube: { apiKey: secret }, eq: bundle.eq, audioFormat: "aac" };
  const right = { audioFormat: "aac", eq: bundle.eq, youtube: { apiKey: secret } };
  const fingerprint = module.fingerprintPulledSettings(left);
  expect(fingerprint).toBe(module.fingerprintPulledSettings(right));
  expect(fingerprint).not.toContain(secret);
  expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
});

test("marker storage reports write failures instead of claiming adoption", async () => {
  const module = await adoptionModule();
  expect(module).not.toBeNull();
  if (!module) return;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: { setItem() { throw new Error("quota"); } } },
  });
  try {
    expect(module.markPulledSettingsAdopted("0123456789abcdef")).toBe(false);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("marker storage round-trips a packet fingerprint", async () => {
  const module = await adoptionModule();
  expect(module).not.toBeNull();
  if (!module) return;
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem(key: string) { return values.get(key) ?? null; },
        setItem(key: string, value: string) { values.set(key, value); },
      },
    },
  });
  try {
    expect(module.readPulledSettingsFingerprint()).toBeNull();
    expect(module.markPulledSettingsAdopted("0123456789abcdef")).toBe(true);
    expect(module.readPulledSettingsFingerprint()).toBe("0123456789abcdef");
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("adoption waits for both audio-format and player settings hydration", async () => {
  const module = await adoptionModule();
  expect(module).not.toBeNull();
  if (!module) return;
  expect(module.pulledSettingsReady({ keysReady: true, formatHydrated: false, playerHydrated: true })).toBe(false);
  expect(module.pulledSettingsReady({ keysReady: true, formatHydrated: true, playerHydrated: false })).toBe(false);
  expect(module.pulledSettingsReady({ keysReady: true, formatHydrated: true, playerHydrated: true })).toBe(true);
});
