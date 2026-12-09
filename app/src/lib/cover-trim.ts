/**
 * Some store artwork ships with baked-in letterbox bars. Wrapped crops covers
 * to a square, so those bars become black slabs inside the card. Trim only
 * near-black edges and leave every other image untouched.
 */

const NEAR_BLACK = 20;
const EDGE_TOLERANCE = 0.02;
const MIN_KEEP = 0.5;
const MAX_SIDE = 1024;

export interface TrimRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function isContentPixel(data: Uint8ClampedArray, index: number): boolean {
  if (data[index + 3] < 8) return false;
  return data[index] > NEAR_BLACK || data[index + 1] > NEAR_BLACK || data[index + 2] > NEAR_BLACK;
}

/**
 * Finds the content box inside a letterboxed image. Returns null when the
 * image is already full-bleed, fully dark, or the crop would eat too much.
 */
export function detectContentBounds(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): TrimRect | null {
  if (width < 8 || height < 8 || data.length < width * height * 4) return null;

  const rowHasContent = (y: number): boolean => {
    let lit = 0;
    for (let x = 0; x < width; x += 1) {
      if (isContentPixel(data, (y * width + x) * 4)) lit += 1;
    }
    return lit / width > EDGE_TOLERANCE;
  };
  const columnHasContent = (x: number): boolean => {
    let lit = 0;
    for (let y = 0; y < height; y += 1) {
      if (isContentPixel(data, (y * width + x) * 4)) lit += 1;
    }
    return lit / height > EDGE_TOLERANCE;
  };

  let top = 0;
  while (top < height && !rowHasContent(top)) top += 1;
  let bottom = height - 1;
  while (bottom > top && !rowHasContent(bottom)) bottom -= 1;
  let left = 0;
  while (left < width && !columnHasContent(left)) left += 1;
  let right = width - 1;
  while (right > left && !columnHasContent(right)) right -= 1;

  if (top === 0 && left === 0 && bottom === height - 1 && right === width - 1) return null;

  const bounds = {
    x: left,
    y: top,
    width: right - left + 1,
    height: bottom - top + 1,
  };
  if (bounds.width < width * MIN_KEEP || bounds.height < height * MIN_KEEP) return null;
  if (bounds.width < 8 || bounds.height < 8) return null;
  return bounds;
}

const cache = new Map<string, Promise<string | null>>();

function trimOnce(src: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") {
      resolve(null);
      return;
    }
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.onerror = () => resolve(null);
    image.onload = () => {
      try {
        const side = Math.min(MAX_SIDE, Math.max(image.naturalWidth, image.naturalHeight));
        if (side < 16) {
          resolve(null);
          return;
        }
        const scale = side / Math.max(image.naturalWidth, image.naturalHeight);
        const width = Math.max(1, Math.round(image.naturalWidth * scale));
        const height = Math.max(1, Math.round(image.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(image, 0, 0, width, height);
        const bounds = detectContentBounds(ctx.getImageData(0, 0, width, height).data, width, height);
        if (!bounds) {
          resolve(null);
          return;
        }
        const out = document.createElement("canvas");
        out.width = bounds.width;
        out.height = bounds.height;
        const outCtx = out.getContext("2d");
        if (!outCtx) {
          resolve(null);
          return;
        }
        outCtx.drawImage(canvas, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, bounds.width, bounds.height);
        resolve(out.toDataURL("image/png"));
      } catch {
        // A tainted canvas (remote cover without CORS) keeps the original art.
        resolve(null);
      }
    };
    image.src = src;
  });
}

/** Resolves to trimmed art, or the original URL when no trim is needed/safe. */
export function trimCoverBorders(src: string): Promise<string> {
  const cached = cache.get(src);
  if (cached) return cached.then((value) => value ?? src);
  const pending = trimOnce(src);
  cache.set(src, pending);
  return pending.then((value) => value ?? src);
}
