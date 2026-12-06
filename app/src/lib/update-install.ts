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
    install: {
      active: false,
      done: false,
      progress: null,
      error: detail,
      permissionRequired: false,
      browserOpened: false,
    },
  });
}

function installDone(): void {
  emitUpdate({
    install: {
      active: true,
      done: true,
      progress: { phase: "done", percent: 100, downloaded: null, total: null, error: null },
      error: null,
      permissionRequired: false,
      browserOpened: false,
    },
  });
}

function installBrowserOpened(): void {
  emitUpdate({
    install: {
      active: false,
      done: false,
      progress: null,
      error: null,
      permissionRequired: false,
      browserOpened: true,
    },
  });
}

interface StreamResult {
  failure: string | null;
  done: boolean;
}

async function readStream(body: ReadableStream<Uint8Array>): Promise<StreamResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let failure: string | null = null;
  let done = false;
  let terminal = false;
  const handle = (event: InstallEvent) => {
    if (terminal) return;
    if (event.phase === "error") {
      terminal = true;
      failure = event.error ?? "";
      installFailed(failure);
      return;
    }
    if (event.phase === "done") {
      terminal = true;
      done = true;
      installDone();
      return;
    }
    emitUpdate({
      install: { active: true, done: false, progress: event, error: null },
    });
  };
  for (;;) {
    const { done: readerDone, value } = await reader.read();
    if (readerDone) break;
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
  return { failure, done };
}

type InstallReply =
  | { kind: "done" }
  | { kind: "browser" }
  | { kind: "permission" }
  | { kind: "error"; message: string };

function parseInstallReply(body: string): InstallReply | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const result = parsed as {
    ok?: unknown;
    needsPermission?: unknown;
    openedBrowser?: unknown;
    error?: unknown;
  };
  if (result.needsPermission === true) return { kind: "permission" };
  if (result.openedBrowser === true) return { kind: "browser" };
  const message =
    typeof result.error === "string" && result.error.trim().length > 0
      ? result.error.trim()
      : null;
  if (message !== null) return { kind: "error", message };
  if (result.ok === true) return { kind: "done" };
  if (result.ok === false) return { kind: "error", message: "Update could not be installed." };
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
      permissionRequired: false,
      browserOpened: false,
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
      const result = await readStream(response.body);
      if (result.failure !== null) return;
      if (!result.done) {
        installFailed("Update response ended before completion.");
      }
      return;
    }
    const reply = parseInstallReply(await response.text());
    if (reply === null) {
      installFailed("Update response was not recognized.");
      return;
    }
    if (reply.kind === "permission") {
      await fetch("/api/update/permission", { method: "POST", cache: "no-store" });
      emitUpdate({
        install: {
          active: false,
          done: false,
          progress: null,
          error: null,
          permissionRequired: true,
          browserOpened: false,
        },
      });
      return;
    }
    if (reply.kind === "browser") {
      installBrowserOpened();
      return;
    }
    if (reply.kind === "error") {
      installFailed(reply.message);
      return;
    }
    installDone();
  } catch (error) {
    installFailed(errorMessage(error));
  } finally {
    installInFlight = false;
  }
}