import type { LibraryState } from "./types.ts";
import {
  PWA_MAX_AUDIO_BYTES,
  pwaAudioRepository,
  type PwaAudioRepository,
  type PwaAudioRecord,
} from "./pwa-audio-store.ts";
import { ALLOWED_MEDIA_EXTENSIONS, VIDEO_MEDIA_EXTENSIONS } from "./media-formats.ts";
import { PWA_TRANSFER_SETTINGS_KEY } from "./pwa-transfer-import.ts";

const AUDIO_EXTENSIONS = ALLOWED_MEDIA_EXTENSIONS;
const chunkedUploads = new Map<string, Blob[]>();
const EMPTY_LIBRARY: LibraryState = {
  likedIds: [],
  playlists: [],
  removedTrackIds: [],
  externalTracks: [],
};
const LIBRARY_STORAGE_KEY = "turkify:library:v1";

function readPwaLibrary(): LibraryState | null {
  try {
    const raw = window.localStorage.getItem(LIBRARY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LibraryState> & { version?: unknown };
    if (parsed.version !== 1) return null;
    if (
      !Array.isArray(parsed.likedIds) ||
      !Array.isArray(parsed.playlists) ||
      !Array.isArray(parsed.removedTrackIds) ||
      !Array.isArray(parsed.externalTracks)
    ) return null;
    return {
      likedIds: parsed.likedIds,
      playlists: parsed.playlists,
      removedTrackIds: parsed.removedTrackIds,
      externalTracks: parsed.externalTracks,
    } as LibraryState;
  } catch {
    return null;
  }
}

function writePwaLibrary(state: LibraryState): boolean {
  try {
    window.localStorage.setItem(
      LIBRARY_STORAGE_KEY,
      JSON.stringify({ version: 1, ...state }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Keys and settings a computer transfer left behind; the app adopts only this phone's blanks. */
function readPwaTransferSettings(): Record<string, unknown> | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(PWA_TRANSFER_SETTINGS_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface PwaFetchOptions {
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function requestUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  const raw = typeof input === "string" ? input : input.url;
  const base = typeof window === "undefined" ? "https://turkify.local" : window.location.origin;
  return new URL(raw, base);
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  return input instanceof Request ? input.method.toUpperCase() : "GET";
}

async function requestBlob(input: RequestInfo | URL, init?: RequestInit): Promise<Blob> {
  if (init?.body instanceof Blob) return init.body;
  return new Request(requestUrl(input), init).blob();
}

async function requestJson(input: RequestInfo | URL, init?: RequestInit): Promise<unknown> {
  if (typeof init?.body === "string") return JSON.parse(init.body);
  return new Request(requestUrl(input), init).json();
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot).toLowerCase();
}

function validPlainAudioName(fileName: string): boolean {
  return (
    fileName.length > 0 &&
    fileName.length <= 240 &&
    !fileName.startsWith(".") &&
    !fileName.includes("/") &&
    !fileName.includes("\\") &&
    AUDIO_EXTENSIONS.has(extensionOf(fileName))
  );
}

function titleFromFileName(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return (dot > 0 ? fileName.slice(0, dot) : fileName).slice(0, 80);
}

export function createPwaRuntimeFetch(
  httpFetch: typeof fetch,
  repository: PwaAudioRepository = pwaAudioRepository,
  options: PwaFetchOptions = {},
): typeof fetch {
  const createObjectUrl = options.createObjectUrl ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeObjectUrl = options.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url));
  const objectUrls = new Map<string, { modifiedAt: number; url: string }>();
  const coverUrls = new Map<string, { modifiedAt: number; url: string }>();

  // `<img>` never goes through this fetch adapter, so covers need blob URLs too.
  const coverUrlFor = (record: PwaAudioRecord): string | undefined => {
    const stamp = record.coverUpdatedAt ?? record.modifiedAt;
    const cached = coverUrls.get(record.id);
    if (cached && (!record.cover || cached.modifiedAt !== stamp)) {
      revokeObjectUrl(cached.url);
      coverUrls.delete(record.id);
    }
    if (!record.cover) return undefined;
    const kept = coverUrls.get(record.id);
    if (kept) return kept.url;
    const url = createObjectUrl(record.cover);
    coverUrls.set(record.id, { modifiedAt: stamp, url });
    return url;
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    const method = requestMethod(input, init);
    const path = url.pathname;

    if (path === "/api/download" || path.startsWith("/api/download/")) {
      return json({ error: "PWA catalog downloads are disabled." }, 501);
    }

    if (path === "/api/media/save" && method === "POST") {
      const fileName = url.searchParams.get("name")?.trim() ?? "";
      if (!validPlainAudioName(fileName)) {
        return json({ error: "Desteklenmeyen veya gecersiz dosya adi." }, 400);
      }
      const blob = await requestBlob(input, init);
      if (blob.size < 1) return json({ error: "Dosya bos olamaz." }, 400);
      if (blob.size > PWA_MAX_AUDIO_BYTES) return json({ error: "Dosya cok buyuk." }, 413);

      const uploadId = url.searchParams.get("uploadId")?.trim() ?? "";
      let finalBlob = blob;
      if (uploadId) {
        const chunkIndex = Number(url.searchParams.get("chunkIndex"));
        const totalChunks = Number(url.searchParams.get("totalChunks"));
        if (
          !Number.isInteger(chunkIndex) ||
          !Number.isInteger(totalChunks) ||
          totalChunks < 1 ||
          chunkIndex < 0 ||
          chunkIndex >= totalChunks
        ) {
          return json({ error: "Gecersiz parca bilgisi." }, 400);
        }
        const chunks = chunkedUploads.get(uploadId) ?? [];
        if (chunkIndex === 0) chunks.length = 0;
        if (chunks.length !== chunkIndex) {
          return json({ error: "Parca sirasi uyusmuyor." }, 409);
        }
        const totalSoFar = chunks.reduce((sum, part) => sum + part.size, 0) + blob.size;
        if (totalSoFar > PWA_MAX_AUDIO_BYTES) {
          chunkedUploads.delete(uploadId);
          return json({ error: "Dosya cok buyuk." }, 413);
        }
        chunks.push(blob);
        if (chunkIndex + 1 < totalChunks) {
          chunkedUploads.set(uploadId, chunks);
          return json({ saved: false, skipped: false, partial: true, chunkIndex });
        }
        chunkedUploads.delete(uploadId);
        finalBlob = new Blob(chunks, { type: blob.type || "application/octet-stream" });
      }

      try {
        const record = await repository.save(fileName, finalBlob);
        return json({ saved: true, skipped: false, name: record.fileName });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Kaydedilemedi.";
        return json({ error: message.slice(0, 200) }, 500);
      }
    }

    if (path === "/api/media/list" && method === "GET") {
      const records = await repository.list();
      const liveIds = new Set(records.map((record) => record.id));
      for (const cache of [objectUrls, coverUrls]) {
        for (const [id, cached] of cache) {
          if (!liveIds.has(id)) {
            revokeObjectUrl(cached.url);
            cache.delete(id);
          }
        }
      }
      return json(records.map((record: PwaAudioRecord) => {
        const cached = objectUrls.get(record.id);
        if (cached && cached.modifiedAt !== record.modifiedAt) {
          revokeObjectUrl(cached.url);
          objectUrls.delete(record.id);
        }
        const objectUrl = objectUrls.get(record.id)?.url ?? createObjectUrl(record.blob);
        objectUrls.set(record.id, { modifiedAt: record.modifiedAt, url: objectUrl });
        const meta = record.meta;
        if (!meta) {
          return {
            duration: 0,
            fileName: record.fileName,
            title: titleFromFileName(record.fileName),
            artist: "",
            album: "",
            libraryId: record.id,
            ...(VIDEO_MEDIA_EXTENSIONS.has(extensionOf(record.fileName)) ? { video: true as const } : {}),
            size: record.size,
            modifiedAt: record.modifiedAt,
            objectUrl,
          };
        }
        // A computer transfer: the computer's record, id and cover.
        const coverObjectUrl = coverUrlFor(record);
        return {
          duration: meta.duration,
          fileName: record.fileName,
          title: meta.title || titleFromFileName(record.fileName),
          artist: meta.artist,
          album: meta.album,
          ...(meta.origin ? { origin: meta.origin } : {}),
          ...(meta.externalId ? { externalId: meta.externalId } : {}),
          ...(meta.libraryId ? { libraryId: meta.libraryId } : {}),
          ...(meta.previousFileNames?.length ? { previousFileNames: meta.previousFileNames } : {}),
          ...(VIDEO_MEDIA_EXTENSIONS.has(extensionOf(record.fileName)) ? { video: true as const } : {}),
          size: record.size,
          modifiedAt: record.modifiedAt,
          objectUrl,
          ...(coverObjectUrl ? { coverObjectUrl } : {}),
        };
      }));
    }

    if (path === "/api/media/delete" && method === "POST") {
      let body: unknown;
      try {
        body = await requestJson(input, init);
      } catch {
        return json({ error: "Gecersiz istek govdesi." }, 400);
      }
      const fileName = (body as { fileName?: unknown } | null)?.fileName;
      if (typeof fileName !== "string" || !validPlainAudioName(fileName)) {
        return json({ error: "Gecersiz dosya adi." }, 400);
      }
      const records = await repository.list();
      const target = records.find((record) => record.fileName === fileName);
      const deleted = await repository.delete(fileName);
      if (!deleted) return json({ error: "Dosya bulunamadi." }, 404);
      if (target) {
        for (const cache of [objectUrls, coverUrls]) {
          const cached = cache.get(target.id);
          if (cached) revokeObjectUrl(cached.url);
          cache.delete(target.id);
        }
      }
      return json({ deleted: true });
    }

    if (path === "/api/library" && method === "GET") {
      return json({ state: readPwaLibrary() });
    }

    if (path === "/api/library" && method === "PUT") {
      try {
        const body = await requestJson(input, init) as { state?: LibraryState };
        if (!body?.state || !writePwaLibrary(body.state)) {
          return json({ error: "Gecersiz kutuphane kaydi." }, 400);
        }
        return json({ state: readPwaLibrary() ?? EMPTY_LIBRARY });
      } catch {
        return json({ error: "Gecersiz kutuphane kaydi." }, 400);
      }
    }

    if (path === "/api/device-keys" && method === "GET") {
      return json({ bundle: readPwaTransferSettings() });
    }

    if (path === "/api/server" && method === "GET") {
      return json({ running: true, accessMode: "local", downloadsEnabled: false, version: "PWA" });
    }

    if (path === "/api/devices" && method === "GET") return json({ devices: [] });
    if (path === "/api/transfer" || path.startsWith("/api/transfer/")) {
      return json({ error: "Automatic PWA device transfer is not available." }, 501);
    }

    return httpFetch(input, init);
  }) as typeof fetch;
}
