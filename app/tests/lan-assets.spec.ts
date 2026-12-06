import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

import { config as proxyConfig, proxy } from "../src/proxy";

/** Uygulamadan yukari yuruyup kardes platformlari barindiran calisma alani kokunu bulur. */
function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(dir, "turkify android")) ||
      fs.existsSync(path.join(dir, "Turkify windows"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`workspace root not found above ${start}`);
}

/**
 * A LAN start binds 0.0.0.0, so Next's image optimizer fetches the source
 * image from the server with `Host: 0.0.0.0:<port>`. The pairing gate sees a
 * non-loopback host with no cookie and refuses it, and every optimized image
 * on the page breaks - the logo, track covers, the player artwork.
 *
 * Serving originals avoids that round-trip entirely, so the setting has to
 * stay on in every package that can be reached over the network.
 */
const PACKAGES = ["Turkify windows", "turkify mac", "turkify linux", "turkify android"];

test("image optimization stays off, or the LAN pairing gate breaks every image", () => {
  for (const name of PACKAGES) {
    const config = fs.readFileSync(
      path.join(findRepoRoot(__dirname), name, "app/next.config.ts"),
      "utf8",
    );
    expect(config, `${name}: images.unoptimized must stay true`).toMatch(
      /unoptimized:\s*true/,
    );
  }
});

test("the pairing gate keeps the manifest and app shell behind pairing", () => {
  const previous = process.env.TURKIFY_LAN_TOKEN;
  process.env.TURKIFY_LAN_TOKEN = "lan-secret";
  try {
    const matcher = new RegExp(`^${proxyConfig.matcher}$`);
    expect(matcher.test("/")).toBe(true);
    expect(matcher.test("/manifest.webmanifest")).toBe(true);
    expect(matcher.test("/_next/static/chunks/app.js")).toBe(false);
    expect(matcher.test("/_next/image")).toBe(false);
    expect(matcher.test("/favicon.ico")).toBe(false);

    for (const path of ["/", "/manifest.webmanifest"]) {
      const unpaired = proxy(
        new NextRequest(`http://localhost${path}`, {
          headers: { Host: "localhost" },
        }),
      );
      expect(unpaired.status).toBe(403);

      const paired = proxy(
        new NextRequest(`http://localhost${path}`, {
          headers: { Host: "localhost", Cookie: "turkify_lan=lan-secret" },
        }),
      );
      expect(paired.status).toBe(200);
    }
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_LAN_TOKEN;
    else process.env.TURKIFY_LAN_TOKEN = previous;
  }
});
