import { expect, test } from "@playwright/test";

import { installNavHistory, pushNavLayer, turkifyBack } from "../src/lib/nav-history";

/*
 * The stack itself, without a browser: a fake window owns the guard entry and
 * the bridge. The e2e suite covers the real History API and the UI.
 */

class MemoryHistory {
  states: unknown[] = [{ turkifyNavGuard: true }];

  pushState(state: unknown) {
    this.states.push(state);
  }
}

class FakeWindow extends EventTarget {
  history = new MemoryHistory();
  navigator = { standalone: false };
}

test("back closes only the top level and a released level leaves no ghost", () => {
  const fake = new FakeWindow();
  const globals = globalThis as { window?: unknown };
  globals.window = fake;
  try {
    installNavHistory();
    const closed: string[] = [];
    const releasePage = pushNavLayer("page", () => closed.push("page"));
    pushNavLayer("player", () => closed.push("player"));
    pushNavLayer("menu", () => closed.push("menu"));

    expect(turkifyBack()).toBe(true);
    expect(closed).toEqual(["menu"]);

    // The menu was already closed by its own button: releasing it must not
    // swallow the next back press or close the player a second time.
    releasePage();
    expect(turkifyBack()).toBe(true);
    expect(closed).toEqual(["menu", "player"]);
    expect(turkifyBack()).toBe(false);
    expect(closed).toEqual(["menu", "player"]);
  } finally {
    delete globals.window;
  }
});
