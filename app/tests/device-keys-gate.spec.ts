import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";

const previous = {
  data: process.env.TURKIFY_DATA_DIR,
  lan: process.env.TURKIFY_LAN_TOKEN,
  host: process.env.TURKIFY_HOST_TOKEN,
};

let dataDir = "";

test.beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-device-keys-gate-"));
  process.env.TURKIFY_DATA_DIR = dataDir;
  process.env.TURKIFY_LAN_TOKEN = "lan-token-1234567890";
  process.env.TURKIFY_HOST_TOKEN = "host-token-1234567890";
});

test.afterAll(async () => {
  if (previous.data === undefined) delete process.env.TURKIFY_DATA_DIR;
  else process.env.TURKIFY_DATA_DIR = previous.data;
  if (previous.lan === undefined) delete process.env.TURKIFY_LAN_TOKEN;
  else process.env.TURKIFY_LAN_TOKEN = previous.lan;
  if (previous.host === undefined) delete process.env.TURKIFY_HOST_TOKEN;
  else process.env.TURKIFY_HOST_TOKEN = previous.host;
  await fs.rm(dataDir, { recursive: true, force: true });
});

function request(cookie?: string): NextRequest {
  return new NextRequest("http://localhost:3400/api/device-keys", {
    headers: cookie ? { cookie } : {},
  });
}

test("the host can read device keys while sharing is off", async () => {
  const { writeLanShareState } = await import("../src/lib/share-server");
  const { GET } = await import("../src/app/api/device-keys/route");
  await writeLanShareState(false);

  const response = await GET(request("turkify_host=host-token-1234567890"));
  expect(response.status).toBe(200);
});

test("a paired device cannot read device keys while sharing is off", async () => {
  const { writeLanShareState } = await import("../src/lib/share-server");
  const { GET } = await import("../src/app/api/device-keys/route");
  await writeLanShareState(false);

  const response = await GET(request("turkify_lan=lan-token-1234567890"));
  expect(response.status).toBe(403);
});

test("a paired device can read device keys while sharing is on", async () => {
  const { writeLanShareState } = await import("../src/lib/share-server");
  const { GET } = await import("../src/app/api/device-keys/route");
  await writeLanShareState(true);

  const response = await GET(request("turkify_lan=lan-token-1234567890"));
  expect(response.status).toBe(200);
});