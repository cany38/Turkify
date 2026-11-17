import { expect, test } from "@playwright/test";

import {
  createProgressId,
  downloadsAllowed,
  hostAccessMode,
  resolveAccessMode,
} from "../src/lib/access-mode";

test("loopback host is local, anything else is a LAN client", () => {
  expect(resolveAccessMode("localhost:3400")).toBe("local");
  expect(resolveAccessMode("127.0.0.1:3400")).toBe("local");
  expect(resolveAccessMode("127.0.0.2:3400")).toBe("local");
  expect(resolveAccessMode("[::1]:3400")).toBe("local");
  expect(resolveAccessMode("turkify.localhost:3400")).toBe("local");
  // A phone on the LAN and a Tailscale address both count as remote.
  expect(resolveAccessMode("192.168.1.20:3400")).toBe("lan");
  expect(resolveAccessMode("100.64.12.9:3400")).toBe("lan");
  // No Host header at all is treated as remote (fail closed).
  expect(resolveAccessMode(null)).toBe("lan");
  expect(resolveAccessMode("")).toBe("lan");
});

test("the decision never depends on the user agent", () => {
  // Same host, iPhone Safari: still local. The Host header is the only input.
  expect(resolveAccessMode("127.0.0.1:3400")).toBe("local");
  expect(hostAccessMode("localhost")).toBe("local");
  expect(hostAccessMode("192.168.1.20")).toBe("lan");
  expect(hostAccessMode("::1")).toBe("local");
});

test("downloads belong to the host only", () => {
  expect(downloadsAllowed("local")).toBe(true);
  expect(downloadsAllowed("lan")).toBe(false);
});

test("progress ids are produced without a secure context", () => {
  // iPhone over http://192.168.x.x has no crypto.randomUUID; the old call
  // threw a TypeError and the download hook died before it started.
  const ids = new Set<string>();
  for (let i = 0; i < 500; i += 1) {
    const id = createProgressId({});
    expect(id).toMatch(/^[0-9a-z-]{8,}$/);
    ids.add(id);
  }
  expect(ids.size).toBe(500);

  // getRandomValues without randomUUID (older Safari) is used when present.
  const partial = {
    getRandomValues: <T extends ArrayBufferView>(array: T): T => {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < view.length; i += 1) view[i] = (i * 7 + 3) % 256;
      return array;
    },
  };
  expect(createProgressId(partial)).toMatch(/^[0-9a-f-]{8,}$/);

  // randomUUID, when the browser has it, is still preferred.
  expect(createProgressId({ randomUUID: () => "11111111-2222-3333-4444-555555555555" })).toBe(
    "11111111-2222-3333-4444-555555555555",
  );
});
