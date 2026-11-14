/**
 * Client-safe sync helpers. Anything that touches the disk lives in
 * ./musics-sync-server (server-only); importing fs here breaks the browser bundle.
 */

/**
 * Writes a track into the `Musics` folder.
 *
 * Downloaded tracks are already written there server side; this is for
 * files the user uploads themselves. A successful write returns just
 * `true`, nothing else is recorded.
 */
const MEDIA_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

function makeUploadId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, "");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Sends a locally selected audio or video file into the app's Musics folder.
 * Files larger than 2 MiB are uploaded in sequential 2 MiB chunks so mobile
 * WebView bridges and HTTP servers never buffer huge blobs in memory.
 */
export async function syncTrackToMusics(
  trackId: string,
  fileName: string,
  blob: Blob,
  isVideo?: boolean,
): Promise<boolean> {
  void trackId; // IndexedDB is gone; the id now derives from the disk name.
  const base = fileName.trim();
  if (!base) return false;
  const fallbackExt = isVideo ? ".mp4" : ".mp3";
  const name = /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}${fallbackExt}`;
  const videoQuery = isVideo ? "&video=1" : "";

  try {
    if (blob.size <= MEDIA_UPLOAD_CHUNK_BYTES) {
      const res = await fetch(
        `/api/media/save?name=${encodeURIComponent(name)}${videoQuery}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: blob,
        },
      );
      return res.ok;
    }

    const totalChunks = Math.ceil(blob.size / MEDIA_UPLOAD_CHUNK_BYTES);
    const uploadId = makeUploadId();
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const start = chunkIndex * MEDIA_UPLOAD_CHUNK_BYTES;
      const end = Math.min(blob.size, start + MEDIA_UPLOAD_CHUNK_BYTES);
      const chunk = blob.slice(start, end);
      const res = await fetch(
        `/api/media/save?name=${encodeURIComponent(name)}&uploadId=${encodeURIComponent(uploadId)}&chunkIndex=${chunkIndex}&totalChunks=${totalChunks}${videoQuery}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: chunk,
        },
      );
      if (!res.ok) return false;
    }
    return true;
  } catch {
    // Server down: pass silently; the user keeps listening via blob.
    return false;
  }
}
