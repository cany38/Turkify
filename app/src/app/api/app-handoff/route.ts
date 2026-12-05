import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { NextRequest, NextResponse } from "next/server";

import { parseHandoffEntries } from "../../../lib/app-handoff";
import { readBodyWithinLimit } from "../../../lib/body-limit";
import { resolveDataDir } from "../../../lib/data-dir";
import { hostOnlyRejection } from "../../../lib/lan-guard";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function originRejection(request: NextRequest): NextResponse | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const host = request.headers.get("host");
  const port = host?.includes(":")
    ? host.slice(host.lastIndexOf(":") + 1)
    : request.nextUrl.port;
  if (origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`) return null;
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
  try {
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.writeFile(temporary, JSON.stringify({ savedAt: Date.now(), entries }), "utf8");
    await fs.rename(temporary, target);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }

  return NextResponse.json({ saved: true }, { headers: { "Cache-Control": "no-store" } });
}
