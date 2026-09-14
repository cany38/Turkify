import { Capacitor } from "@capacitor/core";

/**
 * One place that answers "what kind of runtime is this page in".
 *
 * The desktop builds answer to a real server: the page can download, stream
 * through /api/stream and manage files. The Android build downloads natively.
 * The iOS build has no downloader (Apple gives it no way to embed one) - it
 * plays its transferred library offline and streams everything else through
 * the paired computer, so download controls hide and playback finds the
 * computer first.
 */
export const IS_NATIVE = Capacitor.isNativePlatform();
export const PLATFORM = Capacitor.getPlatform();
export const IS_IOS_NATIVE = IS_NATIVE && PLATFORM === "ios";
export const IS_ANDROID_NATIVE = IS_NATIVE && PLATFORM === "android";
/** Whether this runtime can download a track onto its own storage. */
export const CAN_DOWNLOAD = !IS_IOS_NATIVE;
