import { NextResponse } from "next/server";

import { isHostRequest, type CookieReader } from "./host-access";

/** Guards the things that belong to the machine itself; hiding the buttons is not enough. */

const MESSAGE = "Bu islem yalnizca bu bilgisayardan yapilabilir.";

export function hostOnlyRejection(request: { cookies: CookieReader }): NextResponse | null {
  if (isHostRequest(request.cookies)) return null;
  return NextResponse.json({ error: MESSAGE, code: "HOST_ONLY", accessMode: "lan" }, { status: 403 });
}
