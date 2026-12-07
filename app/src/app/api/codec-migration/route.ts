import { NextRequest, NextResponse } from "next/server";

import { parseAudioFormat } from "../../../lib/audio-format";
import {
  createCodecMigrationService,
  InvalidMigrationStateError,
  MigrationConflictError,
  type CodecMigrationJob,
} from "../../../lib/codec-migration";
import {
  downloadTrackedAudio,
  embedCoverInM4a,
  inspectAudioFile,
} from "../../../lib/external-audio";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import {
  acquireServerDownloadSlot,
  isYoutubeEnforcementError,
  serverDownloadQueue,
} from "../../../lib/server-download-queue";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const queuedDownload: typeof downloadTrackedAudio = async (input) => {
  const release = await acquireServerDownloadSlot("codec");
  try {
    return await downloadTrackedAudio(input);
  } catch (error) {
    if (isYoutubeEnforcementError(error)) serverDownloadQueue.pauseFor(60_000);
    throw error;
  } finally {
    release();
  }
};

const service = createCodecMigrationService({
  musicsDir: MUSICS_DIR,
  download: queuedDownload,
  embedCover: embedCoverInM4a,
  inspect: inspectAudioFile,
});

const globalRuns = globalThis as typeof globalThis & {
  __turkifyCodecMigrationRuns?: Map<string, Promise<void>>;
};
const activeRuns =
  globalRuns.__turkifyCodecMigrationRuns ??
  (globalRuns.__turkifyCodecMigrationRuns = new Map<string, Promise<void>>());

function publicStatus(job: CodecMigrationJob | null) {
  if (!job) return null;
  return {
    id: job.id,
    format: job.format,
    state: job.state,
    total: job.total,
    completed: job.completed,
    succeeded: job.succeeded,
    skipped: job.skipped,
    failed: job.failed,
    percent: job.percent,
    currentTitle: job.currentTitle,
    manualCount: job.manualCount,
    failures: job.failures,
  };
}

function ensureRunning(id: string): void {
  if (activeRuns.has(id)) return;
  const running = service
    .run(id)
    .then(() => undefined)
    .catch(async (error) => {
      console.error("Format dönüştürme durdu", error);
      try {
        await service.finish(id);
      } catch {
        // ignore
      }
    })
    .finally(() => {
      activeRuns.delete(id);
    });
  activeRuns.set(id, running);
}

export async function GET(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  try {
    const job = await service.getStatus();
    // GET is a read-only status probe. Resuming work belongs to the
    // host-only POST command, never to a status refresh.
    return NextResponse.json({ job: publicStatus(job) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json(
      { error: "Dönüştürme kaydı okunamadı; hiçbir dosyaya dokunulmadı." },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  let body: Record<string, unknown>;
  try {
    body = ((await request.json()) ?? {}) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Geçersiz istek gövdesi." }, { status: 400 });
  }

  try {
    if (body.action === "start") {
      const parsed = parseAudioFormat(body.format);
      if (!parsed.ok) {
        return NextResponse.json({ error: "Geçersiz ses formatı." }, { status: 400 });
      }
      const job = await service.start(parsed.value);
      ensureRunning(job.id);
      return NextResponse.json({ job: publicStatus(job) }, { status: 202 });
    }
    if (body.action === "retry" && typeof body.id === "string") {
      const job = await service.retry(body.id);
      ensureRunning(job.id);
      return NextResponse.json({ job: publicStatus(job) }, { status: 202 });
    }
    if (body.action === "dismiss" && typeof body.id === "string") {
      await service.dismiss(body.id);
      return NextResponse.json({ job: null });
    }
    if (body.action === "finish" && typeof body.id === "string") {
      const job = await service.finish(body.id);
      return NextResponse.json({ job: publicStatus(job) });
    }
    return NextResponse.json({ error: "Geçersiz dönüştürme işlemi." }, { status: 400 });
  } catch (error) {
    if (error instanceof MigrationConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof InvalidMigrationStateError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    return NextResponse.json({ error: "Dönüştürme başlatılamadı." }, { status: 500 });
  }
}
