export type DataDeleteStage = "closed" | "orange" | "red" | "done";
export type DataDeleteAction = "open" | "cancel" | "continue" | "confirm";

/** Cross-tab contract: the same channel and storage key in every tab. */
export const DATA_DELETE_CHANNEL = "turkify-data-delete";
export const DATA_DELETE_STORAGE_KEY = "turkify:data-delete:v1";

export interface DataDeleteNotice {
  type: "data-deleted";
  at: number;
  /** false when the server-side delete failed; listeners still stop writes. */
  ok?: boolean;
  /** The publishing page. BroadcastChannel also reaches listeners there. */
  origin?: string;
}

/** Identifies this page; set once per document load. */
const PAGE_ORIGIN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** True for a notice this page published itself. */
export function isOwnDataDeleteNotice(notice: DataDeleteNotice): boolean {
  return notice.origin === PAGE_ORIGIN;
}

export function isDataDeleteNotice(value: unknown): value is DataDeleteNotice {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.type === "data-deleted" &&
    typeof record.at === "number" &&
    Number.isFinite(record.at) &&
    (record.ok === undefined || typeof record.ok === "boolean") &&
    (record.origin === undefined || typeof record.origin === "string")
  );
}

export interface DataDeleteBroadcastTarget {
  /** Test seam; defaults to `window.localStorage`. */
  storage?: { setItem(key: string, value: string): void };
  /** Test seam; defaults to a short-lived BroadcastChannel. */
  broadcast?: (message: DataDeleteNotice) => void;
}

function publishNotice(
  at: number,
  ok: boolean,
  target: DataDeleteBroadcastTarget,
): DataDeleteNotice {
  const stamp = Number.isFinite(at) ? at : Date.now();
  const message: DataDeleteNotice = {
    type: "data-deleted",
    at: stamp,
    ...(ok ? {} : { ok: false }),
    origin: PAGE_ORIGIN,
  };
  const payload = JSON.stringify(ok ? { at: stamp } : { at: stamp, ok: false });

  if (target.storage) {
    try {
      target.storage.setItem(DATA_DELETE_STORAGE_KEY, payload);
    } catch {
      // Storage can be blocked; BroadcastChannel may still reach other tabs.
    }
  } else if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(DATA_DELETE_STORAGE_KEY, payload);
    } catch {
      // Storage can be blocked; BroadcastChannel may still reach other tabs.
    }
  }

  if (target.broadcast) {
    try {
      target.broadcast(message);
    } catch {
      // The storage event remains as fallback.
    }
  } else if (typeof BroadcastChannel !== "undefined") {
    try {
      const channel = new BroadcastChannel(DATA_DELETE_CHANNEL);
      channel.postMessage(message);
      channel.close();
    } catch {
      // The storage event remains as fallback.
    }
  }
  return message;
}

/**
 * Announces a completed profile deletion to every other tab.
 *
 * The BroadcastChannel message and the storage payload are intentionally the
 * same contract: `{ type: "data-deleted", at }` on the channel and `{ at }` in
 * `turkify:data-delete:v1`. Listeners must stop writes/playback and reload.
 */
export function publishDataDeleted(
  at: number,
  target: DataDeleteBroadcastTarget = {},
): DataDeleteNotice {
  return publishNotice(at, true, target);
}

/**
 * Failure counterpart. It keeps the same channel/type so every listener stops
 * writing, while `ok:false` records that the server copy may still exist.
 */
export function publishDataDeleteFailed(
  at: number,
  target: DataDeleteBroadcastTarget = {},
): DataDeleteNotice {
  return publishNotice(at, false, target);
}

export const LOCAL_LIBRARY_STORAGE_KEY = "turkify:library:v1";

/** Keys that must survive a local profile wipe (UI shell and reset signal). */
export const LOCAL_PROFILE_PRESERVE_KEYS = [
  "turkify:access:v1",
  "turkify:ui-unlocked:v1",
  "turkify:locale:v1",
  DATA_DELETE_STORAGE_KEY,
];

export interface LocalProfileStorage {
  readonly length: number;
  key(index: number): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocalProfileClearResult {
  removed: string[];
  tombstoned: boolean;
}

/**
 * Neutralizes the local profile before the post-delete reload.
 *
 * The library is replaced with an explicit `clearedAt` tombstone rather than
 * simply removed: `use-library` treats a missing server record plus a
 * tombstoned local record as "already deleted" and never re-uploads it.
 * Other `turkify:*` user-data keys are removed; access/UI unlock, locale and
 * the cross-tab reset marker are preserved.
 */
export function clearLocalProfileData(
  storage: LocalProfileStorage,
  at: number,
): LocalProfileClearResult {
  const stamp = Number.isFinite(at) ? at : Date.now();
  let tombstoned = false;
  try {
    storage.setItem(
      LOCAL_LIBRARY_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        likedIds: [],
        playlists: [],
        removedTrackIds: [],
        externalTracks: [],
        clearedAt: stamp,
      }),
    );
    tombstoned = true;
  } catch {
    // Storage may be blocked; the caller still reloads.
  }

  const remove: string[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key || !key.startsWith("turkify:")) continue;
      if (key === LOCAL_LIBRARY_STORAGE_KEY) continue;
      if (LOCAL_PROFILE_PRESERVE_KEYS.includes(key)) continue;
      remove.push(key);
    }
  } catch {
    return { removed: [], tombstoned };
  }
  for (const key of remove) {
    try {
      storage.removeItem(key);
    } catch {
      // Best effort; the tombstone still blocks library re-upload.
    }
  }
  return { removed: remove, tombstoned };
}

/** Two explicit confirmations: orange "Devam et" then red "Onayla". */
export function nextDeleteStage(stage: DataDeleteStage, action: DataDeleteAction): DataDeleteStage {
  if (action === "cancel") return "closed";
  if (action === "open") return stage === "closed" ? "orange" : stage;
  if (action === "continue") return stage === "orange" ? "red" : stage;
  if (action === "confirm") return stage === "red" ? "done" : stage;
  return stage;
}

export type DataDeletePlatform = "windows" | "linux" | "macos";

type NormalizedPath = string;

function pathKey(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value;
}

function isDrivePath(value: string): boolean {
  return /^[a-z]:\//.test(value);
}

/**
 * Turns a local absolute path into a `/` separated form.
 *
 * Relative paths, drive-relative paths (`C:foo`), UNC/network paths and null
 * bytes return null. This function never touches the filesystem; callers must
 * still use lstat and refuse symlinked path components before deleting.
 */
export function normalizeDeletePath(value: string): NormalizedPath | null {
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      text = text.slice(1, -1).trim();
    }
  }
  if (!text || text.includes("\0")) return null;
  if (/^(?:\\\\|\/\/)/.test(text)) return null;

  text = text.replace(/\\/g, "/");
  let prefix: string;
  let rest: string;
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(text);
  if (drive) {
    prefix = `${drive[1].toLowerCase()}:/`;
    rest = text.slice(drive[0].length);
  } else if (text.startsWith("/")) {
    prefix = "/";
    rest = text.slice(1);
  } else {
    return null;
  }

  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `${prefix}${parts.join("/")}`;
}

/** Strict lexical containment; `..` and sibling prefixes cannot escape. */
export function isPathInside(
  parent: string,
  candidate: string,
  options: { allowEqual?: boolean; caseInsensitive?: boolean } = {},
): boolean {
  const root = normalizeDeletePath(parent);
  const target = normalizeDeletePath(candidate);
  if (!root || !target) return false;
  const insensitive =
    options.caseInsensitive ?? (isDrivePath(root) || isDrivePath(target));
  const rootKey = pathKey(root, insensitive);
  const targetKey = pathKey(target, insensitive);
  if (rootKey === targetKey) return options.allowEqual === true;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return targetKey.startsWith(prefix);
}

function samePath(left: string, right: string): boolean {
  const a = normalizeDeletePath(left);
  const b = normalizeDeletePath(right);
  if (!a || !b) return false;
  return pathKey(a, isDrivePath(a) || isDrivePath(b)) ===
    pathKey(b, isDrivePath(a) || isDrivePath(b));
}

/**
 * Rejects filesystem roots, the home folder itself, and common system folders.
 * A data/delete root must be a specific folder the app can own.
 */
export function isSafeDeleteRoot(
  value: string,
  options: { homeDir?: string | null } = {},
): boolean {
  const normalized = normalizeDeletePath(value);
  if (!normalized) return false;
  if (normalized === "/" || /^[a-z]:\/$/.test(normalized)) return false;
  if (options.homeDir && samePath(normalized, options.homeDir)) return false;

  const lower = normalized.toLowerCase();
  const blocked = [
    "c:/windows",
    "c:/program files",
    "c:/program files (x86)",
    "c:/programdata",
    "c:/users",
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/home",
    "/library",
    "/private",
    "/program files",
    "/program files (x86)",
    "/programdata",
    "/root",
    "/sbin",
    "/system",
    "/tmp",
    "/usr",
    "/users",
    "/var",
    "/private/tmp",
    "/windows",
  ];
  return !blocked.some((entry) => lower === entry || lower === `${entry}/`);
}

/** Appends one safe path segment; separators and traversal are rejected. */
export function childDeletePath(parent: string, name: string): string | null {
  const root = normalizeDeletePath(parent);
  if (!root) return null;
  if (!name || name === "." || name === ".." || name.includes("\0")) return null;
  if (/[/\\]/.test(name)) return null;
  const joined = `${root.endsWith("/") ? root : `${root}/`}${name}`;
  return isPathInside(root, joined) ? joined : null;
}

const REMIX_EXPORT_NAME =
  / \((?:Normal|Remix|Slowed \+ Reverb|Sped Up|(?:\d+(?:\.\d+)?x)(?: reverb \d+)?(?: bass \d+)?|reverb \d+(?: bass \d+)?|bass \d+)\)(?: \(\d+\))?\.(?:wav|mp3|m4a)$/i;

/**
 * Only names produced by `remixFileName` (plus the server's ` (2)` suffix).
 * Other files in the download folder are user media and stay untouched.
 */
export function isRemixExportFileName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > 240) return false;
  if (name.includes("\0") || /[/\\]/.test(name)) return false;
  return REMIX_EXPORT_NAME.test(name);
}

/** Old app-data folders that the one-time migration may have used. */
export function migrationSourceCandidates(
  platform: DataDeletePlatform,
  homeDir: string | null | undefined,
): string[] {
  const home = homeDir ? normalizeDeletePath(homeDir) : null;
  if (!home) return [];
  const names = platform === "macos" ? ["turkify mac", "Turkify"] : ["Turkify"];
  const out: string[] = [];
  for (const folder of ["Desktop", "Downloads", "Documents"]) {
    for (const name of names) {
      const candidate = childDeletePath(childDeletePath(home, folder) ?? "", name);
      if (candidate) out.push(candidate);
    }
  }
  return out;
}

export interface ProfileDeleteState {
  phase: "idle" | "pending" | "retry-scheduled" | "failed" | "done";
  paths: string[];
  attempts: number;
  lastError: string | null;
  nextRetryAt: number | null;
  updatedAt: number;
}

export type ProfileDeleteEvent =
  | { type: "schedule"; paths: string[]; now: number }
  | { type: "attempt"; now: number }
  | { type: "success"; now: number }
  | { type: "failure"; error: string; now: number; retryDelayMs?: number }
  | { type: "reset"; now?: number };

export const PROFILE_DELETE_MAX_ATTEMPTS = 3;
export const PROFILE_DELETE_RETRY_BASE_MS = 60_000;

export function createProfileDeleteState(now = 0): ProfileDeleteState {
  return {
    phase: "idle",
    paths: [],
    attempts: 0,
    lastError: null,
    nextRetryAt: null,
    updatedAt: now,
  };
}

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const normalized = normalizeDeletePath(raw);
    if (!normalized) continue;
    const key = pathKey(normalized, isDrivePath(normalized));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

/**
 * Profile cleanup is deliberately separate from the data delete: the live
 * WebView profile can only be removed after the shell exits. Failures stay
 * visible as `retry-scheduled`/`failed` instead of being reported as success.
 */
export function nextProfileDeleteState(
  state: ProfileDeleteState,
  event: ProfileDeleteEvent,
): ProfileDeleteState {
  if (event.type === "reset") return createProfileDeleteState(event.now ?? 0);
  if (event.type === "schedule") {
    const paths = uniquePaths(event.paths);
    if (paths.length === 0) return createProfileDeleteState(event.now);
    return {
      phase: "pending",
      paths,
      attempts: 0,
      lastError: null,
      nextRetryAt: null,
      updatedAt: event.now,
    };
  }
  if (event.type === "attempt") {
    return {
      ...state,
      phase: state.phase === "idle" || state.phase === "done" ? "pending" : state.phase,
      attempts: state.attempts + 1,
      nextRetryAt: null,
      updatedAt: event.now,
    };
  }
  if (event.type === "success") {
    return {
      ...state,
      phase: "done",
      lastError: null,
      nextRetryAt: null,
      updatedAt: event.now,
    };
  }

  const attempts = Math.max(1, state.attempts);
  const exhausted = attempts >= PROFILE_DELETE_MAX_ATTEMPTS;
  const delay =
    event.retryDelayMs ??
    PROFILE_DELETE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1);
  return {
    ...state,
    phase: exhausted ? "failed" : "retry-scheduled",
    attempts,
    lastError: event.error.slice(0, 500),
    nextRetryAt: exhausted ? null : event.now + delay,
    updatedAt: event.now,
  };
}

export function profileDeleteRetryDue(state: ProfileDeleteState, now: number): boolean {
  if (state.paths.length === 0) return false;
  if (state.phase === "pending") return true;
  return (
    state.phase === "retry-scheduled" &&
    state.nextRetryAt !== null &&
    now >= state.nextRetryAt
  );
}

/** True when a response must not claim that the whole delete succeeded. */
export function profileDeleteBlocksSuccess(state: ProfileDeleteState): boolean {
  return state.phase === "retry-scheduled" || state.phase === "failed";
}

export function profileDeleteNotice(state: ProfileDeleteState): string | null {
  if (state.phase === "idle" || state.phase === "done") return null;
  if (state.phase === "pending") {
    return "Profil temizliği sonraki açılışa planlandı.";
  }
  if (state.phase === "retry-scheduled") {
    return `Profil silinemedi; yeniden denenecek. ${state.lastError ?? ""}`.trim();
  }
  return `Profil silinemedi: ${state.lastError ?? "bilinmeyen hata"}. Yeniden denemek için uygulamayı kapatıp açın.`;
}

export interface ProfileDeleteMarker {
  version: 1;
  pending: boolean;
  phase: ProfileDeleteState["phase"];
  paths: string[];
  attempts: number;
  lastError: string | null;
  nextRetryAt: number | null;
  updatedAt: number;
}

export function createProfileDeleteMarker(state: ProfileDeleteState): string {
  const marker: ProfileDeleteMarker = {
    version: 1,
    pending: state.phase !== "idle" && state.phase !== "done",
    phase: state.phase,
    paths: state.paths,
    attempts: state.attempts,
    lastError: state.lastError,
    nextRetryAt: state.nextRetryAt,
    updatedAt: state.updatedAt,
  };
  return JSON.stringify(marker);
}

/** Reads both the current marker and the legacy `{pending:true}` form. */
export function parseProfileDeleteMarker(raw: string): ProfileDeleteState | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const paths = Array.isArray(record.paths)
    ? uniquePaths(record.paths.filter((entry): entry is string => typeof entry === "string"))
    : [];
  const attempts =
    typeof record.attempts === "number" && Number.isFinite(record.attempts)
      ? Math.max(0, Math.floor(record.attempts))
      : 0;
  const lastError = typeof record.lastError === "string" ? record.lastError.slice(0, 500) : null;
  const nextRetryAt =
    typeof record.nextRetryAt === "number" && Number.isFinite(record.nextRetryAt)
      ? record.nextRetryAt
      : null;
  const updatedAt =
    typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0;
  const rawPhase = record.phase;
  const phase: ProfileDeleteState["phase"] =
    rawPhase === "pending" ||
    rawPhase === "retry-scheduled" ||
    rawPhase === "failed" ||
    rawPhase === "done"
      ? rawPhase
      : record.pending === true
        ? "pending"
        : "idle";
  return { phase, paths, attempts, lastError, nextRetryAt, updatedAt };
}

export type DataDeleteTarget =
  | {
      kind: "entries";
      path: string;
      reason: "app-data";
      roots: string[];
      names?: string[];
      prefixes?: string[];
      except?: string[];
      label: string;
    }
  | {
      kind: "path";
      path: string;
      pathType: "file" | "tree" | "any";
      reason: "cookies" | "app-data" | "migration-source";
      roots: string[];
      label: string;
    }
  | {
      kind: "matching-files";
      path: string;
      match: "remix-export";
      reason: "remix-export";
      roots: string[];
      label: string;
    };

export interface DataDeleteSkip {
  path: string;
  reason: string;
}

export interface DataDeletePlan {
  targets: DataDeleteTarget[];
  preserved: DataDeleteSkip[];
  rejected: DataDeleteSkip[];
  profileDirs: string[];
  profileRoots: string[];
  profileState: ProfileDeleteState;
}

export interface DataDeletePlanInput {
  platform: DataDeletePlatform;
  dataDir: string;
  appDir?: string | null;
  homeDir?: string | null;
  musicsDir?: string | null;
  /** The configured remix download folder. Defaults to `~/Downloads`. */
  downloadDir?: string | null;
  /** `TURKIFY_COOKIES`; only removed when it is inside the data folder. */
  cookiesFile?: string | null;
  /** Explicit migration sources discovered by the caller. */
  migrationSources?: string[];
  /** Extra WebView/WebKit profile folders to clean on the next launch. */
  profileDirs?: string[];
  includeAppData?: boolean;
  /** Media is left to the platform recycle flow unless explicitly requested. */
  includeMusics?: boolean;
  includeRemixExports?: boolean;
  includeMigrationSources?: boolean;
  now?: number;
}

function addUniqueTarget(targets: DataDeleteTarget[], target: DataDeleteTarget): void {
  if (targets.some((entry) => entry.kind === target.kind && entry.path === target.path)) {
    return;
  }
  targets.push(target);
}

function defaultProfileDirs(
  platform: DataDeletePlatform,
  dataDir: string | null,
  homeDir: string | null,
): string[] {
  if (platform === "macos") {
    if (!homeDir) return [];
    return ["WebKit", "Caches", "HTTPStorages"]
      .map((folder) => childDeletePath(childDeletePath(homeDir, "Library") ?? "", folder))
      .filter((value): value is string => Boolean(value))
      .map((folder) => childDeletePath(folder, "com.cany38.turkify.desktop"))
      .filter((value): value is string => Boolean(value));
  }
  if (!dataDir) return [];
  const runtime = childDeletePath(dataDir, ".runtime");
  const profile = runtime ? childDeletePath(runtime, "webview2-app") : null;
  return profile ? [profile] : [];
}

/**
 * Builds a deletion plan without touching the disk.
 *
 * The plan removes app metadata, cookies, app-generated remix exports and old
 * migration data. It never targets the install folder, the data root itself,
 * the user's download folder, or media folders. Callers must still execute it
 * with `executeDataDeletionPlan`, which re-checks containment and symlinks.
 */
export function planDataDeletion(input: DataDeletePlanInput): DataDeletePlan {
  const now = input.now ?? 0;
  const targets: DataDeleteTarget[] = [];
  const preserved: DataDeleteSkip[] = [];
  const rejected: DataDeleteSkip[] = [];

  const dataDir = normalizeDeletePath(input.dataDir);
  const homeDir = input.homeDir ? normalizeDeletePath(input.homeDir) : null;
  const appDir = input.appDir ? normalizeDeletePath(input.appDir) : null;
  const safeDataDir =
    dataDir && isSafeDeleteRoot(dataDir, { homeDir }) ? dataDir : null;

  if (appDir) preserved.push({ path: appDir, reason: "install-folder" });
  if (!safeDataDir) {
    if (dataDir) rejected.push({ path: dataDir, reason: "unsafe-data-root" });
  } else {
    const cookies = childDeletePath(safeDataDir, "cookies.txt");
    if (cookies) {
      addUniqueTarget(targets, {
        kind: "path",
        path: cookies,
        pathType: "file",
        reason: "cookies",
        roots: [safeDataDir],
        label: "YouTube cookies",
      });
    }

    if (input.includeAppData !== false) {
      addUniqueTarget(targets, {
        kind: "entries",
        path: safeDataDir,
        reason: "app-data",
        roots: [safeDataDir],
        names: ["ui-key.bin"],
        prefixes: [".turkify-"],
        label: "Uygulama verileri",
      });
      const runtime = childDeletePath(safeDataDir, ".runtime");
      if (runtime) {
        addUniqueTarget(targets, {
          kind: "entries",
          path: runtime,
          reason: "app-data",
          roots: [safeDataDir],
          except: ["webview2-app"],
          label: "Çalışma zamanı verileri",
        });
      }
    }

    const customCookies = input.cookiesFile
      ? normalizeDeletePath(input.cookiesFile)
      : null;
    if (customCookies) {
      if (isPathInside(safeDataDir, customCookies)) {
        addUniqueTarget(targets, {
          kind: "path",
          path: customCookies,
          pathType: "file",
          reason: "cookies",
          roots: [safeDataDir],
          label: "YouTube cookies",
        });
      } else {
        preserved.push({ path: customCookies, reason: "cookies-outside-data" });
      }
    }
  }

  const musicsDir = input.musicsDir ? normalizeDeletePath(input.musicsDir) : null;
  if (musicsDir) {
    if (input.includeMusics === true && safeDataDir && isPathInside(safeDataDir, musicsDir)) {
      addUniqueTarget(targets, {
        kind: "path",
        path: musicsDir,
        pathType: "tree",
        reason: "app-data",
        roots: [safeDataDir],
        label: "Müzik arşivi",
      });
    } else {
      preserved.push({ path: musicsDir, reason: "user-media" });
    }
  }

  if (input.includeRemixExports !== false) {
    const fallbackDownload = homeDir ? childDeletePath(homeDir, "Downloads") : null;
    const downloadDir = input.downloadDir
      ? normalizeDeletePath(input.downloadDir)
      : fallbackDownload;
    if (downloadDir) {
      const insideApp = appDir ? isPathInside(appDir, downloadDir, { allowEqual: true }) : false;
      if (!isSafeDeleteRoot(downloadDir, { homeDir }) || insideApp) {
        rejected.push({ path: downloadDir, reason: "unsafe-download-root" });
      } else {
        addUniqueTarget(targets, {
          kind: "matching-files",
          path: downloadDir,
          match: "remix-export",
          reason: "remix-export",
          roots: [downloadDir],
          label: "Remix dışa aktarımları",
        });
      }
    }
  }

  if (input.includeMigrationSources !== false) {
    const candidates = [
      ...migrationSourceCandidates(input.platform, homeDir),
      ...(input.migrationSources ?? []),
    ];
    const seen = new Set<string>();
    for (const raw of candidates) {
      const source = normalizeDeletePath(raw);
      if (!source) {
        rejected.push({ path: raw, reason: "invalid-migration-source" });
        continue;
      }
      const key = pathKey(source, isDrivePath(source));
      if (seen.has(key)) continue;
      seen.add(key);

      if (appDir && (samePath(source, appDir) || isPathInside(source, appDir) || isPathInside(appDir, source))) {
        preserved.push({ path: source, reason: "install-folder" });
        continue;
      }
      if (
        safeDataDir &&
        (samePath(source, safeDataDir) ||
          isPathInside(source, safeDataDir) ||
          isPathInside(safeDataDir, source))
      ) {
        preserved.push({ path: source, reason: "data-folder" });
        continue;
      }
      if (homeDir && samePath(source, homeDir)) {
        rejected.push({ path: source, reason: "unsafe-migration-source" });
        continue;
      }
      const insideHome = homeDir ? isPathInside(homeDir, source) : false;
      if (!insideHome || !isSafeDeleteRoot(source, { homeDir })) {
        rejected.push({ path: source, reason: "migration-source-outside-home" });
        continue;
      }
      addUniqueTarget(targets, {
        kind: "path",
        path: source,
        pathType: "tree",
        reason: "migration-source",
        roots: [homeDir as string],
        label: "Eski veri klasörü",
      });
    }
  }

  const profileRoots: string[] = [];
  if (safeDataDir) profileRoots.push(safeDataDir);
  if (homeDir && isSafeDeleteRoot(homeDir) === false) {
    // home itself is never a delete root, but profile folders below it are.
  }
  if (homeDir) profileRoots.push(homeDir);

  const profileCandidates = [
    ...defaultProfileDirs(input.platform, safeDataDir, homeDir),
    ...(input.profileDirs ?? []),
  ];
  const profileDirs: string[] = [];
  const profileSeen = new Set<string>();
  for (const raw of profileCandidates) {
    const profile = normalizeDeletePath(raw);
    if (!profile) {
      rejected.push({ path: raw, reason: "invalid-profile-path" });
      continue;
    }
    const key = pathKey(profile, isDrivePath(profile));
    if (profileSeen.has(key)) continue;
    profileSeen.add(key);
    const insideData = safeDataDir ? isPathInside(safeDataDir, profile) : false;
    const insideHome = homeDir ? isPathInside(homeDir, profile) : false;
    if (!insideData && !insideHome) {
      rejected.push({ path: profile, reason: "profile-outside-managed-roots" });
      continue;
    }
    profileDirs.push(profile);
  }

  const profileState = nextProfileDeleteState(createProfileDeleteState(now), {
    type: "schedule",
    paths: profileDirs,
    now,
  });

  return { targets, preserved, rejected, profileDirs, profileRoots, profileState };
}

export interface DataDeleteFileStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Structural subset of `fs.promises`; the module itself stays browser-safe. */
export interface DataDeleteFileSystem {
  lstat(path: string): Promise<DataDeleteFileStat>;
  readdir(path: string): Promise<string[]>;
  rm(path: string, options: { recursive?: boolean; force?: boolean }): Promise<void>;
}

export interface DataDeleteFailure {
  path: string;
  error: string;
}

export interface DataDeleteExecutionResult {
  ok: boolean;
  deleted: string[];
  missing: string[];
  preserved: DataDeleteSkip[];
  rejected: DataDeleteSkip[];
  failures: DataDeleteFailure[];
  profileDirs: string[];
  profileState: ProfileDeleteState;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function lstatOrNull(
  fs: DataDeleteFileSystem,
  target: string,
): Promise<DataDeleteFileStat | null> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

async function readdirOrNull(
  fs: DataDeleteFileSystem,
  target: string,
): Promise<string[] | null> {
  try {
    return await fs.readdir(target);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function relativeParts(root: string, target: string): string[] | null {
  if (!isPathInside(root, target, { allowEqual: true })) return null;
  if (samePath(root, target)) return [];
  const rootWithSlash = root.endsWith("/") ? root : `${root}/`;
  const rest = target.slice(rootWithSlash.length);
  return rest ? rest.split("/") : [];
}

async function inspectPath(
  fs: DataDeleteFileSystem,
  root: string,
  target: string,
): Promise<
  | { exists: false }
  | { exists: true; stat: DataDeleteFileStat; isSymlink: boolean }
> {
  const parts = relativeParts(root, target);
  if (!parts) throw new Error("Hedef izin verilen klasörün dışında.");
  let current = root;
  const rootStat = await lstatOrNull(fs, current);
  if (!rootStat) return { exists: false };
  if (rootStat.isSymbolicLink()) throw new Error("Kök klasör sembolik bağlantı.");
  if (!rootStat.isDirectory()) throw new Error("Kök klasör değil.");

  for (let index = 0; index < parts.length; index += 1) {
    current = `${current.endsWith("/") ? current : `${current}/`}${parts[index]}`;
    const stat = await lstatOrNull(fs, current);
    if (!stat) return { exists: false };
    const last = index === parts.length - 1;
    if (stat.isSymbolicLink()) {
      return { exists: true, stat, isSymlink: true };
    }
    if (!last && !stat.isDirectory()) {
      throw new Error("Ara yol klasör değil.");
    }
    if (last) return { exists: true, stat, isSymlink: false };
  }
  return { exists: true, stat: rootStat, isSymlink: false };
}

async function removeAny(
  fs: DataDeleteFileSystem,
  target: string,
  stat: DataDeleteFileStat,
): Promise<void> {
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    await fs.rm(target, { recursive: false, force: true });
    return;
  }
  await fs.rm(target, { recursive: true, force: true });
}

function matchesEntry(
  name: string,
  target: { names?: string[]; prefixes?: string[]; except?: string[] },
): boolean {
  if (target.except?.includes(name)) return false;
  const hasSelector =
    (target.names?.length ?? 0) > 0 || (target.prefixes?.length ?? 0) > 0;
  if (!hasSelector) return true;
  if (target.names?.includes(name)) return true;
  return target.prefixes?.some((prefix) => name.startsWith(prefix)) ?? false;
}

async function migrationSourceHasAppData(
  fs: DataDeleteFileSystem,
  source: string,
): Promise<boolean> {
  const entries = await readdirOrNull(fs, source);
  if (!entries) return false;
  if (
    entries.includes(".turkify-library.json") ||
    entries.includes(".turkify-meta.json") ||
    entries.includes(".turkify-devices.json")
  ) {
    return true;
  }
  if (!entries.includes("Musics")) return false;
  const musics = `${source.endsWith("/") ? source : `${source}/`}Musics`;
  const stat = await lstatOrNull(fs, musics);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  const children = await readdirOrNull(fs, musics);
  return Boolean(children && children.length > 0);
}

/**
 * Executes a plan with a caller-provided filesystem. Every target is checked
 * again: it must stay inside its allowed root and no path component may be a
 * symlink. Missing paths are harmless; failures are returned, never hidden.
 */
export async function executeDataDeletionPlan(
  plan: DataDeletePlan,
  fs: DataDeleteFileSystem,
): Promise<DataDeleteExecutionResult> {
  const deleted: string[] = [];
  const missing: string[] = [];
  const failures: DataDeleteFailure[] = [];
  const preserved: DataDeleteSkip[] = [...plan.preserved];

  for (const target of plan.targets) {
    try {
      const roots = target.roots
        .map((root) => normalizeDeletePath(root))
        .filter((root): root is string => Boolean(root));
      const root = roots.find((candidate) =>
        isPathInside(candidate, target.path, { allowEqual: true }),
      );
      if (!root) {
        failures.push({ path: target.path, error: "İzin verilen kök bulunamadı." });
        continue;
      }
      if (!isSafeDeleteRoot(root)) {
        failures.push({ path: target.path, error: "Güvensiz silme kökü." });
        continue;
      }
      const inspected = await inspectPath(fs, root, target.path);
      if (!inspected.exists) {
        missing.push(target.path);
        continue;
      }
      if (target.kind === "path") {
        if (target.pathType === "file" && inspected.stat.isDirectory()) {
          failures.push({ path: target.path, error: "Dosya bekleniyordu, klasör bulundu." });
          continue;
        }
        if (target.reason === "migration-source") {
          if (inspected.isSymlink || !inspected.stat.isDirectory()) {
            failures.push({ path: target.path, error: "Eski veri klasörü gerçek klasör değil." });
            continue;
          }
          if (!(await migrationSourceHasAppData(fs, target.path))) {
            preserved.push({ path: target.path, reason: "not-app-data" });
            continue;
          }
        }
        await removeAny(fs, target.path, inspected.stat);
        deleted.push(target.path);
        continue;
      }

      if (inspected.isSymlink || !inspected.stat.isDirectory()) {
        failures.push({ path: target.path, error: "Hedef klasör değil veya sembolik bağlantı." });
        continue;
      }
      const entries = await fs.readdir(target.path);
      if (target.kind === "matching-files") {
        for (const name of entries) {
          if (!isRemixExportFileName(name)) continue;
          const child = childDeletePath(target.path, name);
          if (!child) continue;
          const childInfo = await inspectPath(fs, root, child);
          if (!childInfo.exists) continue;
          if (childInfo.stat.isDirectory() && !childInfo.isSymlink) continue;
          await removeAny(fs, child, childInfo.stat);
          deleted.push(child);
        }
        continue;
      }

      for (const name of entries) {
        if (!matchesEntry(name, target)) continue;
        const child = childDeletePath(target.path, name);
        if (!child) {
          failures.push({ path: `${target.path}/${name}`, error: "Güvensiz girdi adı." });
          continue;
        }
        const childInfo = await inspectPath(fs, root, child);
        if (!childInfo.exists) continue;
        await removeAny(fs, child, childInfo.stat);
        deleted.push(child);
      }
    } catch (error) {
      failures.push({ path: target.path, error: errorMessage(error) });
    }
  }

  const profileState = plan.profileState;
  const ok =
    failures.length === 0 &&
    plan.rejected.length === 0 &&
    !profileDeleteBlocksSuccess(profileState);
  return {
    ok,
    deleted,
    missing,
    preserved,
    rejected: plan.rejected,
    failures,
    profileDirs: plan.profileDirs,
    profileState,
  };
}

export interface ProfileDeleteAttemptResult {
  state: ProfileDeleteState;
  deleted: string[];
  missing: string[];
  failures: DataDeleteFailure[];
}

/** Retries the deferred profile cleanup with the same path/symlink guards. */
export async function executeProfileDeleteAttempt(
  state: ProfileDeleteState,
  fs: DataDeleteFileSystem,
  allowedRoots: string[],
  now: number,
): Promise<ProfileDeleteAttemptResult> {
  let next = nextProfileDeleteState(state, { type: "attempt", now });
  const deleted: string[] = [];
  const missing: string[] = [];
  const failures: DataDeleteFailure[] = [];
  const roots = allowedRoots
    .map((root) => normalizeDeletePath(root))
    .filter((root): root is string => Boolean(root));

  if (next.paths.length === 0) {
    return {
      state: nextProfileDeleteState(next, { type: "success", now }),
      deleted,
      missing,
      failures,
    };
  }

  for (const profile of next.paths) {
    try {
      const root = roots.find((candidate) => isPathInside(candidate, profile));
      if (!root) {
        failures.push({ path: profile, error: "Profil izin verilen kökün dışında." });
        continue;
      }
      const inspected = await inspectPath(fs, root, profile);
      if (!inspected.exists) {
        missing.push(profile);
        continue;
      }
      if (inspected.isSymlink || !inspected.stat.isDirectory()) {
        failures.push({ path: profile, error: "Profil klasörü gerçek klasör değil." });
        continue;
      }
      await fs.rm(profile, { recursive: true, force: true });
      deleted.push(profile);
    } catch (error) {
      failures.push({ path: profile, error: errorMessage(error) });
    }
  }

  next = failures.length
    ? nextProfileDeleteState(next, {
        type: "failure",
        error: failures.map((failure) => `${failure.path}: ${failure.error}`).join("; "),
        now,
      })
    : nextProfileDeleteState(next, { type: "success", now });
  return { state: next, deleted, missing, failures };
}