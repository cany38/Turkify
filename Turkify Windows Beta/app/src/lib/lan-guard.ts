import { NextResponse } from "next/server";

import { isHostRequest, type CookieReader } from "./host-access";

/**
 * Guards the things that belong to the machine itself: starting a download,
 * moving the download folder, stopping the server.
 *
 * Hiding the buttons is not enough - a paired phone can call the API by hand,
 * and a stale Home Screen cache can still hold a page with the old UI in it.
 */

const MESSAGE = "Bu islem yalnizca bu bilgisayardan yapilabilir.";

export function hostOnlyRejection(request: { cookies: CookieReader }): NextResponse | null {
  if (isHostRequest(request.cookies)) return null;
  return NextResponse.json({ error: MESSAGE, code: "HOST_ONLY", accessMode: "lan" }, { status: 403 });
}
