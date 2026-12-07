import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";

import { GET } from "../src/app/api/transfer/route";
import { transferJobs, type TransferJob } from "../src/lib/transfer";

const ORIGINAL = {
  lan: process.env.TURKIFY_LAN_TOKEN,
  host: process.env.TURKIFY_HOST_TOKEN,
};

function request(cookie?: string): NextRequest {
  return new NextRequest("http://localhost:3400/api/transfer", {
    headers: cookie ? { cookie } : {},
  });
}

function seedJob(): TransferJob {
  const job = {
    id: "privacy-test",
    deviceUrl: "http://phone:3401",
    state: "error",
    total: 1,
    copied: 0,
    skipped: 0,
    failed: 1,
    currentFile: "song.mp3",
    error: "ENOENT: open '/home/user/Musics/song.mp3'",
    lastError: "EACCES: rename '/home/user/Musics/song.mp3'",
    syncError: "ENOSPC: '/home/user/Musics'",
    settingsError: "EPERM: open '/home/user/.turkify-shared-settings.json'",
    startedAt: 1,
    finishedAt: 2,
  } as unknown as TransferJob;
  transferJobs.clear();
  transferJobs.set(job.id, job);
  return job;
}

test.beforeEach(() => {
  process.env.TURKIFY_LAN_TOKEN = "lan-token-1234567890";
  process.env.TURKIFY_HOST_TOKEN = "host-token-1234567890";
});

test.afterAll(() => {
  transferJobs.clear();
  if (ORIGINAL.lan === undefined) delete process.env.TURKIFY_LAN_TOKEN;
  else process.env.TURKIFY_LAN_TOKEN = ORIGINAL.lan;
  if (ORIGINAL.host === undefined) delete process.env.TURKIFY_HOST_TOKEN;
  else process.env.TURKIFY_HOST_TOKEN = ORIGINAL.host;
});

test("the host keeps the detailed transfer error", async () => {
  seedJob();
  const response = await GET(request("turkify_host=host-token-1234567890"));
  const { job } = (await response.json()) as { job: TransferJob };
  expect(job.error).toContain("/home/user/Musics/song.mp3");
  expect((job as unknown as Record<string, unknown>).lastError).toContain("EACCES");
});

test("a paired device gets fixed messages and no local paths", async () => {
  seedJob();
  const response = await GET(request("turkify_lan=lan-token-1234567890"));
  const { job } = (await response.json()) as { job: TransferJob };
  expect(job.error).toBe("Aktarim basarisiz.");
  expect((job as unknown as Record<string, unknown>).lastError).toBe("Bazi ogeler aktarilamadi.");
  expect(job.syncError).toBe("Kutuphane esitlenemedi.");
  expect(job.settingsError).toBe("Ayarlar alinamadi.");
  expect(JSON.stringify(job)).not.toContain("/home/user");
  expect(JSON.stringify(job)).not.toContain("ENOENT");
});