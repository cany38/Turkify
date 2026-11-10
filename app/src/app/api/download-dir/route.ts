import { NextRequest, NextResponse } from "next/server";
import {
  checkDownloadDir,
  normalizeDownloadDirInput,
  readDownloadDir,
  writeDownloadDir,
} from "../../../lib/download-dir";
import { hostOnlyRejection } from "../../../lib/lan-guard";

export const dynamic = "force-dynamic";

/**
 * Reads/writes the folder remix downloads go to.
 *
 * The choice lives on the server, not the browser: the server writes the
 * file, and the choice survives even a cleared localStorage.
 */
export async function GET(request: NextRequest) {
  // The path names a folder on this computer, right down to the user name:
  // only the machine that owns it reads it back.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  const info = await readDownloadDir();
  const problem = await checkDownloadDir(info.dir);
  return NextResponse.json({ ...info, problem });
}

export async function PUT(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Geçersiz istek." }, { status: 400 });
  }

  const dir = normalizeDownloadDirInput(
    typeof body === "object" && body !== null ? (body as Record<string, unknown>).dir : null,
  );
  if (!dir) {
    return NextResponse.json(
      { error: "Tam bir klasör yolu gerekli (örn. C:\\Users\\adin\\Downloads)." },
      { status: 400 },
    );
  }

  const problem = await checkDownloadDir(dir);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  try {
    await writeDownloadDir(dir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `Seçim kaydedilemedi: ${msg.slice(0, 200)}` },
      { status: 500 },
    );
  }
  return NextResponse.json({ dir, custom: true, problem: null });
}
