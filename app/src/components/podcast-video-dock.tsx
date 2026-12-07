"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import type { Track } from "../lib/types";
import { formatDuration } from "../data/tracks";
import { useI18n } from "./locale-provider";
import { useNavLayer } from "../lib/nav-history";
import {
  Back10Icon,
  ExitFullscreenIcon,
  ExpandIcon,
  Forward10Icon,
  FullscreenIcon,
  PauseIcon,
  PipIcon,
  PlayIcon,
  ShrinkIcon,
} from "./icons";
import {
  BAR_ROOM_FALLBACK,
  EDGE_GAP,
  EXPANDED_MAX_WIDTH,
  EXPANDED_MIN_ROOM,
  PodcastVideoTouchLayer,
  SIDE_GAP,
  TOP_GAP,
  touchVideoBox,
  type TouchVideoMode,
} from "./podcast-video-touch";

/** Keeps the browser's grey play-icon placeholder off an empty player. */
const BLANK_POSTER = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
/** Seek step of the forward/back buttons, in seconds. */
const SEEK_STEP = 10;
/** How far the picture may drift from the sound before it is pulled back. */
const MAX_DRIFT = 0.6;
/** How long the controls stay after the last mouse move, in every mode. */
const CONTROLS_HIDE_MS = 1960;
/** A click waits this long for a possible second one before it acts. */
const CLICK_DELAY_MS = 200;
/** How long the double-click seek flash stays on screen. */
const FLASH_MS = 550;
/** Corner window size and its gap to the screen edges. */
const CORNER_WIDTH = 290;
const CORNER_MARGIN = 12;
/** Widest the centred picture gets. */
const EXPANDED_WIDTH = 960;
/** Breathing room left above and below the centred picture. */
const EXPANDED_MARGIN_Y = 160;
/** How far the corner window sits above the player bar, per layout. */
const CORNER_BOTTOM_DESKTOP = 92;
const CORNER_BOTTOM_MOBILE = 170;
/** Hover preview box on the seek bar. */
const PREVIEW_WIDTH = 160;
const PREVIEW_HEIGHT = 90;
/**
 * The one layout the picture is ever drawn at. Corner, centre and fullscreen
 * are this same box moved and scaled, so the video is never re-laid-out - it
 * only rides a transform, which is what keeps the move smooth.
 */
const BASE_WIDTH = 960;
const BASE_HEIGHT = 540;
/** Grow/shrink and fullscreen all ride this one smooth curve. */
const MORPH_TRANSITION =
  "transform 340ms cubic-bezier(0.22,0.61,0.36,1), border-radius 340ms ease, border-width 340ms ease";
/** A phone moves the picture alone: only a transform stays off the main thread. */
const TOUCH_MORPH_MS = 280;
const TOUCH_MORPH_TRANSITION = `transform ${TOUCH_MORPH_MS}ms cubic-bezier(0.22,0.61,0.36,1)`;
/** Corner radius of the centred picture on a touch screen, in screen pixels. */
const TOUCH_RADIUS = 14;
/** How long the screen gets to finish turning around a fullscreen change. */
const SCREEN_TURN_MS = 450;
/** Above the whole app: the fullscreen picture and the floating window. */
const OVER_APP_Z = 200;
/** Just over the picture, still under the player bar. */
const TOUCH_LAYER_Z = 21;
/** No hover and a coarse pointer: a finger, whatever the screen size. */
const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

const CONTROL_BUTTON =
  "pointer-events-auto flex items-center justify-center rounded-full text-white transition-colors hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-white";

interface PodcastVideoDockProps {
  track: Track | null;
  /** Where the picture comes from; null hides the window. */
  videoUrl: string | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  /** The player's remix speed; the picture must run at the same rate. */
  playbackRate: number;
  onToggle: () => void;
  onSeek: (seconds: number) => void;
  /** The system closed the floating window; the picture goes, the sound stays. */
  onPipDismissed?: () => void;
}

/** Capacitor's platform, when the page runs inside the app shell. */
function nativePlatform(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  return cap?.getPlatform?.();
}

function subscribeTouchUi(onChange: () => void): () => void {
  const query = window.matchMedia(TOUCH_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function readTouchUi(): boolean {
  return window.matchMedia(TOUCH_QUERY).matches;
}

/**
 * The small picture-in-picture window a video podcast plays in.
 *
 * It hugs the bottom-right corner, above the player bar, and mirrors the
 * audio element: the sound comes from the player, the picture here stays
 * muted and follows it. Clicking the corner window grows it to the centre of
 * the screen; the shrink button sends it back. In the big window a click
 * pauses and a double-click on a side jumps ten seconds. Fullscreen grows the
 * picture out to every edge of the screen. The controls fade in on hover,
 * dimming the picture so the white buttons stand out, and hide again after a
 * moment of stillness. Resting the pointer on the bar shows the frame there.
 * All of that is for a mouse; a finger gets PodcastVideoTouchLayer instead.
 */
export function PodcastVideoDock({
  track,
  videoUrl,
  isPlaying,
  currentTime,
  duration,
  playbackRate,
  onToggle,
  onSeek,
  onPipDismissed,
}: PodcastVideoDockProps) {
  const { t } = useI18n();
  const url = videoUrl;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const previewRef = useRef<HTMLVideoElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | undefined>(undefined);
  const clickTimerRef = useRef<number | undefined>(undefined);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const bumpRef = useRef<() => void>(() => {});
  const scrubbingRef = useRef(false);
  const previewTimeRef = useRef(0);
  const timeRef = useRef(currentTime);
  const playingRef = useRef(isPlaying);
  const rateRef = useRef(playbackRate);
  useEffect(() => {
    timeRef.current = currentTime;
    playingRef.current = isPlaying;
    rateRef.current = playbackRate;
  }, [currentTime, isPlaying, playbackRate]);

  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [expandedOffsetY, setExpandedOffsetY] = useState(0);
  const [isDraggingVideo, setIsDraggingVideo] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [scrubTime, setScrubTime] = useState(0);
  const [preview, setPreview] = useState<{ ratio: number; time: number } | null>(null);
  const [flash, setFlash] = useState<"left" | "right" | null>(null);
  const [videoFailed, setVideoFailed] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [viewport, setViewport] = useState({ w: 1280, h: 800 });
  // Android draws the whole app in a system PiP window; iOS and the browser
  // pop the video element itself out. Either way the picture leaves the page.
  const [nativePip, setNativePip] = useState(false);
  const [webPip, setWebPip] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const fingerScreen = useSyncExternalStore(subscribeTouchUi, readTouchUi, () => false);
  // A finger's picture either glides between sizes or waits out a screen turn.
  const [motion, setMotion] = useState<"none" | "morph" | "settle">("none");
  const motionTimerRef = useRef<number | undefined>(undefined);
  // The Fullscreen API does nothing in the app shells, so the page covers the
  // screen itself. Leaving keeps it covered until the screen has turned back.
  const [pageFullscreen, setPageFullscreen] = useState(false);
  const [leavingFullscreen, setLeavingFullscreen] = useState(false);
  const [barTop, setBarTop] = useState<number | null>(null);
  const platform = nativePlatform();
  const isAndroidShell = platform === "android";
  // The app shells always get it: some phones with a stylus report hover.
  const touchUi = fingerScreen || isAndroidShell || platform === "ios";
  const onPipDismissedRef = useRef(onPipDismissed);
  useEffect(() => {
    onPipDismissedRef.current = onPipDismissed;
    scrubbingRef.current = scrubbing;
  }, [onPipDismissed, scrubbing]);

  const trackId = track?.id ?? null;

  // Reset vertical drag position when leaving expanded mode.
  useEffect(() => {
    if (!expanded) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExpandedOffsetY(0);
      setIsDraggingVideo(false);
    }
  }, [expanded]);

  // The geometry is measured from the viewport, so every move animates.
  useEffect(() => {
    const update = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    update();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const startMotion = useCallback((kind: "morph" | "settle") => {
    setMotion(kind);
    window.clearTimeout(motionTimerRef.current);
    motionTimerRef.current = window.setTimeout(
      () => setMotion("none"),
      kind === "morph" ? TOUCH_MORPH_MS + 40 : SCREEN_TURN_MS,
    );
  }, []);

  // A new podcast opens small again.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    startMotion("morph");
    setExpanded(false);
    setExpandedOffsetY(0);
    setPreview(null);
    // A pending single-click must not toggle the new track's window.
    window.clearTimeout(clickTimerRef.current);
  }, [trackId, startMotion]);

  // A fresh address gets a fresh chance; a failed stream hides the window.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setVideoFailed(false);
    if (!url) {
      setPageFullscreen(false);
      setLeavingFullscreen(false);
    }
  }, [url]);

  // Mouse motion keeps the controls up; they fade on their own when it stops.
  const bump = useCallback(() => {
    setActive(true);
    window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      // A drag in progress must not take the bar away under the finger.
      if (scrubbingRef.current) {
        bumpRef.current();
        return;
      }
      // Keyboard focus inside the controls keeps them up the same way.
      if (shellRef.current?.contains(document.activeElement)) {
        bumpRef.current();
        return;
      }
      setActive(false);
      setPreview(null);
    }, CONTROLS_HIDE_MS);
  }, []);
  useEffect(() => {
    bumpRef.current = bump;
  }, [bump]);

  useEffect(
    () => () => {
      window.clearTimeout(hideTimerRef.current);
      window.clearTimeout(clickTimerRef.current);
      window.clearTimeout(flashTimerRef.current);
      window.clearTimeout(motionTimerRef.current);
    },
    [],
  );

  // Play/pause mirrors the audio element.
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (isPlaying) {
      const promise = el.play();
      if (promise && typeof promise.catch === "function") promise.catch(() => {});
    } else {
      el.pause();
    }
  }, [isPlaying, url]);

  // The picture runs at the player's speed; without this the audio speeds up
  // and the video falls behind, and the drift fix keeps yanking it forward.
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    try {
      const pitchTarget = el as unknown as {
        preservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
        mozPreservesPitch?: boolean;
      };
      pitchTarget.preservesPitch = true;
      pitchTarget.webkitPreservesPitch = true;
      pitchTarget.mozPreservesPitch = true;
      el.playbackRate = playbackRate;
    } catch {
      // ignore
    }
  }, [playbackRate, url]);

  // Pull the picture back when it drifts too far from the sound (seeks). A
  // seek still on its way is left to land: on a phone's stream it can take
  // longer than the drift limit, and restarting it froze the picture. A
  // picture that is still buffering is left alone too - its currentTime is
  // not the truth yet, and seeking it there cancels the request in flight.
  const syncPicture = useCallback(() => {
    const el = videoRef.current;
    if (!el || el.readyState < 3 || el.seeking) return;
    // Sound can outlast the picture; asking past its end would never settle.
    const target = Number.isFinite(el.duration) ? Math.min(timeRef.current, el.duration) : timeRef.current;
    if (Math.abs(el.currentTime - target) > MAX_DRIFT) {
      try {
        el.currentTime = target;
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(syncPicture, [currentTime, syncPicture]);

  // Fullscreen state follows the browser, not only our button. WebKit spells
  // the API differently, so both events and both prefixes are watched.
  useEffect(() => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    const onChange = () => {
      const full = (doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null) === shellRef.current;
      // One frame later: the browser needs to settle into (or out of) the
      // top layer first, otherwise the box jumps instead of animating.
      window.requestAnimationFrame(() => {
        setIsFullscreen(full);
        if (full) bump();
      });
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, [bump]);

  // Picture-in-picture support: the Android shell has its own window, the
  // WebKit road pops the element out, and the standard API covers the rest.
  useEffect(() => {
    const el = videoRef.current as (HTMLVideoElement & {
      webkitSupportsPresentationMode?: (mode: string) => boolean;
    }) | null;
    const webkit = Boolean(el?.webkitSupportsPresentationMode?.("picture-in-picture"));
    const standard = typeof document !== "undefined"
      && Boolean((document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled);
    setPipSupported(isAndroidShell || webkit || standard);
  }, [url, isAndroidShell]);

  // The element's own PiP state (WebKit and standard), so the button flips.
  useEffect(() => {
    const el = videoRef.current as (HTMLVideoElement & { webkitPresentationMode?: string }) | null;
    if (!el) return;
    let wasActive = false;
    const onEnter = () => {
      wasActive = true;
      setWebPip(true);
    };
    const onLeave = () => {
      wasActive = false;
      setWebPip(false);
      onPipDismissedRef.current?.();
    };
    const onPresentation = () => {
      const active = el.webkitPresentationMode === "picture-in-picture";
      setWebPip(active);
      if (!active && wasActive) onPipDismissedRef.current?.();
      wasActive = active;
    };
    el.addEventListener("enterpictureinpicture", onEnter);
    el.addEventListener("leavepictureinpicture", onLeave);
    el.addEventListener("webkitpresentationmodechanged", onPresentation);
    return () => {
      el.removeEventListener("enterpictureinpicture", onEnter);
      el.removeEventListener("leavepictureinpicture", onLeave);
      el.removeEventListener("webkitpresentationmodechanged", onPresentation);
    };
  }, [url]);

  // The Android shell reports its PiP window opening and closing.
  useEffect(() => {
    const onNativePip = (event: Event) => {
      const detail = (event as CustomEvent<{ active?: boolean; closed?: boolean }>).detail;
      if (detail?.active === true) {
        setNativePip(true);
        return;
      }
      setNativePip(false);
      if (detail?.closed === true) onPipDismissedRef.current?.();
    };
    window.addEventListener("turkify-native-pip", onNativePip);
    return () => window.removeEventListener("turkify-native-pip", onNativePip);
  }, []);

  // Leaving the app: the shell is about to float it, so the picture fills the
  // screen first and the floating window shows the video, not the app around it.
  useEffect(() => {
    const onPrepare = () => setNativePip(true);
    window.addEventListener("turkify-pip-prepare", onPrepare);
    return () => window.removeEventListener("turkify-pip-prepare", onPrepare);
  }, []);

  // Tell the Android shell a video is on screen, so pressing home floats it by
  // itself. Audio-only playback never arms this, so it never pops out.
  useEffect(() => {
    if (!isAndroidShell) return;
    void fetch("/api/pip/arm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: Boolean(url) && !videoFailed }),
    }).catch(() => {
      // The shell is not there; nothing to arm.
    });
  }, [isAndroidShell, url, videoFailed]);

  // iOS has no shell to float the app, so the element itself is asked to pop
  // out as the app leaves the screen. WebKit may refuse this without a tap.
  useEffect(() => {
    if (platform !== "ios" || !url || videoFailed) return;
    const onVisibility = () => {
      if (document.visibilityState !== "hidden" || !playingRef.current) return;
      const el = videoRef.current as (HTMLVideoElement & {
        webkitPresentationMode?: string;
        webkitSetPresentationMode?: (mode: string) => void;
        webkitSupportsPresentationMode?: (mode: string) => boolean;
      }) | null;
      if (!el || el.webkitPresentationMode === "picture-in-picture") return;
      if (!el.webkitSupportsPresentationMode?.("picture-in-picture")) return;
      try {
        el.webkitSetPresentationMode?.("picture-in-picture");
      } catch {
        // Refused; the sound keeps playing and the picture waits.
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [platform, url, videoFailed]);

  const moveTouchPicture = useCallback(
    (grow: boolean) => {
      startMotion("morph");
      setExpanded(grow);
    },
    [startMotion],
  );

  const toggleTouchFullscreen = useCallback(() => {
    startMotion("settle");
    if (!pageFullscreen) setPageFullscreen(true);
    else if (isAndroidShell) setLeavingFullscreen(true);
    else setPageFullscreen(false);
  }, [isAndroidShell, pageFullscreen, startMotion]);

  // The full-screen picture is one back level: back steps it down exactly as
  // the exit button does, and the button's own close releases the level.
  useNavLayer("video-fullscreen", pageFullscreen, () => {
    startMotion("settle");
    if (isAndroidShell) setLeavingFullscreen(true);
    else setPageFullscreen(false);
  });

  // Android turns the screen back first; the page stays covered until it has,
  // so the app never flashes sideways on the way out.
  useEffect(() => {
    if (!leavingFullscreen) return;
    const finish = () => {
      setPageFullscreen(false);
      setLeavingFullscreen(false);
    };
    const onResize = () => {
      if (window.innerHeight > window.innerWidth) finish();
    };
    const timer = window.setTimeout(finish, SCREEN_TURN_MS);
    window.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", onResize);
    };
  }, [leavingFullscreen]);

  // The back key steps the picture down before it may leave the app.
  useEffect(() => {
    if (!touchUi) return;
    const onBack = () => {
      if (pageFullscreen) toggleTouchFullscreen();
      else if (expanded) moveTouchPicture(false);
    };
    window.addEventListener("turkify-video-back", onBack);
    return () => window.removeEventListener("turkify-video-back", onBack);
  }, [touchUi, pageFullscreen, expanded, toggleTouchFullscreen, moveTouchPicture]);

  const windowMode: TouchVideoMode = expanded ? "expanded" : "corner";
  const touchMode: TouchVideoMode = pageFullscreen ? "fullscreen" : windowMode;
  const shellMode: TouchVideoMode =
    !touchUi || !url || videoFailed ? "corner" : leavingFullscreen ? windowMode : touchMode;

  // Android owns what the page cannot do: turning the screen, hiding the
  // system bars and the back key.
  useEffect(() => {
    if (!isAndroidShell) return;
    const el = videoRef.current;
    void fetch("/api/video-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: shellMode, landscape: !el || el.videoWidth >= el.videoHeight }),
    }).catch(() => {
      // The shell is not there; the page still covers the screen on its own.
    });
  }, [isAndroidShell, shellMode]);

  // Both touch windows are placed against the top of the player bar.
  useEffect(() => {
    if (!touchUi) return;
    const bar = document.querySelector<HTMLElement>("[data-player-bar]");
    if (!bar) return;
    const measure = () => setBarTop(bar.getBoundingClientRect().top);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [touchUi, viewport, url]);

  const toggleFullscreen = useCallback(() => {
    const shell = shellRef.current as
      | (HTMLDivElement & { webkitRequestFullscreen?: () => void })
      | null;
    if (!shell) return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => void;
    };
    const fullElement = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    try {
      if (fullElement === shell) {
        const exit = doc.exitFullscreen?.bind(doc) ?? doc.webkitExitFullscreen?.bind(doc);
        exit?.();
      } else {
        const request = shell.requestFullscreen?.bind(shell) ?? shell.webkitRequestFullscreen?.bind(shell);
        request?.();
      }
    } catch {
      // Without the Fullscreen API the picture simply stays in its window.
    }
  }, []);

  /**
   * Sends the picture to the system's floating window.
   *
   * The Android shell draws the whole app in a real PiP window, so the box is
   * grown to fill the screen first. Everywhere else the video element itself
   * pops out, WebKit's own presentation mode first.
   */
  const togglePip = useCallback(async () => {
    if (isAndroidShell) {
      if (nativePip) return;
      setNativePip(true);
      try {
        const response = await fetch("/api/pip", { method: "POST" });
        if (!response.ok) setNativePip(false);
      } catch {
        setNativePip(false);
      }
      return;
    }
    const el = videoRef.current as (HTMLVideoElement & {
      webkitSetPresentationMode?: (mode: string) => void;
      webkitSupportsPresentationMode?: (mode: string) => boolean;
      requestPictureInPicture?: () => Promise<unknown>;
    }) | null;
    if (!el) return;
    try {
      if (typeof el.webkitSetPresentationMode === "function" && el.webkitSupportsPresentationMode?.("picture-in-picture")) {
        el.webkitSetPresentationMode(webPip ? "inline" : "picture-in-picture");
        return;
      }
      const doc = document as Document & {
        pictureInPictureElement?: Element | null;
        exitPictureInPicture?: () => Promise<void>;
      };
      if (doc.pictureInPictureElement) {
        await doc.exitPictureInPicture?.();
      } else if (typeof el.requestPictureInPicture === "function") {
        await el.requestPictureInPicture();
      }
    } catch {
      // The browser refused; the picture stays where it is.
    }
  }, [isAndroidShell, nativePip, webPip]);

  const total = duration > 0 ? duration : (track?.duration ?? 0);

  const seekBy = useCallback(
    (delta: number) => {
      let next = currentTime + delta;
      if (total > 0) next = Math.min(next, Math.max(0, total - 0.25));
      onSeek(Math.max(0, next));
    },
    [currentTime, total, onSeek],
  );

  /**
   * Reads where the pointer sits on the bar and parks the preview there. The
   * spot is a fraction of the bar, so it stays right whatever the scale.
   */
  const trackPointer = useCallback(
    (clientX: number): number => {
      const bar = barRef.current;
      if (!bar || total <= 0) return 0;
      const rect = bar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const time = ratio * total;
      const half = rect.width > 0 ? PREVIEW_WIDTH / 2 / rect.width : 0.5;
      // A preview wider than the bar has no room to centre on the cursor.
      // Keep it in the middle instead of letting the clamp bounds cross.
      const clamped = half >= 0.5 ? 0.5 : Math.min(Math.max(ratio, half), 1 - half);
      setPreview({ ratio: clamped, time });
      previewTimeRef.current = time;
      const el = previewRef.current;
      if (el && el.readyState >= 1 && !el.seeking && Math.abs(el.currentTime - time) > 0.4) {
        try {
          el.currentTime = time;
        } catch {
          // ignore
        }
      }
      return time;
    },
    [total],
  );

  const handleBarDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setScrubbing(true);
      setScrubTime(trackPointer(event.clientX));
    },
    [trackPointer],
  );

  const handleBarMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const time = trackPointer(event.clientX);
      if (scrubbingRef.current) setScrubTime(time);
    },
    [trackPointer],
  );

  const handleBarUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!scrubbingRef.current) return;
      scrubbingRef.current = false;
      setScrubbing(false);
      onSeek(trackPointer(event.clientX));
    },
    [trackPointer, onSeek],
  );

  /**
   * The browser took the pointer away (a vertical swipe became a scroll, the
   * window lost focus). The drag ends with no seek, but the bar must not stay
   * frozen in the scrubbing state.
   */
  const handleBarCancel = useCallback(() => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    setScrubbing(false);
    setPreview(null);
  }, []);

  /** A double-click on a side jumps ten seconds and flashes the arrow. */
  const flashSeek = useCallback(
    (side: "left" | "right") => {
      seekBy(side === "right" ? SEEK_STEP : -SEEK_STEP);
      setFlash(side);
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setFlash(null), FLASH_MS);
    },
    [seekBy],
  );

  // Corner window: a click off the buttons grows it. Big window and
  // fullscreen: a click off the buttons pauses, like a video site. Either way
  // it waits a moment so a double-click can take over and seek instead.
  const handleSurfaceClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest("button")) return;
      if (event.detail !== 1) return;
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = window.setTimeout(
        () => (isFullscreen || expanded ? onToggle() : setExpanded(true)),
        CLICK_DELAY_MS,
      );
    },
    [isFullscreen, expanded, onToggle],
  );

  const handleSurfaceDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest("button")) return;
      window.clearTimeout(clickTimerRef.current);
      const shell = shellRef.current;
      if (!shell) return;
      const rect = shell.getBoundingClientRect();
      flashSeek(event.clientX - rect.left >= rect.width / 2 ? "right" : "left");
    },
    [flashSeek],
  );

  // The first frame starts where the sound already is, not at zero.
  const handleLoadedMetadata = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    try {
      el.playbackRate = rateRef.current;
    } catch {
      // ignore
    }
    try {
      el.currentTime = timeRef.current;
    } catch {
      // ignore
    }
    if (playingRef.current) {
      const promise = el.play();
      if (promise && typeof promise.catch === "function") promise.catch(() => {});
    }
  }, []);

  // The preview video lands on the spot the pointer is resting on.
  const handlePreviewMetadata = useCallback(() => {
    const el = previewRef.current;
    if (!el) return;
    try {
      el.currentTime = previewTimeRef.current;
    } catch {
      // ignore
    }
  }, []);

  if (!url || videoFailed) return null;

  // Corner, centre and fullscreen are one 16:9 box at three scales, so the
  // picture only ever rides a transform. Fullscreen fits the screen, so it
  // grows out to every edge.
  const { w: vw, h: vh } = viewport;
  const cornerW = Math.min(CORNER_WIDTH, Math.max(160, vw - CORNER_MARGIN * 2));
  const cornerH = cornerW * (9 / 16);
  const cornerBottom = vw >= 768 ? CORNER_BOTTOM_DESKTOP : CORNER_BOTTOM_MOBILE;
  // On a phone the player bar and bottom navigation own the lower part of the
  // screen, so the centred box is fitted into the space above them instead of
  // being centred on the whole viewport and sliding under the bar.
  const expandedMarginY = vw >= 768 ? EXPANDED_MARGIN_Y : cornerBottom + 24;
  const expandedW = Math.min(EXPANDED_WIDTH, vw - 32, Math.max(320, (vh - expandedMarginY) * (16 / 9)));
  const expandedH = expandedW * (9 / 16);
  // Fullscreen covers the screen: the 16:9 box is scaled until it reaches
  // every edge, so nothing is left black and it grows out on all sides. The
  // Android PiP window shows the same full-bleed box, only smaller.
  const coverScreen = isFullscreen || nativePip;
  const fullScale = Math.max(vw / BASE_WIDTH, vh / BASE_HEIGHT);
  const fullW = BASE_WIDTH * fullScale;
  const fullH = BASE_HEIGHT * fullScale;

  const barEdge = barTop ?? vh - BAR_ROOM_FALLBACK;
  const expRoom = Math.max(EXPANDED_MIN_ROOM, barEdge - TOP_GAP - EDGE_GAP);
  const expW = Math.min(EXPANDED_MAX_WIDTH, vw - SIDE_GAP * 2, (expRoom * 16) / 9);
  const expH = (expW * 9) / 16;
  const expMinY = TOP_GAP;
  const expMaxY = Math.max(expMinY, Math.round(barEdge - expH - EDGE_GAP));
  const expDefaultY = Math.round(TOP_GAP + (expRoom - expH) / 2);
  const expMinOffset = expMinY - expDefaultY;
  const expMaxOffset = expMaxY - expDefaultY;

  const baseTouchBox = touchVideoBox(vw, vh, barTop, touchMode);
  const target = coverScreen
    ? { w: fullW, h: fullH, x: (vw - fullW) / 2, y: (vh - fullH) / 2 }
    : touchUi
      ? {
          ...baseTouchBox,
          y: touchMode === "expanded"
            ? Math.min(expMaxY, Math.max(expMinY, baseTouchBox.y + expandedOffsetY))
            : baseTouchBox.y,
        }
      : expanded
        ? {
            w: expandedW,
            h: expandedH,
            x: (vw - expandedW) / 2,
            y: vw >= 768
              ? Math.min(
                  Math.max(TOP_GAP, vh - expandedH - 92),
                  Math.max(TOP_GAP, (vh - expandedH) / 2 + expandedOffsetY),
                )
              : Math.max(TOP_GAP, (vh - cornerBottom - expandedH) / 2),
          }
        : { w: cornerW, h: cornerH, x: vw - cornerW - CORNER_MARGIN, y: vh - cornerH - cornerBottom };
  // When the box is bigger than the screen, the controls are pulled back in
  // to the visible area so they never sit off the edge.
  const coverX = coverScreen ? (fullW - vw) / 2 : 0;
  const coverY = coverScreen ? (fullH - vh) / 2 : 0;

  const scale = target.w / BASE_WIDTH;
  // The controls are drawn in the base layout, so they scale with the shell;
  // sizing them by `inv` cancels it back out and keeps them a constant size.
  const inv = 1 / scale;
  const px = (n: number) => `${n * inv}px`;
  // Fullscreen puts the bar on a much bigger screen, so the bottom row grows
  // a little to stay comfortable there.
  const pxb = (n: number) => px(n * (isFullscreen ? 1.7 : 1));

  const shellStyle: CSSProperties = {
    width: BASE_WIDTH,
    height: BASE_HEIGHT,
    transform: `translate(${target.x}px, ${target.y}px) scale(${scale})`,
    transformOrigin: "top left",
    borderRadius: coverScreen ? 0 : 12 / scale,
    borderWidth: coverScreen ? 0 : 1 / scale,
    // Floating out is instant, so no full-screen morph flashes first.
    transition: mounted && !nativePip ? MORPH_TRANSITION : undefined,
    willChange: "transform",
    // The floating window shows the picture alone, over the player bar too.
    zIndex: nativePip ? 200 : undefined,
  };

  const shownTime = scrubbing ? scrubTime : currentTime;
  const ratio = total > 0 ? Math.min(1, Math.max(0, shownTime / total)) : 0;

  /**
   * Arrow keys step five seconds, Page keys ten, Home/End jump to the ends.
   * A plain function rather than a hook: it sits after the early return above,
   * where a hook call would break the rules of hooks.
   */
  const handleBarKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "PageUp" || event.key === "PageDown" ? SEEK_STEP : 5;
    let next: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "PageDown") next = shownTime - step;
    else if (event.key === "ArrowRight" || event.key === "PageUp") next = shownTime + step;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = total;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    onSeek(total > 0 ? Math.max(0, Math.min(total, next)) : Math.max(0, next));
  };

  const picture = (
    <video
      ref={videoRef}
      src={url}
      poster={track?.cover || BLANK_POSTER}
      muted
      playsInline
      preload="metadata"
      onLoadedMetadata={handleLoadedMetadata}
      onSeeked={syncPicture}
      onError={() => setVideoFailed(true)}
      className="absolute inset-0 h-full w-full bg-black object-contain"
    />
  );

  if (touchUi) {
    const overApp = nativePip || pageFullscreen;
    // One radius for every size, in the picture's own pixels: it scales along
    // with the transform, so nothing has to be repainted while the box moves.
    const touchRadius = overApp
      ? 0
      : TOUCH_RADIUS / (touchVideoBox(vw, vh, barTop, "expanded").w / BASE_WIDTH);
    return (
      <>
        {pageFullscreen && (
          <div aria-hidden="true" className="fixed inset-0 bg-black" style={{ zIndex: OVER_APP_Z - 1 }} />
        )}
        <div
          ref={shellRef}
          className="fixed left-0 top-0 z-20 overflow-hidden bg-black shadow-2xl"
          style={{
            width: BASE_WIDTH,
            height: BASE_HEIGHT,
            transform: `translate(${target.x}px, ${target.y}px) scale(${scale})`,
            transformOrigin: "top left",
            borderRadius: touchRadius,
            transition: isDraggingVideo ? "none" : motion === "morph" ? TOUCH_MORPH_TRANSITION : undefined,
            willChange: "transform",
            zIndex: overApp ? OVER_APP_Z : undefined,
          }}
        >
          {picture}
        </div>
        {!nativePip && (
          <PodcastVideoTouchLayer
            box={target}
            mode={touchMode}
            moving={motion !== "none" || isDraggingVideo}
            zIndex={pageFullscreen ? OVER_APP_Z + 1 : TOUCH_LAYER_Z}
            borderRadius={touchRadius * scale}
            isPlaying={isPlaying}
            currentTime={currentTime}
            total={total}
            canPip={pipSupported}
            pipActive={webPip}
            currentOffsetY={expandedOffsetY}
            onPanY={(offset) => {
              setIsDraggingVideo(true);
              setExpandedOffsetY(Math.min(expMaxOffset, Math.max(expMinOffset, offset)));
            }}
            onPanEnd={() => setIsDraggingVideo(false)}
            onToggle={onToggle}
            onSeek={onSeek}
            onExpand={() => moveTouchPicture(true)}
            onCollapse={() => moveTouchPicture(false)}
            onToggleFullscreen={toggleTouchFullscreen}
            onPip={() => void togglePip()}
          />
        )}
      </>
    );
  }

  return (
    <div
      ref={shellRef}
      role="region"
      aria-label={t.videoDock.regionLabel}
      tabIndex={0}
      onFocus={bump}
      onPointerEnter={bump}
      onPointerMove={bump}
      onPointerLeave={() => {
        if (isFullscreen) return;
        window.clearTimeout(hideTimerRef.current);
        setActive(false);
        setPreview(null);
      }}
      onClick={handleSurfaceClick}
      onDoubleClick={handleSurfaceDoubleClick}
      style={shellStyle}
      className={`fixed left-0 top-0 ${
        expanded || isFullscreen ? "z-40" : "z-20"
      } cursor-pointer overflow-hidden border border-white/10 bg-black shadow-2xl ${
        isFullscreen && !active ? "cursor-none" : ""
      }`}
    >
      {picture}
      {/* Dim the picture while the controls are up, so the white buttons pop. */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 bg-black/40 transition-opacity duration-200 ${
          active ? "opacity-100" : "opacity-0"
        }`}
      />
      {flash && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 flex w-1/2 items-center justify-center ${
            flash === "left" ? "left-0" : "right-0"
          }`}
        >
          <span
            className="flex items-center justify-center rounded-full bg-black/50 text-white"
            style={{ width: px(80), height: px(80) }}
          >
            <span className="flex items-center justify-center" style={{ width: px(36), height: px(36) }}>
              {flash === "left" ? (
                <Back10Icon className="h-full w-full" />
              ) : (
                <Forward10Icon className="h-full w-full" />
              )}
            </span>
          </span>
        </div>
      )}
      {active && (
        <div
          className="pointer-events-none absolute inset-0 flex flex-col"
          onClickCapture={() => window.clearTimeout(clickTimerRef.current)}
          style={{ paddingTop: px(coverY), paddingBottom: px(coverY), paddingLeft: px(coverX), paddingRight: px(coverX) }}
        >
          <div
            className="flex items-center justify-end"
            style={{ height: px(46), paddingLeft: px(8), paddingRight: px(8) }}
          >
            {!isFullscreen && (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded((value) => !value);
                }}
                aria-label={expanded ? t.videoDock.collapse : t.videoDock.expand}
                title={expanded ? t.videoDock.collapse : t.videoDock.expand}
                className={CONTROL_BUTTON}
                style={{ width: px(46), height: px(46) }}
              >
                <span className="flex items-center justify-center" style={{ width: px(24), height: px(24) }}>
                  {expanded ? <ShrinkIcon className="h-full w-full" /> : <ExpandIcon className="h-full w-full" />}
                </span>
              </button>
            )}
          </div>
          <div className="flex flex-1 items-center justify-center" style={{ gap: pxb(24) }}>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                seekBy(-SEEK_STEP);
              }}
              aria-label={t.videoDock.backward}
              title={t.videoDock.backward}
              className={CONTROL_BUTTON}
              style={{ width: pxb(64), height: pxb(64) }}
            >
              <span className="flex items-center justify-center" style={{ width: pxb(36), height: pxb(36) }}>
                <Back10Icon className="h-full w-full" />
              </span>
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onToggle();
              }}
              aria-label={isPlaying ? t.videoDock.pause : t.videoDock.play}
              title={isPlaying ? t.videoDock.pause : t.videoDock.play}
              className={CONTROL_BUTTON}
              style={{ width: pxb(76), height: pxb(76) }}
            >
              <span className="flex items-center justify-center" style={{ width: pxb(42), height: pxb(42) }}>
                {isPlaying ? <PauseIcon className="h-full w-full" /> : <PlayIcon className="h-full w-full" />}
              </span>
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                seekBy(SEEK_STEP);
              }}
              aria-label={t.videoDock.forward}
              title={t.videoDock.forward}
              className={CONTROL_BUTTON}
              style={{ width: pxb(64), height: pxb(64) }}
            >
              <span className="flex items-center justify-center" style={{ width: pxb(36), height: pxb(36) }}>
                <Forward10Icon className="h-full w-full" />
              </span>
            </button>
          </div>
          <div
            className="flex items-center"
            style={{ gap: pxb(8), paddingLeft: pxb(12), paddingRight: pxb(12), paddingBottom: pxb(8) }}
          >
            <span className="pointer-events-none shrink-0 tabular-nums text-white/90" style={{ fontSize: pxb(11) }}>
              {formatDuration(shownTime)}
            </span>
            <div
              ref={barRef}
              role="slider"
              aria-label={t.player.seekLabel}
              aria-valuemin={0}
              aria-valuemax={Math.max(1, Math.floor(total))}
              aria-valuenow={Math.floor(shownTime)}
              tabIndex={0}
              onPointerDown={handleBarDown}
              onPointerMove={handleBarMove}
              onPointerUp={handleBarUp}
              onPointerCancel={handleBarCancel}
              onLostPointerCapture={handleBarCancel}
              onPointerLeave={() => setPreview(null)}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={handleBarKeyDown}
              className="group/bar pointer-events-auto relative flex-1 cursor-pointer touch-none"
              style={{ paddingTop: pxb(8), paddingBottom: pxb(8) }}
            >
              <div className="w-full rounded-full bg-white/25" style={{ height: pxb(4) }}>
                <div className="rounded-full bg-[#1DB954]" style={{ height: "100%", width: `${ratio * 100}%` }} />
              </div>
              <div
                className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white opacity-0 shadow transition-opacity group-hover/bar:opacity-100"
                style={{ left: `${ratio * 100}%`, width: pxb(12), height: pxb(12) }}
              />
              {preview && (
                <div
                  className="pointer-events-none absolute bottom-full z-10 -translate-x-1/2"
                  style={{ left: `${preview.ratio * 100}%`, marginBottom: pxb(12) }}
                >
                  <div className="overflow-hidden rounded-md border border-white/20 bg-black shadow-xl">
                    <video
                      ref={previewRef}
                      src={url}
                      poster={BLANK_POSTER}
                      muted
                      playsInline
                      preload="metadata"
                      onLoadedMetadata={handlePreviewMetadata}
                      className="block bg-black object-contain"
                      style={{ width: pxb(PREVIEW_WIDTH), height: pxb(PREVIEW_HEIGHT) }}
                    />
                  </div>
                  <div
                    className="mt-1 text-center font-medium tabular-nums text-white drop-shadow"
                    style={{ fontSize: pxb(11) }}
                  >
                    {formatDuration(preview.time)}
                  </div>
                </div>
              )}
            </div>
            <span className="pointer-events-none shrink-0 tabular-nums text-white/90" style={{ fontSize: pxb(11) }}>
              {formatDuration(total)}
            </span>
            {pipSupported && !nativePip && (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  void togglePip();
                }}
                aria-label={webPip ? t.videoDock.exitPip : t.videoDock.pip}
                title={webPip ? t.videoDock.exitPip : t.videoDock.pip}
                className={`${CONTROL_BUTTON} shrink-0`}
                style={{ width: pxb(42), height: pxb(42) }}
              >
                <span className="flex items-center justify-center" style={{ width: pxb(24), height: pxb(24) }}>
                  <PipIcon className="h-full w-full" />
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                toggleFullscreen();
              }}
              aria-label={isFullscreen ? t.videoDock.exitFullscreen : t.videoDock.fullscreen}
              title={isFullscreen ? t.videoDock.exitFullscreen : t.videoDock.fullscreen}
              className={`${CONTROL_BUTTON} shrink-0`}
              style={{ width: pxb(42), height: pxb(42) }}
            >
              <span className="flex items-center justify-center" style={{ width: pxb(24), height: pxb(24) }}>
                {isFullscreen ? (
                  <ExitFullscreenIcon className="h-full w-full" />
                ) : (
                  <FullscreenIcon className="h-full w-full" />
                )}
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
