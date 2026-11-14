/**
 * Cancel registry for ongoing download jobs: progressId -> kill.
 *
 * Lives in a separate module because route files may only export route
 * functions; the shared registry lives here and both routes use it. Kept on
 * globalThis so HMR does not reset it.
 */

const holder = globalThis as typeof globalThis & {
  __turkifyDownloadKills?: Map<string, () => void>;
};

export const downloadKills: Map<string, () => void> =
  holder.__turkifyDownloadKills ?? (holder.__turkifyDownloadKills = new Map());

/** Body validation also used by the cancel endpoint. */
export function parseCancelBody(body: unknown): { progressIds: string[] } | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  const raw =
    record.progressIds !== undefined
      ? record.progressIds
      : record.progressId !== undefined
        ? [record.progressId]
        : null;
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter(
    (id): id is string => typeof id === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(id),
  );
  return ids.length > 0 ? { progressIds: ids } : null;
}
