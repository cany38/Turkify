import { expect, test } from "@playwright/test";
import path from "path";
import { createRequire } from "module";

function freshUpdater() {
  const req = createRequire(path.join(process.cwd(), "package.json"));
  for (const key of Object.keys(req.cache)) {
    if (
      key.includes(`${path.sep}src${path.sep}lib${path.sep}update-install`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}update-state`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}update-store`)
    ) {
      delete req.cache[key];
    }
  }
  const state = req("./src/lib/update-state") as typeof import("../src/lib/update-state");
  const install = req("./src/lib/update-install") as typeof import("../src/lib/update-install");
  return { state, install };
}

test("W1-20-A02: openedBrowser is a terminal hand-off, not an install", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", href: "http://localhost/", search: "" },
    },
  });
  try {
    const { state, install } = freshUpdater();
    state.emitUpdate({
      status: {
        current: "1.0.0",
        available: true,
        version: "1.0.1",
        notes: null,
        notesI18n: null,
        date: null,
        supported: true,
      },
    });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ ok: true, needsPermission: false, openedBrowser: true }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    await install.installUpdate();

    expect(state.getUpdateSnapshot().install).toMatchObject({
      active: false,
      done: false,
      error: null,
      browserOpened: true,
      permissionRequired: false,
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});