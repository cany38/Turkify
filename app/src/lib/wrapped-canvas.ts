/**
 * Wrapped story export. The PNG is a 9:16 phone render of the active slide,
 * captured from the live DOM so the saved image matches the story design.
 */

import { Capacitor, registerPlugin } from "@capacitor/core";

import { readDesktopMarker } from "./update";
import { HTML_TO_IMAGE_SOURCE } from "./html-to-image-source";

export type WrappedCardSlide = 2 | 3 | 4 | 5 | 6 | 7;

const CAPTURE_WIDTH = 405;
const CAPTURE_HEIGHT = 720;
const OUTPUT_WIDTH = 1080;
const OUTPUT_HEIGHT = 1920;
const FRAME_LOAD_TIMEOUT_MS = 20_000;
const IMAGE_TIMEOUT_MS = 10_000;
const RENDER_TIMEOUT_MS = 30_000;

interface Writable {
  write: (data: Blob) => Promise<void>;
  close: () => Promise<void>;
}

interface SaveFileHandle {
  createWritable: () => Promise<Writable>;
}

type SaveFilePicker = (options?: {
  suggestedName?: string;
  types?: Array<{ description: string; accept: Record<string, string[]> }>;
}) => Promise<SaveFileHandle>;

interface CaptureWindow extends Window {
  htmlToImage?: {
    toBlob: (node: HTMLElement, options: Record<string, unknown>) => Promise<Blob | null>;
  };
}


interface GalleryBridge {
  saveWrappedImage: (input: { data: string; fileName: string }) => Promise<unknown>;
}

const NativeTurkify = registerPlugin<GalleryBridge>("Turkify");

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result ?? "");
      resolve(value.includes(",") ? value.slice(value.indexOf(",") + 1) : value);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read PNG data."));
    reader.readAsDataURL(blob);
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(message));
      },
    );
  });
}

function waitForImage(image: HTMLImageElement, rejectOnError = false): Promise<void> {
  if (image.complete) {
    if (rejectOnError && image.naturalWidth === 0) {
      return Promise.reject(new Error("Wrapped capture image failed to load."));
    }
    return Promise.resolve();
  }
  return withTimeout(new Promise<void>((resolve, reject) => {
    image.addEventListener("load", () => resolve(), { once: true });
    image.addEventListener("error", () => {
      if (rejectOnError) reject(new Error("Wrapped capture image failed to load."));
      else resolve();
    }, { once: true });
  }), IMAGE_TIMEOUT_MS, "Wrapped capture image timed out.");
}

function isSvgSource(source: string): boolean {
  if (/^data:image\/svg\+xml/i.test(source)) return true;
  return source.split(/[?#]/, 1)[0]?.toLocaleLowerCase("en-US").endsWith(".svg") ?? false;
}

async function rasterizeSvgCovers(captureWindow: CaptureWindow, root: Document): Promise<void> {
  const covers = Array.from(root.querySelectorAll<HTMLImageElement>(".wrapped-cover img"));
  await Promise.all(covers.map(async (image) => {
    const source = image.currentSrc || image.src;
    if (!source || (source.startsWith("data:") && !isSvgSource(source))) return;
    try {
      // Inspect the response MIME as well as the URL: artwork CDNs can serve
      // SVG from a .jpg-looking URL. Nested SVG images do not reliably paint
      // inside html-to-image's outer SVG, so replace them with equivalent PNGs.
      const response = await withTimeout(
        captureWindow.fetch(source, { credentials: "same-origin" }),
        IMAGE_TIMEOUT_MS,
        "Wrapped cover fetch timed out.",
      );
      if (!response.ok) return;
      const contentType = response.headers.get("content-type") ?? "";
      if (!/image\/svg\+xml/i.test(contentType) && !isSvgSource(source)) return;
      const body = await withTimeout(response.blob(), IMAGE_TIMEOUT_MS, "Wrapped cover read timed out.");
      const svgBlob = body.slice(0, body.size, "image/svg+xml");
      const objectUrl = URL.createObjectURL(svgBlob);
      try {
        const loader = root.createElement("img");
        loader.src = objectUrl;
        await waitForImage(loader, true);
        const naturalWidth = loader.naturalWidth || image.naturalWidth || 640;
        const naturalHeight = loader.naturalHeight || image.naturalHeight || 640;
        const scale = Math.min(1, 1024 / Math.max(naturalWidth, naturalHeight));
        const canvas = root.createElement("canvas");
        canvas.width = Math.max(1, Math.round(naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(naturalHeight * scale));
        const context = canvas.getContext("2d");
        if (!context) return;
        context.drawImage(loader, 0, 0, canvas.width, canvas.height);
        image.removeAttribute("srcset");
        image.src = canvas.toDataURL("image/png");
        await waitForImage(image, true);
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // Keep the original image; html-to-image still gets its normal fallback.
    }
  }));
}

function captureStyles(): string {
  return Array.from(document.querySelectorAll('link[rel="stylesheet"], style'))
    .map((node) => node.outerHTML)
    .join("\n");
}

function captureDocument(stage: HTMLElement, slide: WrappedCardSlide): string {
  const clone = stage.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".wrapped-top, .wrapped-controls, .wrapped-now-playing, .wrapped-error").forEach((node) => node.remove());
  clone.querySelectorAll(".wrapped-slide").forEach((node) => {
    const element = node as HTMLElement;
    if (element.getAttribute("data-testid") !== `wrapped-slide-${slide}`) {
      element.remove();
      return;
    }
    element.classList.add("is-active");
    element.removeAttribute("aria-hidden");
    element.querySelectorAll("img").forEach((image) => {
      image.loading = "eager";
      image.decoding = "sync";
    });
  });
  clone.classList.add("is-capture");

  const htmlClass = document.documentElement.className;
  const htmlStyle = document.documentElement.getAttribute("style") ?? "";
  const bodyClass = document.body.className;
  const htmlToImageScript = atob(HTML_TO_IMAGE_SOURCE);
  return `<!doctype html>
<html lang="${document.documentElement.lang || "tr"}" class="${htmlClass}" style="${htmlStyle}">
<head>
<meta charset="utf-8">
<base href="${document.baseURI}">
${captureStyles()}
<style>
html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; background: #0b0b0f; }
.wrapped-stage.is-capture { width: ${CAPTURE_WIDTH}px; height: ${CAPTURE_HEIGHT}px; animation: none !important; }
.wrapped-stage.is-capture .wrapped-viewport,
.wrapped-stage.is-capture .wrapped-slide { padding: 0 !important; }
.wrapped-stage.is-capture .wrapped-slide__scroll { overflow: visible !important; }
.wrapped-stage.is-capture *,
.wrapped-stage.is-capture *::before,
.wrapped-stage.is-capture *::after {
  animation: none !important;
  transition: none !important;
}
</style>
<script>${htmlToImageScript}</script>
</head>
<body class="${bodyClass}">${clone.outerHTML}</body>
</html>`;
}

async function mountCaptureFrame(stage: HTMLElement, slide: WrappedCardSlide): Promise<HTMLIFrameElement> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${CAPTURE_WIDTH}px;height:${CAPTURE_HEIGHT}px;border:0;`;
  try {
    const loaded = new Promise<void>((resolve) => {
      frame.addEventListener("load", () => resolve(), { once: true });
    });
    frame.srcdoc = captureDocument(stage, slide);
    document.body.appendChild(frame);
    await withTimeout(loaded, FRAME_LOAD_TIMEOUT_MS, "Wrapped capture timed out.");

    const captureWindow = frame.contentWindow as CaptureWindow | null;
    const captureDocumentRoot = frame.contentDocument;
    if (!captureWindow || !captureDocumentRoot) {
      throw new Error("Wrapped capture document is unavailable.");
    }
    await withTimeout(captureDocumentRoot.fonts.ready, IMAGE_TIMEOUT_MS, "Wrapped capture fonts timed out.");
    const images = Array.from(captureDocumentRoot.images);
    await Promise.all(images.map((image) => waitForImage(image)));
    await rasterizeSvgCovers(captureWindow, captureDocumentRoot);
    await withTimeout(new Promise<void>((resolve) => {
      captureWindow.requestAnimationFrame(() => captureWindow.requestAnimationFrame(() => resolve()));
    }), IMAGE_TIMEOUT_MS, "Wrapped capture layout timed out.");
    return frame;
  } catch (error) {
    // This also covers iframe-load timeout, which happens before the caller
    // receives a frame reference and can enter its own finally block.
    frame.remove();
    throw error;
  }
}

export async function renderWrappedCard(stage: HTMLElement, slide: WrappedCardSlide): Promise<Blob> {
  const frame = await mountCaptureFrame(stage, slide);
  try {
    const captureWindow = frame.contentWindow as CaptureWindow | null;
    const target = frame.contentDocument?.querySelector(".wrapped-stage") as HTMLElement | null;
    if (!captureWindow?.htmlToImage || !target) {
      throw new Error("Wrapped capture renderer is unavailable.");
    }
    const blob = await withTimeout(captureWindow.htmlToImage.toBlob(target, {
      width: CAPTURE_WIDTH,
      height: CAPTURE_HEIGHT,
      canvasWidth: OUTPUT_WIDTH,
      canvasHeight: OUTPUT_HEIGHT,
      pixelRatio: 1,
      backgroundColor: "#0b0b0f",
      cacheBust: true,
      style: { animation: "none", transition: "none" },
      onImageErrorHandler: () => "",
    }), RENDER_TIMEOUT_MS, "Wrapped PNG export timed out.");
    if (!blob) throw new Error("PNG encoding failed.");
    // The blob was created inside the capture frame. Copy its bytes into a
    // parent-document blob before the frame is removed.
    const bytes = await withTimeout(blob.arrayBuffer(), IMAGE_TIMEOUT_MS, "Wrapped PNG read timed out.");
    return new Blob([bytes], { type: "image/png" });
  } finally {
    frame.remove();
  }
}

export async function saveWrappedCard(
  stage: HTMLElement | null,
  slide: WrappedCardSlide,
  stats: { year: number },
  t: { wrapped: { summaryTitle: (p: { year: number }) => string } },
): Promise<void> {
  const filename = `turkify-wrapped-${stats.year}-${slide}.png`;
  const nativeAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
  let handle: SaveFileHandle | null = null;
  const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;

  if (!nativeAndroid && typeof picker === "function" && readDesktopMarker() !== null) {
    try {
      handle = await picker.call(window, {
        suggestedName: filename,
        types: [{ description: "PNG image", accept: { "image/png": [".png"] } }],
      });
    } catch (error) {
      if ((error as { name?: string } | null)?.name === "AbortError") return;
      handle = null;
    }
  }

  if (!stage) throw new Error("Wrapped is not open.");
  const blob = await renderWrappedCard(stage, slide);

  if (nativeAndroid) {
    await NativeTurkify.saveWrappedImage({ data: await blobToBase64(blob), fileName: filename });
    return;
  }

  if (handle) {
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return;
  }

  const file = new File([blob], filename, { type: "image/png" });
  const mobile = window.matchMedia("(pointer: coarse)").matches
    || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (mobile && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
    let shareTimer: number | null = null;
    try {
      // A stuck share sheet must never trap the save button forever.
      const timeout = new Promise<never>((_, reject) => {
        shareTimer = window.setTimeout(() => {
          const error = new Error("share timeout");
          error.name = "TimeoutError";
          reject(error);
        }, 8_000);
      });
      await Promise.race([
        navigator.share({ files: [file], title: t.wrapped.summaryTitle({ year: stats.year }) }),
        timeout,
      ]);
      return;
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      // Cancelling or leaving the sheet open is not a failed save. Never start
      // an unsolicited download while the share promise is still pending.
      if (name === "AbortError" || name === "TimeoutError") return;
      // Other share failures keep the existing download fallback.
    } finally {
      if (shareTimer !== null) window.clearTimeout(shareTimer);
    }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
}
