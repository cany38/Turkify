import { Capacitor } from "@capacitor/core";

/**
 * One place that answers "what kind of runtime is this page in".
 *
 * The desktop builds answer to a real server: the page can download, stream
 * through /api/stream and manage files. The Android build downloads natively.
 * The iOS build now does the same: the shared Python downloader is embedded
 * in the app, so download controls show and playback downloads first. The
 * paired computer is only the fallback for a build without it.
 */
export const IS_NATIVE = Capacitor.isNativePlatform();
export const PLATFORM = Capacitor.getPlatform();
export const IS_IOS_NATIVE = IS_NATIVE && PLATFORM === "ios";
export const IS_ANDROID_NATIVE = IS_NATIVE && PLATFORM === "android";
/** Whether this runtime can download a track onto its own storage. */
export const CAN_DOWNLOAD = true;
