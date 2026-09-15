/**
 * Android only: the phone's own navigation bar can cover the bottom menu when
 * the WebView reports no safe-area inset (three-button bars on some Samsung
 * WebViews). The native side measures how much of the page the bar covers;
 * the value feeds --turkify-nav-bottom, which --turkify-safe-bottom takes the
 * max of. A gesture line already reported by env() changes nothing.
 */
const PROPERTY = "--turkify-nav-bottom";

async function apply(): Promise<void> {
  try {
    const response = await fetch("/api/system-insets", { cache: "no-store" });
    if (!response.ok) return;
    const data = (await response.json()) as { navigationBottom?: unknown };
    const bottom =
      typeof data.navigationBottom === "number" && Number.isFinite(data.navigationBottom)
        ? Math.max(0, data.navigationBottom)
        : 0;
    document.documentElement.style.setProperty(PROPERTY, `${bottom}px`);
  } catch {
    // No reading: the env() / Capacitor values keep padding the page.
  }
}

export function syncSystemInsets(): void {
  void apply();
  // Insets can land after the first frame on a cold start.
  window.setTimeout(() => void apply(), 1500);
  let timer: number | undefined;
  const schedule = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void apply(), 300);
  };
  // Rotation, split screen, or switching between gesture and button navigation.
  window.addEventListener("resize", schedule);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") schedule();
  });
}
