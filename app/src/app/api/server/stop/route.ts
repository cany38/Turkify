import { NextRequest, NextResponse } from "next/server";
import { hostOnlyRejection } from "../../../../lib/lan-guard";
import { killAllChildren } from "../../../../lib/child-processes";

export const dynamic = "force-dynamic";

/**
 * Stops the server (the button in the Server section at the bottom of Settings).
 *
 * Only requests from this machine are accepted; another device on the
 * network gets a 403 even when it reaches the endpoint. Responds, then shuts
 * itself down shortly after so the response can reach the client.
 */
export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  setTimeout(() => {
    // The helpers are separate processes, so `process.exit` does not take
    // them along: the download helpers outlive the server and keep their
    // sockets. Kill them first, then leave.
    killAllChildren();
    process.exit(0);
  }, 250).unref?.();
  return NextResponse.json({ ok: true, stopping: true });
}
