import { NextRequest, NextResponse } from "next/server";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isAllowedHandoffOrigin } from "../../../../lib/app-handoff";
import {
  createProfileDeleteMarker,
  executeDataDeletionPlan,
  planDataDeletion,
  type DataDeleteFileSystem,
  type DataDeletePlatform,
} from "../../../../lib/data-delete";
import { resolveDataDir } from "../../../../lib/data-dir";
import { normalizeDownloadDirInput } from "../../../../lib/download-dir";
import { hostOnlyRejection } from "../../../../lib/lan-guard";

export const dynamic = "force-dynamic";

const nodeFs: DataDeleteFileSystem = {
  lstat: (target) => lstat(target),
  readdir: (target) => readdir(target),
  rm: (target, options) => rm(target, options),
};

function platform(): DataDeletePlatform {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

function homeDir(): string {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function musicsDir(dataDir: string, home: string, kind: DataDeletePlatform): string {
  if (kind === "linux") return path.join(dataDir, "Musics");
  return path.join(home, "Music", "Turkify");
}

async function configuredDownloadDir(dataDir: string, home: string): Promise<string> {
  try {
    const raw = await readFile(path.join(dataDir, ".turkify-download-dir.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const dir =
      typeof parsed === "object" && parsed !== null
        ? normalizeDownloadDirInput((parsed as Record<string, unknown>).dir)
        : null;
    if (dir) return dir;
  } catch {
    // Missing or broken config falls back to the OS downloads folder.
  }
  return path.join(home, "Downloads");
}

function originRejection(request: NextRequest): NextResponse | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const host = request.headers.get("host") ?? request.nextUrl.host;
  if (isAllowedHandoffOrigin(origin, host, request.nextUrl.port)) {
    return null;
  }
  return NextResponse.json({ error: "Bu kaynağa izin verilmiyor." }, { status: 403 });
}

function failureText(result: {
  failures: { path: string; error: string }[];
  rejected: { path: string; reason: string }[];
}): string {
  return [
    ...result.failures.map((failure) => `${failure.path}: ${failure.error}`),
    ...result.rejected.map((entry) => `${entry.path}: ${entry.reason}`),
  ].join("; ");
}

/**
 * Host-only data deletion for the Next/launcher/PWA/dev surfaces.
 *
 * The packaged desktop app is served by the Rust proxy, which implements the
 * same scope in `desktop/src/data_delete.rs`; this route keeps the other
 * supported surfaces from silently doing nothing.
 */
export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request) ?? originRejection(request);
  if (rejected) return rejected;

  const dataDir = resolveDataDir();
  const home = homeDir();
  const kind = platform();
  const downloadDir = await configuredDownloadDir(dataDir, home);
  const plan = planDataDeletion({
    platform: kind,
    dataDir,
    appDir: path.resolve(process.cwd(), ".."),
    homeDir: home,
    musicsDir: musicsDir(dataDir, home, kind),
    downloadDir,
    cookiesFile: process.env.TURKIFY_COOKIES ?? null,
    includeMusics: true,
    now: Date.now(),
  });
  const result = await executeDataDeletionPlan(plan, nodeFs);

  const runtime = path.join(dataDir, ".runtime");
  try {
    await mkdir(runtime, { recursive: true });
    await writeFile(
      path.join(runtime, "migration-v1.json"),
      JSON.stringify({ version: 1, deleted: true, completedAt: Date.now() }),
      "utf8",
    );
    if (result.profileDirs.length > 0) {
      await writeFile(
        path.join(runtime, "data-delete-pending.json"),
        createProfileDeleteMarker(result.profileState),
        "utf8",
      );
    }
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: `Silme durumu yazılamadı: ${
          error instanceof Error ? error.message : String(error)
        }`,
        failures: result.failures,
        rejected: result.rejected,
        profileState: result.profileState,
      },
      { status: 500 },
    );
  }

  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: `Bazı dosyalar silinemedi: ${failureText(result)}`,
        failures: result.failures,
        rejected: result.rejected,
        profileState: result.profileState,
      },
      { status: 500 },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      deleted: true,
      profilePending: result.profileDirs.length > 0,
      profileState: result.profileState,
      deletedCount: result.deleted.length,
      preserved: result.preserved,
      rejected: result.rejected,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}