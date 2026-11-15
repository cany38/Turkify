"use client";

import { useEffect, useState, type RefObject } from "react";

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
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;

    const update = () => {
      const el = containerRef.current;
      if (!el) return;

      const rect = el.getBoundingClientRect();
      const vv = window.visualViewport;
      const viewportHeight = vv ? vv.height : window.innerHeight;
      const viewportTop = vv ? vv.offsetTop : 0;

      // Detect virtual keyboard opening: visualViewport height significantly smaller than window.innerHeight
      const isKb = Boolean(vv && vv.height < window.innerHeight * 0.85);
      setKeyboardOpen(isKb);

      // Space available between the bottom of the search container and the bottom of visual viewport
      const bottomInViewport = rect.bottom - viewportTop;
      const spaceBelow = viewportHeight - bottomInViewport - 12;

      // Clamp between min 120px and max 320px
      const clamped = Math.max(120, Math.min(320, Math.floor(spaceBelow)));
      setMaxHeight(clamped);

      // If keyboard opened and container is out of view, gently bring container into view
      if (isKb && (rect.top < 0 || rect.bottom > viewportHeight)) {
        el.scrollIntoView({ block: "nearest", behavior: "smooth" });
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
  }, [isOpen, containerRef]);

  // Closed means nothing is measured: report the reset values as derived state
  // instead of writing them back through an effect.
  return {
    maxHeight: isOpen ? maxHeight : undefined,
    keyboardOpen: isOpen ? keyboardOpen : false,
  };
}
