import { expect, test } from "@playwright/test";

import {
  collectTurkifyEntries,
  HANDOFF_MARKER_KEY,
  parseHandoffEntries,
  startAppHandoffExport,
} from "../src/lib/app-handoff";

function storage(entries: Record<string, string>): Storage {
  const values = new Map(Object.entries(entries));
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

test("collectTurkifyEntries keeps only Turkify entries and omits the import marker", () => {
  const entries = collectTurkifyEntries(storage({
    "turkify:locale:v1": "en",
    "turkify:eq:v1": "{\"bass\":0.2}",
    [HANDOFF_MARKER_KEY]: "123",
    "another-app": "leave this behind",
  }));

  expect(entries).toEqual({
    "turkify:locale:v1": "en",
    "turkify:eq:v1": "{\"bass\":0.2}",
  });
});

test("parseHandoffEntries accepts a plain object with valid keys and string values", () => {
  const entries = { "turkify:locale:v1": "tr", "turkify:empty": "" };
  expect(parseHandoffEntries(entries)).toEqual(entries);
});

test("parseHandoffEntries rejects non-plain objects and invalid keys or values", () => {
  expect(parseHandoffEntries(null)).toBeNull();
  expect(parseHandoffEntries([])).toBeNull();
  expect(parseHandoffEntries(new Date())).toBeNull();
  expect(parseHandoffEntries({ other: "value" })).toBeNull();
  expect(parseHandoffEntries({ "turkify:valid": 42 })).toBeNull();
  expect(parseHandoffEntries({ [`turkify:${"x".repeat(200)}`]: "value" })).toBeNull();
});

test("parseHandoffEntries enforces the 1000-entry limit", () => {
  const atLimit = Object.fromEntries(
    Array.from({ length: 1000 }, (_, index) => [`turkify:key:${index}`, String(index)]),
  );
  expect(parseHandoffEntries(atLimit)).toEqual(atLimit);
  expect(parseHandoffEntries({ ...atLimit, "turkify:key:1000": "1000" })).toBeNull();
});

test("startAppHandoffExport sends one opening request across development effect remounts", () => {
  const globals = globalThis as unknown as Record<"window" | "document" | "fetch", unknown>;
  const previous = { window: globals.window, document: globals.document, fetch: globals.fetch };
  let requests = 0;
  let stop: (() => void) | undefined;
  try {
    globals.window = { localStorage: storage({ "turkify:locale:v1": "tr" }) };
    globals.document = {
      visibilityState: "visible",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    globals.fetch = async () => {
      requests += 1;
      return new Response();
    };

    stop = startAppHandoffExport();
    stop();
    stop = startAppHandoffExport();
    stop();

    expect(requests).toBe(1);
  } finally {
    stop?.();
    if (previous.window === undefined) delete globals.window;
    else globals.window = previous.window;
    if (previous.document === undefined) delete globals.document;
    else globals.document = previous.document;
    if (previous.fetch === undefined) delete globals.fetch;
    else globals.fetch = previous.fetch;
  }
});
