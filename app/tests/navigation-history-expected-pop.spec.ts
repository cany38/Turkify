import { expect, test } from "@playwright/test";

import { installNavHistory, pushNavLayer, turkifyBack } from "../src/lib/nav-history";

/**
 * History that answers a programmatic back step asynchronously, like a real
 * browser. Two back steps scheduled in separate microtasks must both be
 * treated as ours when their popstate events arrive later.
 */
class AsyncHistory {
  private entries: unknown[] = [{ turkifyNavGuard: true }];
  private index = 0;

  constructor(private readonly owner: FakeWindow) {}

  get state(): unknown {
    return this.entries[this.index] ?? null;
  }

  pushState(state: unknown): void {
    this.entries = this.entries.slice(0, this.index + 1);
    this.entries.push(state);
    this.index = this.entries.length - 1;
  }

  replaceState(state: unknown): void {
    this.entries[this.index] = state;
  }

  back(): void {
    this.go(-1);
  }

  go(delta: number): void {
    const target = this.index + delta;
    setTimeout(() => {
      this.index = Math.max(0, Math.min(this.entries.length - 1, target));
      this.owner.dispatchEvent(new Event("popstate"));
    }, 0);
  }
}

class FakeWindow extends EventTarget {
  history = new AsyncHistory(this);
  navigator = { standalone: false };
}

test("expectedPop counts every in-flight back step across microtasks", async () => {
  const fake = new FakeWindow();
  const globals = globalThis as { window?: unknown };
  globals.window = fake;
  try {
    installNavHistory();
    const closed: string[] = [];
    pushNavLayer("page", () => closed.push("page"));
    pushNavLayer("player", () => closed.push("player"));
    pushNavLayer("menu", () => closed.push("menu"));

    expect(turkifyBack()).toBe(true);
    await Promise.resolve();
    expect(turkifyBack()).toBe(true);
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Both popstates belonged to the two programmatic steps; the remaining
    // layer must not be closed by the second one.
    expect(closed).toEqual(["menu", "player"]);

    expect(turkifyBack()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toEqual(["menu", "player", "page"]);
  } finally {
    delete globals.window;
  }
});