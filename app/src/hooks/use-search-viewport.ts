"use client";

import { useEffect, useState, type RefObject } from "react";

type ViewportWindow = Window & { __turkifyImeVisible?: boolean };

export function scrollBehaviorForMotionPreference(reduceMotion: boolean): ScrollBehavior {
  return reduceMotion ? "auto" : "smooth";
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) {
    return (
      !target.readOnly &&
      !target.disabled &&
      target.type !== "checkbox" &&
      target.type !== "radio" &&
      target.type !== "button" &&
      target.type !== "submit" &&
      target.type !== "reset"
    );
  }
  return false;
}

function readViewportHeight(): number {
  return window.visualViewport ? window.visualViewport.height : window.innerHeight;
}

function orientationKey(): "portrait" | "landscape" {
  return window.innerWidth > window.innerHeight ? "landscape" : "portrait";
}

function detectVirtualKeyboardOpen(baselines: Record<"portrait" | "landscape", number>): boolean {
  if (typeof window === "undefined") return false;
  // Mobile layout rules apply below Tailwind `md` (768px).
  if (window.innerWidth >= 768) return false;

  const win = window as ViewportWindow;
  if (typeof win.__turkifyImeVisible === "boolean") return win.__turkifyImeVisible;

  const vv = window.visualViewport;
  const currentHeight = readViewportHeight();
  const key = orientationKey();
  if (!baselines[key] || currentHeight > baselines[key]) {
    baselines[key] = currentHeight;
  }

  // iOS Safari shrinks visualViewport relative to innerHeight; Android Chrome
  // (adjustResize) shrinks both together relative to the resting baseline height.
  const active = document.activeElement;
  const searchPanelActive = active instanceof HTMLElement && Boolean(active.closest("#search-tabpanel"));
  // A pinch or browser zoom shrinks visualViewport without touching innerHeight;
  // that is not a keyboard, so the shrink test only counts at scale 1.
  const zoomed = Boolean(vv && vv.scale > 1.01);
  const visualShrink = Boolean(vv && !zoomed && vv.height < window.innerHeight * 0.85);
  const baselineShrink = !zoomed && (isEditableElement(active) || searchPanelActive) && baselines[key] - currentHeight > 120;
  return visualShrink || baselineShrink;
}

/**
 * Tracks whether an on-screen virtual keyboard is currently open on compact
 * viewports so fixed bottom bars can step aside behind the keyboard.
 */
export function useVirtualKeyboardOpen(): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    const baselines: Record<"portrait" | "landscape", number> = {
      portrait: 0,
      landscape: 0,
    };
    let timer: number | undefined;

    const update = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      setKeyboardOpen(detectVirtualKeyboardOpen(baselines));
    };
    const scheduleUpdate = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof HTMLElement && next.closest("#search-tabpanel")) return;
      if (timer !== undefined) window.clearTimeout(timer);
      // Let pointer/tap actions inside the search bar complete before restoring header height.
      timer = window.setTimeout(update, 120);
    };

    update();
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener("resize", update);
      vv.addEventListener("scroll", update);
    }
    window.addEventListener("resize", update);
    window.addEventListener("focusin", update);
    window.addEventListener("focusout", scheduleUpdate);
    window.addEventListener("turkify-ime", update);

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      if (vv) {
        vv.removeEventListener("resize", update);
        vv.removeEventListener("scroll", update);
      }
      window.removeEventListener("resize", update);
      window.removeEventListener("focusin", update);
      window.removeEventListener("focusout", scheduleUpdate);
      window.removeEventListener("turkify-ime", update);
    };
  }, []);

  return keyboardOpen;
}

/**
 * Listens to window.visualViewport resize and scroll events so search suggestions
 * stay visible above the mobile virtual keyboard, avoiding off-screen overflow.
 */
export function useSearchViewport(
  isOpen: boolean,
  containerRef: RefObject<HTMLElement | null>,
): {
  maxHeight: number | undefined;
  keyboardOpen: boolean;
} {
  const keyboardOpen = useVirtualKeyboardOpen();
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!isOpen) return;

    const update = () => {
      const el = containerRef.current;
      if (!el) return;

      const rect = el.getBoundingClientRect();
      const vv = window.visualViewport;
      const viewportHeight = vv ? vv.height : window.innerHeight;
      const viewportTop = vv ? vv.offsetTop : 0;

      // Space available between the bottom of the search container and the bottom of visual viewport.
      const bottomInViewport = rect.bottom - viewportTop;
      const spaceBelow = viewportHeight - bottomInViewport - 12;

      // Clamp between min 120px and max 320px.
      const clamped = Math.max(120, Math.min(320, Math.floor(spaceBelow)));
      setMaxHeight(clamped);

      // Keep search bar inside the visible viewport when virtual keyboard is open.
      if (keyboardOpen && (rect.top < viewportTop || rect.bottom > viewportTop + viewportHeight)) {
        const reduceMotion = typeof window.matchMedia === "function"
          && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ block: "nearest", behavior: scrollBehaviorForMotionPreference(reduceMotion) });
      }
    };

    update();

    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener("resize", update);
      vv.addEventListener("scroll", update);
    }
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, { passive: true });

    return () => {
      if (vv) {
        vv.removeEventListener("resize", update);
        vv.removeEventListener("scroll", update);
      }
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update);
    };
  }, [isOpen, containerRef, keyboardOpen]);

  // Closed means nothing is measured: report the reset maxHeight as derived
  // state instead of writing it back through an effect. The keyboard flag is
  // not gated on `isOpen`: the shell needs it while the input is focused even
  // with the suggestion list closed.
  return {
    maxHeight: isOpen ? maxHeight : undefined,
    keyboardOpen,
  };
}
