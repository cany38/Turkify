"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * A handler whose identity never changes, always calling the latest one. The
 * player redraws the app four times a second while a song plays, so this keeps
 * a memoized child's props steady and lets it skip those redraws. The latest
 * handler is kept in a layout effect, so it is refreshed before the frame
 * paints: a click never reaches the handler from the render before.
 *
 * The handler may be absent (a card with no like or download action passes
 * nothing), and the returned callback then does nothing.
 */
export function useStableHandler<A extends unknown[]>(
  handler: ((...args: A) => void) | undefined,
): (...args: A) => void {
  const ref = useRef(handler);
  useLayoutEffect(() => {
    ref.current = handler;
  });
  return useCallback((...args: A) => ref.current?.(...args), []);
}
