import { expect, test } from "@playwright/test";
import path from "path";
import { createRequire } from "module";

const req = createRequire(path.join(process.cwd(), "package.json"));
const externalAudioPath = req.resolve("./src/lib/external-audio.ts");
const streamResolvePath = req.resolve("./src/lib/stream-resolve.ts");

type RunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
};

type RunCommand = (
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  purpose?: string,
) => Promise<RunResult>;

function clearSharedState() {
  const globals = globalThis as typeof globalThis & {
    __turkifyStreamUrlCache?: Map<string, unknown>;
    __turkifyStreamFailCache?: Map<string, unknown>;
    __turkifyStreamInFlight?: Map<string, { controller?: AbortController }>;
    __turkifyInFlightResolutions?: Map<string, { controller?: AbortController }>;
  };
  for (const entry of globals.__turkifyStreamInFlight?.values() ?? []) {
    entry.controller?.abort();
  }
  for (const entry of globals.__turkifyInFlightResolutions?.values() ?? []) {
    entry.controller?.abort();
  }
  globals.__turkifyStreamUrlCache?.clear();
  globals.__turkifyStreamFailCache?.clear();
  globals.__turkifyStreamInFlight?.clear();
  globals.__turkifyInFlightResolutions?.clear();
}

function loadResolver(runCommand: RunCommand) {
  const actual = req(externalAudioPath) as Record<string, unknown>;
  req.cache[externalAudioPath]!.exports = { ...actual, runCommand };
  delete req.cache[streamResolvePath];
  return req(streamResolvePath) as typeof import("../src/lib/stream-resolve");
}

function restoreResolver() {
  delete req.cache[streamResolvePath];
  clearSharedState();
}

function deferredRunCommand() {
  const calls: Array<{ signal?: AbortSignal }> = [];
  const pending: Array<(result: RunResult) => void> = [];
  const runCommand: RunCommand = (_command, _args, _timeout, signal) => {
    calls.push({ signal });
    return new Promise<RunResult>((resolve) => {
      pending.push(resolve);
      if (signal?.aborted) {
        resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true });
        return;
      }
      signal?.addEventListener(
        "abort",
        () => resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true }),
        { once: true },
      );
    });
  };
  return {
    calls,
    runCommand,
    complete(result: RunResult) {
      for (const resolve of pending.splice(0)) resolve(result);
    },
  };
}

const spec = {
  cacheKey: "test:shared-abort",
  target: "https://www.youtube.com/watch?v=abc123",
  format: "opus",
  title: "Test",
  artist: "Artist",
  expectedDuration: 0,
  query: "",
} as const;

test.afterEach(() => {
  restoreResolver();
});

test("one of two callers can abort without killing the shared yt-dlp run", async () => {
  const stub = deferredRunCommand();
  const { resolveStream } = loadResolver(stub.runCommand);
  const first = new AbortController();
  const second = new AbortController();

  const firstResult = resolveStream(spec, first.signal);
  const secondResult = resolveStream(spec, second.signal);
  await expect.poll(() => stub.calls.length).toBe(1);

  first.abort();
  expect((await firstResult).aborted).toBe(true);
  expect(stub.calls[0]?.signal?.aborted).toBe(false);

  stub.complete({
    code: 0,
    stdout: "https://media.example/audio",
    stderr: "",
    timedOut: false,
    aborted: false,
  });
  const result = await secondResult;
  expect(result.url).toBe("https://media.example/audio");
  expect(result.aborted).toBe(false);
  expect(stub.calls).toHaveLength(1);
});

test("the last aborting caller aborts the shared yt-dlp run", async () => {
  const stub = deferredRunCommand();
  const { resolveStream } = loadResolver(stub.runCommand);
  const first = new AbortController();
  const second = new AbortController();

  const firstResult = resolveStream(spec, first.signal);
  const secondResult = resolveStream(spec, second.signal);
  await expect.poll(() => stub.calls.length).toBe(1);

  first.abort();
  expect((await firstResult).aborted).toBe(true);
  expect(stub.calls[0]?.signal?.aborted).toBe(false);

  second.abort();
  expect((await secondResult).aborted).toBe(true);
  expect(stub.calls[0]?.signal?.aborted).toBe(true);
  expect(stub.calls).toHaveLength(1);
});

test("an already-aborted caller does not spawn yt-dlp", async () => {
  const stub = deferredRunCommand();
  const { resolveStream } = loadResolver(stub.runCommand);
  const aborted = new AbortController();
  aborted.abort();

  const result = await resolveStream(spec, aborted.signal);
  expect(result.aborted).toBe(true);
  expect(stub.calls).toHaveLength(0);
});