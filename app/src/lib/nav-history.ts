"use client";

import { useEffect, useRef } from "react";

/**
 * One back stack for the phone app (R8b).
 *
 * Every level the UI opens — a tab, a playlist detail, the full-screen player,
 * a video, a sheet, a menu, a confirm dialog — is pushed here. Back (the
 * browser button, the Android bridge, the iOS edge swipe) closes exactly the
 * top level and nothing else: the level's own close handler runs, so it leaves
 * the screen the same way its close button does.
 *
 * Every level owns one History entry. The root also keeps a guard entry so a
 * browser back at Home cannot leave the app. Android asks the same stack and
 * only moves the task to recents when no level remains. A level closed with
 * its own button consumes its own entry, leaving no ghost behind.
 */

type Close = () => void;

interface NavLayer {
  id: string;
  historyKey: string;
  close: Close;
}

const layers: NavLayer[] = [];
const GUARD_KEY = "turkifyNavGuard";
const NAV_KEY = "turkifyNavLayer";

let installed = false;
let sequence = 0;
let expectedPop = 0;
let pendingBacks = 0;
let backScheduled = false;

function isBrowser(): boolean {
  return typeof window !== "undefined";
}

function currentState(): Record<string, unknown> {
  const state: unknown = window.history.state;
  return typeof state === "object" && state !== null ? { ...(state as Record<string, unknown>) } : {};
}

/**
 * Puts the guard entry on top of the current one. The existing state is kept
 * (Next's router writes its own keys there) and only our flag is added.
 */
function pushGuard(): void {
  if (!isBrowser()) return;
  try {
    const state = currentState();
    delete state[NAV_KEY];
    window.history.pushState({ ...state, [GUARD_KEY]: true }, "");
  } catch {
    // A locked-down WebView may refuse pushState; native back still works.
  }
}

function stepHistoryBack(): void {
  if (!isBrowser() || typeof window.history.back !== "function") return;
  pendingBacks += 1;
  if (backScheduled) return;
  backScheduled = true;
  // React can close a menu and open its confirmation in the same commit. Let
  // that push replace the closed entry instead of racing an asynchronous back.
  queueMicrotask(() => {
    backScheduled = false;
    const count = pendingBacks;
    pendingBacks = 0;
    if (count === 0) return;
    // One history.go(-count) produces one popstate, no matter how many
    // entries it crosses; each separately scheduled back step produces its
    // own. Count them so a delayed burst cannot fall through to the stack.
    expectedPop += 1;
    if (count === 1) window.history.back();
    else window.history.go(-count);
  });
}

/** Closes the top level. `false` means the stack was already empty (the root). */
export function turkifyBack(): boolean {
  const top = layers.pop();
  if (!top) return false;
  try {
    top.close();
  } catch {
    // A component that already unmounted must never wedge the stack.
  }
  stepHistoryBack();
  return true;
}

/**
 * Registers an open level and its close handler. Returns the release function
 * the caller runs when its own close path already ran (button, Escape, tap
 * outside), so the user's next back press goes one level down, not two.
 */
export function pushNavLayer(id: string, close: Close): () => void {
  installNavHistory();
  sequence += 1;
  const layer: NavLayer = { id, close, historyKey: `${id}:${sequence}` };
  layers.push(layer);
  try {
    const state = { ...currentState(), [GUARD_KEY]: true, [NAV_KEY]: layer.historyKey };
    if (pendingBacks > 0) {
      pendingBacks -= 1;
      window.history.replaceState(state, "");
    } else {
      window.history.pushState(state, "");
    }
  } catch {
    // The logical stack remains usable by the native bridge.
  }
  return () => {
    const index = layers.indexOf(layer);
    if (index < 0) return;
    const top = index === layers.length - 1;
    layers.splice(index, 1);
    // React has already applied the button's close. Only consume its entry;
    // running close again could repeat a destructive confirmation.
    if (top) stepHistoryBack();
  };
}

function onPopState(): void {
  // A button or the native bridge already closed this layer synchronously.
  if (expectedPop > 0) {
    expectedPop -= 1;
    return;
  }
  const top = layers.pop();
  if (top) {
    try {
      top.close();
    } catch {
      // A stale component cannot block the remaining browser history.
    }
    return;
  }
  // Keep the root guard: browser back at Home stays in the app, while the
  // native bridge returns false and MainActivity moves the task to recents.
  pushGuard();
}

const EDGE_PX = 20;
const SWIPE_PX = 80;

/** A slider's thumb, the video drag and the EQ bars own their touch. */
function startsOnControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest(
    'input[type="range"], [role="slider"], [data-no-back-swipe], [data-no-nav-swipe]',
  ) !== null;
}

/**
 * iOS has no system back gesture outside Safari, so the installed app gets
 * its own: a horizontal drag from the left edge. It only counts when it is
 * clearly sideways, so scrolling with the thumb never goes back, and it is
 * off inside Android, where the system gesture already asks the app.
 */
function edgeSwipeWanted(): boolean {
  if (!isBrowser()) return false;
  const standaloneNavigator = window.navigator as Navigator & { standalone?: boolean };
  if (standaloneNavigator.standalone === true) return true;
  if (window.matchMedia?.("(display-mode: standalone)")?.matches === true) return true;
  const capacitor = (window as Window & { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  return capacitor?.getPlatform?.() === "ios";
}

function installEdgeSwipe(): void {
  if (!edgeSwipeWanted()) return;
  let start: { x: number; y: number; blocked: boolean } | null = null;
  const begin = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!touch || touch.clientX > EDGE_PX) {
      start = null;
      return;
    }
    start = { x: touch.clientX, y: touch.clientY, blocked: startsOnControl(event.target) };
  };
  const finish = (event: TouchEvent) => {
    const from = start;
    start = null;
    if (!from || from.blocked) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - from.x;
    const dy = Math.abs(touch.clientY - from.y);
    if (dx < SWIPE_PX || dx <= dy * 1.5) return;
    turkifyBack();
  };
  const cancel = () => {
    start = null;
  };
  window.addEventListener("touchstart", begin, { passive: true, capture: true });
  window.addEventListener("touchend", finish, { passive: true, capture: true });
  window.addEventListener("touchcancel", cancel, { passive: true, capture: true });
}

/**
 * Called once when the app mounts. Puts the guard entry in place and exposes
 * the bridge the Android shell asks before it moves the task to the back.
 */
export function installNavHistory(): void {
  if (!isBrowser() || installed) return;
  installed = true;
  pushGuard();
  window.addEventListener("popstate", onPopState);
  window.__turkifyBack = () => turkifyBack();
  installEdgeSwipe();
}

declare global {
  interface Window {
    /** Android's back callback asks this; true = the app handled it. */
    __turkifyBack?: () => boolean;
  }
}

/**
 * Keeps one level pushed while `active` is true. The close handler is read
 * through a ref refreshed after each render, so a re-render never re-pushes
 * the level and back always runs the latest close path.
 */
export function useNavLayer(id: string, active: boolean, close: Close): void {
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });
  useEffect(() => {
    if (!active) return;
    return pushNavLayer(id, () => closeRef.current());
  }, [id, active]);
}
