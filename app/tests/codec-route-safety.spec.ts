import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "module";
import { NextRequest } from "next/server";

function freshCodecRoute() {
  const req = createRequire(path.join(process.cwd(), "package.json"));
  for (const key of Object.keys(req.cache)) {
    if (
      key.includes(`${path.sep}src${path.sep}app${path.sep}api${path.sep}codec-migration${path.sep}`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}codec-migration`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}musics-dir`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}data-dir`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}track-meta`)
    ) {
      delete req.cache[key];
    }
  }
  return req("./src/app/api/codec-migration/route") as typeof import("../src/app/api/codec-migration/route");
}

test("W1-15-A06: GET codec migration is host-only and does not touch files", async () => {
  const previousData = process.env.TURKIFY_DATA_DIR;
  const previousLan = process.env.TURKIFY_LAN_TOKEN;
  const previousHost = process.env.TURKIFY_HOST_TOKEN;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-codec-get-"));
  process.env.TURKIFY_DATA_DIR = dir;
  delete process.env.TURKIFY_LAN_TOKEN;
  delete process.env.TURKIFY_HOST_TOKEN;
  try {
    const { GET } = freshCodecRoute();
    const before = await fs.promises.readdir(dir);
    const response = await GET(new NextRequest("http://localhost/api/codec-migration"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ job: null });
    expect(await fs.promises.readdir(dir)).toEqual(before);

    process.env.TURKIFY_LAN_TOKEN = "lan";
    process.env.TURKIFY_HOST_TOKEN = "host";
    const denied = await GET(new NextRequest("http://localhost/api/codec-migration"));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "HOST_ONLY" });
  } finally {
    if (previousData === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previousData;
    if (previousLan === undefined) delete process.env.TURKIFY_LAN_TOKEN;
    else process.env.TURKIFY_LAN_TOKEN = previousLan;
    if (previousHost === undefined) delete process.env.TURKIFY_HOST_TOKEN;
    else process.env.TURKIFY_HOST_TOKEN = previousHost;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("W1-15-A06: the GET handler never starts a migration", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/codec-migration/route.ts"),
    "utf8",
  );
  const getBody = source.slice(
    source.indexOf("export async function GET"),
    source.indexOf("export async function POST"),
  );
  expect(getBody).not.toContain("ensureRunning(");
  expect(getBody).not.toContain("service.start(");
  expect(getBody).not.toContain("service.run(");
  expect(getBody).toContain("hostOnlyRejection(request)");
});