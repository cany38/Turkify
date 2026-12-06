import { expect, test } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { POST as deleteDataPost } from "../src/app/api/data/delete/route";
import {
  childDeletePath,
  createProfileDeleteMarker,
  createProfileDeleteState,
  DATA_DELETE_CHANNEL,
  DATA_DELETE_STORAGE_KEY,
  executeDataDeletionPlan,
  executeProfileDeleteAttempt,
  isDataDeleteNotice,
  isPathInside,
  isRemixExportFileName,
  isSafeDeleteRoot,
  migrationSourceCandidates,
  nextDeleteStage,
  nextProfileDeleteState,
  normalizeDeletePath,
  parseProfileDeleteMarker,
  planDataDeletion,
  profileDeleteBlocksSuccess,
  profileDeleteNotice,
  profileDeleteRetryDue,
  publishDataDeleted,
  type DataDeleteFileSystem,
  type DataDeletePlanInput,
  type ProfileDeleteState,
} from "../src/lib/data-delete";

const PLATFORM = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";

const nodeFs: DataDeleteFileSystem = {
  lstat: (target) => fs.promises.lstat(target),
  readdir: (target) => fs.promises.readdir(target),
  rm: (target, options) => fs.promises.rm(target, options),
};

const tempDirs: string[] = [];
const originalEnv = {
  TURKIFY_DATA_DIR: process.env.TURKIFY_DATA_DIR,
  TURKIFY_COOKIES: process.env.TURKIFY_COOKIES,
  TURKIFY_LAN_TOKEN: process.env.TURKIFY_LAN_TOKEN,
  TURKIFY_HOST_TOKEN: process.env.TURKIFY_HOST_TOKEN,
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function write(target: string, contents = "x"): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, contents);
}

test.afterEach(async () => {
  restoreEnv();
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
});

test("open shows the orange confirmation and cancel closes it", () => {
  expect(nextDeleteStage("closed", "open")).toBe("orange");
  expect(nextDeleteStage("orange", "cancel")).toBe("closed");
});

test("continue opens the red confirmation; confirm on orange is a mismatch", () => {
  expect(nextDeleteStage("orange", "continue")).toBe("red");
  expect(nextDeleteStage("orange", "confirm")).toBe("orange");
  expect(nextDeleteStage("orange", "cancel")).toBe("closed");
});

test("red confirmation deletes only after Onayla", () => {
  expect(nextDeleteStage("red", "confirm")).toBe("done");
  expect(nextDeleteStage("red", "cancel")).toBe("closed");
});

test("path normalization rejects relative, UNC and traversal escapes", () => {
  expect(normalizeDeletePath("C:\\Users\\a\\..\\b\\cookies.txt")).toBe("c:/Users/b/cookies.txt");
  expect(normalizeDeletePath("/tmp/a/../b")).toBe("/tmp/b");
  expect(normalizeDeletePath("relative/path")).toBeNull();
  expect(normalizeDeletePath("C:drive-relative")).toBeNull();
  expect(normalizeDeletePath("\\\\server\\share\\Turkify")).toBeNull();
  expect(normalizeDeletePath("//server/share")).toBeNull();
  expect(normalizeDeletePath("/tmp/a\0b")).toBeNull();
});

test("path containment rejects siblings, parents and unsafe roots", () => {
  expect(isPathInside("C:\\data\\Turkify", "c:\\data\\turkify\\cookies.txt")).toBe(true);
  expect(isPathInside("/srv/Turkify", "/srv/Turkify/.runtime/x")).toBe(true);
  expect(isPathInside("/srv/Turkify", "/srv/Turkify-evil/x")).toBe(false);
  expect(isPathInside("/srv/Turkify", "/srv/Turkify/../secret")).toBe(false);
  expect(isPathInside("/srv/Turkify", "/srv/Turkify")).toBe(false);
  expect(isPathInside("/srv/Turkify", "/srv/Turkify", { allowEqual: true })).toBe(true);

  expect(isSafeDeleteRoot("/")).toBe(false);
  expect(isSafeDeleteRoot("C:\\")).toBe(false);
  expect(isSafeDeleteRoot("/home/user", { homeDir: "/home/user" })).toBe(false);
  expect(isSafeDeleteRoot("/home/user/.local/share/Turkify", { homeDir: "/home/user" })).toBe(true);
  expect(childDeletePath("/tmp/Turkify", "../escape")).toBeNull();
  expect(childDeletePath("/tmp/Turkify", "sub/dir")).toBeNull();
});

test("remix export matcher only accepts app-generated names", () => {
  expect(isRemixExportFileName("Artist - Song (Normal).wav")).toBe(true);
  expect(isRemixExportFileName("Artist - Song (Slowed + Reverb).mp3")).toBe(true);
  expect(isRemixExportFileName("Artist - Song (1.25x reverb 40 bass 20) (2).m4a")).toBe(true);
  expect(isRemixExportFileName("Artist - Song (Remix).wav")).toBe(true);
  expect(isRemixExportFileName("Artist - Song (Live).mp3")).toBe(false);
  expect(isRemixExportFileName("notes.txt")).toBe(false);
  expect(isRemixExportFileName("../escape (Normal).wav")).toBe(false);
});

test("migration candidates stay inside known home folders", () => {
  expect(migrationSourceCandidates("windows", "C:\\Users\\a")).toEqual([
    "c:/Users/a/Desktop/Turkify",
    "c:/Users/a/Downloads/Turkify",
    "c:/Users/a/Documents/Turkify",
  ]);
  expect(migrationSourceCandidates("macos", "/Users/a")).toContain(
    "/Users/a/Downloads/turkify mac",
  );
  expect(migrationSourceCandidates("linux", "/home/a")).toEqual([
    "/home/a/Desktop/Turkify",
    "/home/a/Downloads/Turkify",
    "/home/a/Documents/Turkify",
  ]);
});

test("profile retry state stays visible until a successful retry", () => {
  let state = createProfileDeleteState(0);
  state = nextProfileDeleteState(state, {
    type: "schedule",
    paths: ["/tmp/profile/a", "/tmp/profile/a"],
    now: 1,
  });
  expect(state.phase).toBe("pending");
  expect(state.paths).toEqual(["/tmp/profile/a"]);
  expect(profileDeleteRetryDue(state, 1)).toBe(true);

  state = nextProfileDeleteState(state, { type: "attempt", now: 2 });
  state = nextProfileDeleteState(state, {
    type: "failure",
    error: "EPERM",
    now: 3,
    retryDelayMs: 1_000,
  });
  expect(state.phase).toBe("retry-scheduled");
  expect(state.nextRetryAt).toBe(1_003);
  expect(state.lastError).toBe("EPERM");
  expect(profileDeleteBlocksSuccess(state)).toBe(true);
  expect(profileDeleteRetryDue(state, 1_002)).toBe(false);
  expect(profileDeleteRetryDue(state, 1_003)).toBe(true);
  expect(profileDeleteNotice(state)).toContain("EPERM");

  const restored = parseProfileDeleteMarker(createProfileDeleteMarker(state));
  expect(restored).toEqual(state);

  state = nextProfileDeleteState(state, { type: "attempt", now: 4 });
  state = nextProfileDeleteState(state, { type: "failure", error: "EBUSY", now: 5 });
  state = nextProfileDeleteState(state, { type: "attempt", now: 6 });
  state = nextProfileDeleteState(state, { type: "failure", error: "EBUSY", now: 7 });
  expect(state.phase).toBe("failed");
  expect(state.nextRetryAt).toBeNull();
  expect(profileDeleteBlocksSuccess(state)).toBe(true);

  state = nextProfileDeleteState(state, { type: "success", now: 8 });
  expect(state.phase).toBe("done");
  expect(profileDeleteBlocksSuccess(state)).toBe(false);
  expect(profileDeleteNotice(state)).toBeNull();
});

test("legacy pending marker is still understood", () => {
  expect(parseProfileDeleteMarker('{"pending":true}')).toEqual({
    phase: "pending",
    paths: [],
    attempts: 0,
    lastError: null,
    nextRetryAt: null,
    updatedAt: 0,
  });
  expect(parseProfileDeleteMarker("not json")).toBeNull();
});

test("data delete broadcast uses the exact cross-tab contract", () => {
  const messages: unknown[] = [];
  const writes: [string, string][] = [];
  const notice = publishDataDeleted(123, {
    broadcast: (message) => messages.push(message),
    storage: { setItem: (key, value) => writes.push([key, value]) },
  });

  expect(DATA_DELETE_CHANNEL).toBe("turkify-data-delete");
  expect(DATA_DELETE_STORAGE_KEY).toBe("turkify:data-delete:v1");
  expect(notice).toEqual({ type: "data-deleted", at: 123 });
  expect(messages).toEqual([{ type: "data-deleted", at: 123 }]);
  expect(writes).toEqual([["turkify:data-delete:v1", JSON.stringify({ at: 123 })]]);
  expect(isDataDeleteNotice({ type: "data-deleted", at: 123 })).toBe(true);
  expect(isDataDeleteNotice({ type: "data-deleted" })).toBe(false);
  expect(isDataDeleteNotice({ type: "other", at: 123 })).toBe(false);
  expect(isDataDeleteNotice(null)).toBe(false);
});

test("deletion plan removes cookies/remix/migration data and preserves user media", async () => {
  const base = await makeTempDir("turkify-delete-plan-");
  const home = path.join(base, "home");
  const dataDir = path.join(base, "data");
  const appDir = path.join(base, "app");
  const downloads = path.join(base, "downloads");
  const musicsDir = path.join(base, "Music", "Turkify");

  await write(path.join(dataDir, "cookies.txt"), "secret");
  await write(path.join(dataDir, "ui-key.bin"));
  await write(path.join(dataDir, ".turkify-library.json"), "{}");
  await write(path.join(dataDir, ".runtime", "lan-token"));
  await write(path.join(dataDir, ".runtime", "webview2-app", "Preferences"));
  await write(path.join(dataDir, "unrelated.txt"), "keep");
  await write(path.join(appDir, "package.json"), "{}");
  await write(path.join(appDir, "Turkify.exe"), "bin");
  await write(path.join(musicsDir, "song.mp3"), "audio");
  await write(path.join(downloads, "Artist - Song (Normal).wav"), "remix");
  await write(path.join(downloads, "Artist - Song (Sped Up) (2).mp3"), "remix");
  await write(path.join(downloads, "Artist - Song (Live).mp3"), "user");
  await write(path.join(downloads, "notes.txt"), "user");
  await write(path.join(home, "Downloads", "Turkify", ".turkify-library.json"), "{}");
  await write(path.join(home, "Downloads", "Turkify", "Musics", "old.mp3"), "old");
  await write(path.join(home, "Downloads", "holiday.jpg"), "user");
  await write(path.join(home, "Documents", "Turkify", "not-app-data.txt"), "user");
  await write(path.join(base, "outside", "Turkify", ".turkify-devices.json"), "{}");

  const input: DataDeletePlanInput = {
    platform: PLATFORM,
    dataDir,
    appDir,
    homeDir: home,
    musicsDir,
    downloadDir: downloads,
    migrationSources: [
      path.join(home, "Downloads", "Turkify"),
      path.join(home, "Documents", "Turkify"),
      appDir,
    ],
    profileDirs: [path.join(dataDir, ".runtime", "webview2-app")],
    now: 10,
  };
  const plan = planDataDeletion(input);

  expect(plan.rejected).toEqual([]);
  expect(plan.preserved).toContainEqual({
    path: normalizeDeletePath(musicsDir),
    reason: "user-media",
  });
  expect(plan.preserved).toContainEqual({
    path: normalizeDeletePath(appDir),
    reason: "install-folder",
  });

  const result = await executeDataDeletionPlan(plan, nodeFs);

  expect(result.ok).toBe(true);
  expect(result.failures).toEqual([]);
  await expect(fs.promises.stat(path.join(dataDir, "cookies.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(dataDir, "ui-key.bin"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(dataDir, ".turkify-library.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(dataDir, ".runtime", "lan-token"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(dataDir, ".runtime", "webview2-app", "Preferences"))).resolves.toBeTruthy();
  await expect(fs.promises.readFile(path.join(dataDir, "unrelated.txt"), "utf8")).resolves.toBe("keep");
  await expect(fs.promises.readFile(path.join(appDir, "package.json"), "utf8")).resolves.toBe("{}");
  await expect(fs.promises.readFile(path.join(musicsDir, "song.mp3"), "utf8")).resolves.toBe("audio");
  await expect(fs.promises.stat(path.join(home, "Downloads", "Turkify"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.readFile(path.join(home, "Documents", "Turkify", "not-app-data.txt"), "utf8")).resolves.toBe("user");
  await expect(fs.promises.readFile(path.join(base, "outside", "Turkify", ".turkify-devices.json"), "utf8")).resolves.toBe("{}");
  await expect(fs.promises.stat(path.join(downloads, "Artist - Song (Normal).wav"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(downloads, "Artist - Song (Sped Up) (2).mp3"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.readFile(path.join(downloads, "Artist - Song (Live).mp3"), "utf8")).resolves.toBe("user");
  await expect(fs.promises.readFile(path.join(downloads, "notes.txt"), "utf8")).resolves.toBe("user");
  await expect(fs.promises.readFile(path.join(home, "Downloads", "holiday.jpg"), "utf8")).resolves.toBe("user");
  expect(result.profileState.phase).toBe("pending");
  expect(result.profileDirs).toContain(normalizeDeletePath(path.join(dataDir, ".runtime", "webview2-app")));
});

test("unsafe migration sources outside home are rejected and left untouched", async () => {
  const base = await makeTempDir("turkify-delete-unsafe-");
  const home = path.join(base, "home");
  const dataDir = path.join(base, "data");
  const outside = path.join(base, "outside", "Turkify");
  await write(path.join(dataDir, ".turkify-library.json"), "{}");
  await write(path.join(outside, ".turkify-devices.json"), "{}");

  const plan = planDataDeletion({
    platform: PLATFORM,
    dataDir,
    homeDir: home,
    migrationSources: [outside],
  });

  expect(plan.rejected).toContainEqual({
    path: normalizeDeletePath(outside),
    reason: "migration-source-outside-home",
  });
  const result = await executeDataDeletionPlan(plan, nodeFs);
  expect(result.ok).toBe(false);
  expect(result.rejected).toHaveLength(1);
  await expect(
    fs.promises.readFile(path.join(outside, ".turkify-devices.json"), "utf8"),
  ).resolves.toBe("{}");
});

test("a cookies override outside the data folder is preserved", async () => {
  const base = await makeTempDir("turkify-delete-cookies-");
  const dataDir = path.join(base, "data");
  const outsideCookies = path.join(base, "elsewhere", "cookies.txt");
  await write(path.join(dataDir, ".turkify-library.json"), "{}");
  await write(outsideCookies, "secret");

  const plan = planDataDeletion({
    platform: PLATFORM,
    dataDir,
    homeDir: path.join(base, "home"),
    cookiesFile: outsideCookies,
  });

  expect(plan.preserved).toContainEqual({
    path: normalizeDeletePath(outsideCookies),
    reason: "cookies-outside-data",
  });
  const result = await executeDataDeletionPlan(plan, nodeFs);
  expect(result.ok).toBe(true);
  await expect(fs.promises.readFile(outsideCookies, "utf8")).resolves.toBe("secret");
});

test("symlinked runtime folders are not followed outside the data root", async () => {
  const base = await makeTempDir("turkify-delete-symlink-");
  const dataDir = path.join(base, "data");
  const outside = path.join(base, "outside");
  await write(path.join(outside, "secret.txt"), "keep");
  await fs.promises.mkdir(dataDir, { recursive: true });

  try {
    await fs.promises.symlink(outside, path.join(dataDir, ".runtime"), "junction");
  } catch {
    test.skip(true, "symlink/junction creation is not permitted in this environment");
    return;
  }

  const plan = planDataDeletion({
    platform: PLATFORM,
    dataDir,
    homeDir: path.join(base, "home"),
    includeRemixExports: false,
    includeMigrationSources: false,
  });
  const result = await executeDataDeletionPlan(plan, nodeFs);

  expect(result.ok).toBe(false);
  expect(result.failures.some((failure) => failure.path.includes(".runtime"))).toBe(true);
  await expect(fs.promises.readFile(path.join(outside, "secret.txt"), "utf8")).resolves.toBe("keep");
});

test("failed deletion is reported and never claimed as success", async () => {
  const base = await makeTempDir("turkify-delete-fail-");
  const dataDir = path.join(base, "data");
  await write(path.join(dataDir, "cookies.txt"), "secret");
  await fs.promises.mkdir(path.join(dataDir, ".runtime"), { recursive: true });
  // A file where the runtime directory is expected makes the entry sweep fail.
  await fs.promises.rm(path.join(dataDir, ".runtime"), { recursive: true, force: true });
  await fs.promises.writeFile(path.join(dataDir, ".runtime"), "not a directory");

  const plan = planDataDeletion({ platform: PLATFORM, dataDir, homeDir: base });
  const result = await executeDataDeletionPlan(plan, nodeFs);

  expect(result.ok).toBe(false);
  expect(result.failures.length).toBeGreaterThan(0);
  expect(result.failures.some((failure) => failure.path.includes(".runtime"))).toBe(true);
});

test("profile retry deletes the profile only inside allowed roots", async () => {
  const base = await makeTempDir("turkify-profile-retry-");
  const profile = path.join(base, "data", ".runtime", "webview2-app");
  const outside = path.join(base, "outside-profile");
  await write(path.join(profile, "Preferences"));
  await write(path.join(outside, "Preferences"));

  let state: ProfileDeleteState = createProfileDeleteState(0);
  state = nextProfileDeleteState(state, {
    type: "schedule",
    paths: [profile, outside],
    now: 1,
  });

  const attempt = await executeProfileDeleteAttempt(state, nodeFs, [path.join(base, "data")], 2);
  expect(attempt.state.phase).toBe("retry-scheduled");
  expect(attempt.state.lastError).toContain("outside-profile");
  expect(attempt.failures.length).toBe(1);
  await expect(fs.promises.stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.readFile(path.join(outside, "Preferences"), "utf8")).resolves.toBe("x");

  const retry = await executeProfileDeleteAttempt(
    attempt.state,
    nodeFs,
    [path.join(base, "data"), base],
    3,
  );
  expect(retry.state.phase).toBe("done");
  expect(retry.failures).toEqual([]);
  await expect(fs.promises.stat(outside)).rejects.toMatchObject({ code: "ENOENT" });
});

test("data delete route executes the safe scope and schedules profile cleanup", async () => {
  const base = await makeTempDir("turkify-delete-route-");
  const home = path.join(base, "home");
  const dataDir = path.join(base, "data");
  const downloads = path.join(base, "downloads");

  process.env.TURKIFY_DATA_DIR = dataDir;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  delete process.env.TURKIFY_COOKIES;
  delete process.env.TURKIFY_LAN_TOKEN;
  delete process.env.TURKIFY_HOST_TOKEN;

  await write(path.join(dataDir, ".turkify-download-dir.json"), JSON.stringify({ dir: downloads }));
  await write(path.join(dataDir, "cookies.txt"), "secret");
  await write(path.join(dataDir, ".turkify-library.json"), "{}");
  await write(path.join(dataDir, ".runtime", "lan-token"), "token");
  await write(path.join(downloads, "Artist - Song (Normal).wav"), "remix");
  await write(path.join(downloads, "Artist - Song (Live).mp3"), "user");
  await write(path.join(home, "Downloads", "Turkify", ".turkify-library.json"), "{}");
  await write(path.join(home, "Downloads", "Turkify", "Musics", "old.mp3"), "old");
  await write(path.join(home, "Downloads", "holiday.jpg"), "user");

  const response = await deleteDataPost(
    new NextRequest("http://localhost/api/data/delete", {
      method: "POST",
      headers: { Origin: "http://localhost", Host: "localhost" },
    }),
  );
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.ok).toBe(true);
  expect(body.deleted).toBe(true);
  expect(body.profilePending).toBe(true);
  await expect(fs.promises.stat(path.join(dataDir, "cookies.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(dataDir, ".turkify-library.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(dataDir, ".runtime", "lan-token"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.stat(path.join(downloads, "Artist - Song (Normal).wav"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.readFile(path.join(downloads, "Artist - Song (Live).mp3"), "utf8")).resolves.toBe("user");
  await expect(fs.promises.stat(path.join(home, "Downloads", "Turkify"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.promises.readFile(path.join(home, "Downloads", "holiday.jpg"), "utf8")).resolves.toBe("user");

  const marker = parseProfileDeleteMarker(
    await fs.promises.readFile(path.join(dataDir, ".runtime", "data-delete-pending.json"), "utf8"),
  );
  expect(marker?.phase).toBe("pending");
  expect(marker?.paths.length).toBeGreaterThan(0);
});

test("data delete route rejects a cross-origin request", async () => {
  const base = await makeTempDir("turkify-delete-route-origin-");
  process.env.TURKIFY_DATA_DIR = path.join(base, "data");
  process.env.USERPROFILE = path.join(base, "home");
  process.env.HOME = path.join(base, "home");
  delete process.env.TURKIFY_LAN_TOKEN;

  const response = await deleteDataPost(
    new NextRequest("http://localhost/api/data/delete", {
      method: "POST",
      headers: { Origin: "https://evil.example", Host: "localhost" },
    }),
  );

  expect(response.status).toBe(403);
  await expect(fs.promises.stat(path.join(base, "data"))).rejects.toMatchObject({ code: "ENOENT" });
});