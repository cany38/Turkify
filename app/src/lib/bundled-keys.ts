import type { SpotifyKeys, YoutubeKey } from "./types";

interface BundledKeys {
  spotify?: SpotifyKeys;
  youtube?: YoutubeKey;
}

// Replaced at build time by vite.mobile.config.mts. Only the "with API"
// Android build (TURKIFY_WITH_API=1) fills it; Next builds never define it.
declare const __TURKIFY_BUNDLED_KEYS__: BundledKeys | null | undefined;

/** Keys baked into the build; stand in for keys the user never typed. */
export const BUNDLED_KEYS: BundledKeys | null =
  typeof __TURKIFY_BUNDLED_KEYS__ === "undefined" ? null : __TURKIFY_BUNDLED_KEYS__;
