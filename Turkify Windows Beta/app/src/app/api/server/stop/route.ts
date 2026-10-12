import { NextRequest, NextResponse } from "next/server";
import { hostOnlyRejection } from "../../../../lib/lan-guard";

export const dynamic = "force-dynamic";

// Stops server; host-only, responds before exit.
export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  setTimeout(() => process.exit(0), 250).unref?.();
  return NextResponse.json({ ok: true, stopping: true });
}
