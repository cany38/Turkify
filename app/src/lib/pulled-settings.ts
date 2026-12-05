export const PULLED_SETTINGS_ADOPTED_KEY = "turkify:pulled-settings-adopted:v1";

export interface PulledSettingPresence {
  youtube: boolean;
  audioFormat: boolean;
  eq: boolean;
  remix: boolean;
}

export interface PulledSettingsPlan {
  fingerprint: string | null;
  isNew: boolean;
  apply: PulledSettingPresence;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = canonicalize(source[key]);
      if (item !== undefined) out[key] = item;
    }
    return out;
  }
  return value;
}

/**
 * A compact identity for one pulled packet, not a security signature.
 * Hashing keeps API keys and listening history out of the adoption marker.
 */
export function fingerprintPulledSettings(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const canonical = JSON.stringify(canonicalize(value));
  if (!canonical) return null;
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (const byte of new TextEncoder().encode(canonical)) {
    left = Math.imul(left ^ byte, 0x01000193);
    right = Math.imul(right ^ byte, 0x85ebca6b);
    right = (right << 13) | (right >>> 19);
  }
  return `${(left >>> 0).toString(16).padStart(8, "0")}${(right >>> 0).toString(16).padStart(8, "0")}`;
}

const none: PulledSettingPresence = { youtube: false, audioFormat: false, eq: false, remix: false };

export function planPulledSettingsAdoption(
  bundle: unknown,
  previousFingerprint: string | null,
  stored: PulledSettingPresence,
): PulledSettingsPlan {
  const fingerprint = fingerprintPulledSettings(bundle);
  const isNew = fingerprint !== null && fingerprint !== previousFingerprint;
  return {
    fingerprint,
    isNew,
    apply: isNew
      ? {
          youtube: !stored.youtube,
          audioFormat: !stored.audioFormat,
          eq: !stored.eq,
          remix: !stored.remix,
        }
      : { ...none },
  };
}

export function readPulledSettingsFingerprint(): string | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const value = window.localStorage.getItem(PULLED_SETTINGS_ADOPTED_KEY);
    return value && /^[0-9a-f]{16}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function markPulledSettingsAdopted(fingerprint: string): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(PULLED_SETTINGS_ADOPTED_KEY, fingerprint);
    return true;
  } catch {
    return false;
  }
}

export function pulledSettingsReady(input: {
  keysReady: boolean;
  formatHydrated: boolean;
  playerHydrated: boolean;
}): boolean {
  return input.keysReady && input.formatHydrated && input.playerHydrated;
}
