/** Writes a user-uploaded track into the `Musics` folder. */
export async function syncTrackToMusics(
  trackId: string,
  fileName: string,
  blob: Blob,
): Promise<boolean> {
  void trackId; // IndexedDB is gone; the id now derives from the disk name.
  const base = fileName.trim();
  if (!base) return false;
  const name = /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.mp3`;

  try {
    const res = await fetch(`/api/media/save?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: blob,
    });
    if (!res.ok) return false;
    return true;
  } catch {
    // Server down: pass silently; the user keeps listening via blob.
    return false;
  }
}
