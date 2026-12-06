import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST as stopPost } from "../src/app/api/server/stop/route";
import {
  SERVER_PORT,
  buildServerStatus,
  serverUrl,
} from "../src/lib/server-status";

test("sunucu adresi Launcher portunu gosterir", () => {
  expect(serverUrl()).toBe("http://localhost:3405");
  expect(SERVER_PORT).toBe(3405);
});

test("durum suresi asagi yuvarlanir, negatif olmaz", () => {
  const status = buildServerStatus({
    startedAt: 1_000,
    now: 61_500,
    version: "0.1.0",
    accessMode: "local",
  });
  expect(status.running).toBe(true);
  expect(status.uptimeSeconds).toBe(60);
  expect(status.url).toBe("http://localhost:3405");
  expect(status.version).toBe("0.1.0");

  const negative = buildServerStatus({ startedAt: 5_000, now: 1_000, version: "x", accessMode: "local" });
  expect(negative.uptimeSeconds).toBe(0);
});

const LAN_ENV_KEYS = ["TURKIFY_LAN_TOKEN", "TURKIFY_HOST_TOKEN"] as const;

function saveLanEnv(): Array<readonly [string, string | undefined]> {
  return LAN_ENV_KEYS.map((key) => [key, process.env[key]] as const);
}

function restoreLanEnv(saved: Array<readonly [string, string | undefined]>): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function stopRequest(cookie?: string): NextRequest {
  const headers = new Headers({
    Origin: `http://localhost:${SERVER_PORT}`,
    Host: `localhost:${SERVER_PORT}`,
  });
  if (cookie) headers.set("Cookie", cookie);
  return new NextRequest(`http://localhost:${SERVER_PORT}/api/server/stop`, {
    method: "POST",
    headers,
  });
}

async function captureStop(request: NextRequest): Promise<{
  response: Awaited<ReturnType<typeof stopPost>>;
  timer: { callback: (() => void) | null };
}> {
  const originalSetTimeout = globalThis.setTimeout;
  const timer: { callback: (() => void) | null } = { callback: null };
  globalThis.setTimeout = ((callback: () => void) => {
    timer.callback = callback;
    return { unref() {} };
  }) as unknown as typeof setTimeout;
  try {
    return { response: await stopPost(request), timer };
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
}

test("stop route rejects requests without host authorization", async () => {
  const saved = saveLanEnv();
  process.env.TURKIFY_LAN_TOKEN = "lan-test";
  process.env.TURKIFY_HOST_TOKEN = "host-test";
  try {
    expect((await stopPost(stopRequest())).status).toBe(403);
    expect((await stopPost(stopRequest("turkify_lan=lan-test"))).status).toBe(403);
  } finally {
    restoreLanEnv(saved);
  }
});

test("stop route accepts the host cookie and schedules shutdown", async () => {
  const saved = saveLanEnv();
  process.env.TURKIFY_LAN_TOKEN = "lan-test";
  process.env.TURKIFY_HOST_TOKEN = "host-test";
  try {
    const { response, timer } = await captureStop(stopRequest("turkify_host=host-test"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, stopping: true });
    expect(timer.callback).not.toBeNull();
  } finally {
    restoreLanEnv(saved);
  }
});
