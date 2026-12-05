"use client";

import { UPDATER_ENABLED } from "./build-flavor";
import {
  parseInstallEvent,
  UPDATE_INSTALL_PATH,
  updateErrorDetail,
  type InstallEvent,
} from "./update";
import { emitUpdate, getUpdateSnapshot } from "./update-state";

let installInFlight = false;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  const text = String(error).trim();
  return text.length > 0 ? text : "unknown error";
}

function installFailed(detail: string): void {
  emitUpdate({
    install: { active: false, done: false, progress: null, error: detail },
  });
}

function installDone(): void {
  emitUpdate({
    install: {
      active: true,
      done: true,
      progress: { phase: "done", percent: 100, downloaded: null, total: null, error: null },
      error: null,
    },
  });
}

async function readStream(body: ReadableStream<Uint8Array>): Promise<string | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let failure: string | null = null;
  const handle = (event: InstallEvent) => {
    if (failure !== null) return;
    if (event.phase === "error") {
      failure = event.error ?? "";
      installFailed(failure);
      return;
    }
    if (event.phase === "done") {
      installDone();
      return;
    }
    emitUpdate({
      install: { active: true, done: false, progress: event, error: null },
    });
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const event = parseInstallEvent(JSON.parse(line));
        if (event !== null) handle(event);
      } catch {
        // A partial or non-event frame is not a reason to fail the install.
      }
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  const tail = buffer.trim();
  if (tail.length > 0) {
    try {
      const event = parseInstallEvent(JSON.parse(tail));
      if (event !== null) handle(event);
    } catch {
      // Same as above.
    }
  }
  return failure;
}

function jsonError(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const message = (parsed as { error?: unknown }).error;
      if (typeof message === "string" && message.trim().length > 0) return message.trim();
    }
  } catch {
    // Not JSON.
  }
  return null;
}

/**
 * User-initiated only. There is no timer and no fallback path: every failure
 * keeps the server's real reason on screen and leaves the button usable.
 */
export async function installUpdate(): Promise<void> {
  if (!UPDATER_ENABLED || installInFlight) return;
  const status = getUpdateSnapshot().status;
  if (!status?.available || !status.supported) return;
  installInFlight = true;
  emitUpdate({
    install: {
      active: true,
      done: false,
      progress: { phase: "download", percent: null, downloaded: null, total: null, error: null },
      error: null,
    },
  });
  try {
    const response = await fetch(UPDATE_INSTALL_PATH, {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Origin: window.location.origin,
        Referer: window.location.href,
      },
      body: "{}",
    });
    if (!response.ok) {
      installFailed(updateErrorDetail(await response.text(), response.status));
      return;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("x-ndjson") && response.body !== null) {
      const failure = await readStream(response.body);
      const current = getUpdateSnapshot();
      if (failure === null && !current.install.done && current.install.error === null) {
        // The stream ended cleanly; the installer took over from here.
        installDone();
      }
      return;
    }
    const body = await response.text();
    const message = jsonError(body);
    if (message !== null) {
      installFailed(message);
      return;
    }
    installDone();
  } catch (error) {
    installFailed(errorMessage(error));
  } finally {
    installInFlight = false;
  }
}
