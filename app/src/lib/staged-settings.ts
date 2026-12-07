import type { WrappedTransferFields } from "./wrapped-transfer";

/**
 * The settings bundle this device offers a paired device: its API key, audio
 * settings, per-song remixes and listening history.
 *
 * They live in the browser, so every open Turkify page hands the server a
 * validated copy (PUT /api/device-keys) and keeps it current. It stays in
 * memory until the server stops and is only ever read through the pairing
 * gate, so it leaves this machine only while sharing is open.
 *
 * Held on globalThis rather than in a module variable: the route that stores
 * it and the code that serves it can be compiled into separate bundles, each
 * with its own copy of this module.
 */
export interface StagedBundle extends WrappedTransferFields {
  youtube?: { apiKey: string };
  audioFormat?: "aac" | "opus";
  eq?: number[];
  remix?: { speed: number; reverb: number; bass: number };
  trackRemix?: Record<string, { speed: number; reverb: number; bass: number }>;
  history?: Record<string, { count: number; lastPlayed: number }>;
}

const stageGlobal = globalThis as typeof globalThis & {
  __turkifyStagedSettings?: StagedBundle;
};

export function stagedSettings(): StagedBundle | null {
  return stageGlobal.__turkifyStagedSettings ?? null;
}

export function stageSettings(bundle: StagedBundle): void {
  stageGlobal.__turkifyStagedSettings = bundle;
}

/** Nothing left to offer: a key removed here must stop leaving with the next pull. */
export function clearStagedSettings(): void {
  delete stageGlobal.__turkifyStagedSettings;
}
