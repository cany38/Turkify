import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { NextRequest, NextResponse } from "next/server";

import { isAllowedHandoffOrigin, parseHandoffEntries } from "../../../lib/app-handoff";
import { readBodyWithinLimit } from "../../../lib/body-limit";
import { resolveDataDir } from "../../../lib/data-dir";
import { hostOnlyRejection } from "../../../lib/lan-guard";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

// The handoff carries the YouTube API key and the rest of the Turkify
// localStorage, so another local user must not be able to read it. Windows
// ignores the mode; POSIX honours it, and a failure to tighten is fatal.
const RUNTIME_DIR_MODE = 0o700;
const HANDOFF_FILE_MODE = 0o600;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function originRejection(request: NextRequest): NextResponse | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const host = request.headers.get("host");
  if (isAllowedHandoffOrigin(origin, host, request.nextUrl.port)) return null;
  return NextResponse.json({ error: "Bu kaynaga izin verilmiyor." }, { status: 403 });
}

export async function PUT(request: NextRequest) {
  const rejected = hostOnlyRejection(request) ?? originRejection(request);
  if (rejected) return rejected;

  const raw = await readBodyWithinLimit(request, MAX_BODY_BYTES);
  if (raw === null) return NextResponse.json({ error: "Istek govdesi cok buyuk." }, { status: 413 });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }
  const entries = parseHandoffEntries(isRecord(body) ? body.entries : null);
  if (!entries) return NextResponse.json({ error: "Gecersiz aktarim kayitlari." }, { status: 400 });

  const runtimeDir = path.join(resolveDataDir(), ".runtime");
  const target = path.join(runtimeDir, "app-handoff.json");
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  // Windows ignores POSIX modes, so asking for them there is pointless and
  // chmod can report failure for reasons that do not matter on that platform.
  const posix = process.platform !== "win32";
  try {
    // mkdir and writeFile take the mode on creation only, so an already
    // existing directory and file are tightened explicitly afterwards.
    await fs.mkdir(runtimeDir, { recursive: true, ...(posix ? { mode: RUNTIME_DIR_MODE } : {}) });
    if (posix) await fs.chmod(runtimeDir, RUNTIME_DIR_MODE);
    await fs.writeFile(
      temporary,
      JSON.stringify({ savedAt: Date.now(), entries }),
      posix ? { encoding: "utf8", mode: HANDOFF_FILE_MODE } : "utf8",
    );
    if (posix) await fs.chmod(temporary, HANDOFF_FILE_MODE);
    await fs.rename(temporary, target);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }

  return NextResponse.json({ saved: true }, { headers: { "Cache-Control": "no-store" } });
}
