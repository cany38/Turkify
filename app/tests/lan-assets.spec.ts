import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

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

test("the pairing gate leaves Next's own build assets alone", () => {
  const proxy = fs.readFileSync(path.resolve(__dirname, "../src/proxy.ts"), "utf8");
  // _next/static must stay out of the matcher: those chunks carry no user data
  // and gating them only adds a cookie check to every asset request.
  expect(proxy).toContain("_next/static");
  // The page itself and the manifest must stay inside it - the manifest holds
  // the pairing token, so an unpaired device may never read it.
  expect(proxy).not.toContain('matcher: "/api/:path*"');
});
