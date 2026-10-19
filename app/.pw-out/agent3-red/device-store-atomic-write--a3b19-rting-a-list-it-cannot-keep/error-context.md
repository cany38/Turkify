# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: device-store-atomic-write.spec.ts >> PUT /api/devices fails the save instead of reporting a list it cannot keep
- Location: tests\device-store-atomic-write.spec.ts:205:5

# Error details

```
Error: the route answered as if the save had worked

expect(received).toBeUndefined()

Received: {Symbol(internal response): {"cookies": {"_headers": {}, "_parsed": Map {}}, "url": undefined}}
```

# Test source

```ts
  129 |       writeDevices({
  130 |         devices: [{ id: "a", name: "PC", url: "192.168.1.29:3400", token: "a".repeat(64) }],
  131 |       }),
  132 |       writeDevices({
  133 |         devices: [{ id: "b", name: "Phone", url: "192.168.1.40:3401", token: "b".repeat(64) }],
  134 |       }),
  135 |     ]);
  136 |     const refused = results
  137 |       .filter((result) => result.status === "rejected")
  138 |       .map((result) => String((result as PromiseRejectedResult).reason));
  139 |     expect(refused, `round ${round}: a save running beside the other one was refused`).toEqual([]);
  140 |   }
  141 | 
  142 |   expect(
  143 |     (await fs.readdir(dataDir)).filter((name) => name.includes(".tmp-")),
  144 |     "a temporary file was left behind",
  145 |   ).toEqual([]);
  146 | 
  147 |   const stored = await readStore();
  148 |   expect(stored.devices).toHaveLength(1);
  149 |   expect(stored.devices[0].token, "the device that won the race lost its token").toBeTruthy();
  150 | });
  151 | 
  152 | test("a store file that cannot be read refuses the save instead of dropping every token", async () => {
  153 |   const { writeDevices } = await import("../src/lib/device-store");
  154 |   await seedPairedDevices();
  155 | 
  156 |   let refused: NodeJS.ErrnoException | null = null;
  157 |   const injected = await withOneReadFailure("EBUSY", async () => {
  158 |     try {
  159 |       await writeDevices(pageSends("http://192.168.1.29:3400", "http://192.168.1.40:3401"));
  160 |     } catch (error) {
  161 |       refused = error as NodeJS.ErrnoException;
  162 |     }
  163 |   });
  164 | 
  165 |   expect(injected, "the injected read failure never happened").toBe(1);
  166 |   expect(refused?.code, "the save went through on an unreadable store file").toBe("EBUSY");
  167 | 
  168 |   const stored = await readStore();
  169 |   expect(stored.devices.map((device) => device.url)).toEqual([
  170 |     "http://192.168.1.29:3400",
  171 |     "http://192.168.1.40:3401",
  172 |   ]);
  173 |   expect(stored.devices.map((device) => device.token)).toEqual(["a".repeat(64), "b".repeat(64)]);
  174 | });
  175 | 
  176 | test("a store file that is simply not there yet is an empty list, not a failure", async () => {
  177 |   await fs.rm(storeFile(), { force: true });
  178 |   const { readDevices } = await import("../src/lib/device-store");
  179 | 
  180 |   expect(await readDevices()).toEqual({ devices: [], mainUrl: "" });
  181 | });
  182 | 
  183 | test("an ordinary save carries the stored tokens into the new list", async () => {
  184 |   const { readDevices, writeDevices } = await import("../src/lib/device-store");
  185 |   await seedPairedDevices();
  186 | 
  187 |   // Adding a third device from the page: two known ones keep their pairings.
  188 |   await writeDevices(
  189 |     pageSends("http://192.168.1.29:3400", "http://192.168.1.40:3401", "http://192.168.1.50:3401"),
  190 |   );
  191 | 
  192 |   const stored = await readStore();
  193 |   expect(stored.devices.map((device) => device.url)).toEqual([
  194 |     "http://192.168.1.29:3400",
  195 |     "http://192.168.1.40:3401",
  196 |     "http://192.168.1.50:3401",
  197 |   ]);
  198 |   expect(stored.devices.map((device) => device.token)).toEqual(["a".repeat(64), "b".repeat(64), undefined]);
  199 | 
  200 |   const reloaded = await readDevices();
  201 |   expect(reloaded.devices[0].token).toBe("a".repeat(64));
  202 |   expect(reloaded.devices[2].token).toBeUndefined();
  203 | });
  204 | 
  205 | test("PUT /api/devices fails the save instead of reporting a list it cannot keep", async () => {
  206 |   const { PUT } = await import("../src/app/api/devices/route");
  207 |   await seedPairedDevices();
  208 | 
  209 |   // The launcher is not in LAN mode here, so the host-only gate lets it past.
  210 |   const request = {
  211 |     headers: new Headers({ host: "localhost:3400" }),
  212 |     cookies: { get: () => undefined },
  213 |     json: async () => pageSends("http://192.168.1.29:3400", "http://192.168.1.40:3401"),
  214 |   } as unknown as Parameters<typeof PUT>[0];
  215 | 
  216 |   let answered: unknown;
  217 |   let failure: NodeJS.ErrnoException | null = null;
  218 |   const injected = await withOneReadFailure("EPERM", async () => {
  219 |     try {
  220 |       answered = await PUT(request);
  221 |     } catch (error) {
  222 |       failure = error as NodeJS.ErrnoException;
  223 |     }
  224 |   });
  225 | 
  226 |   expect(injected, "the injected read failure never happened").toBe(1);
  227 |   // A refused save is what Next turns into a 500; answering 200 would report a
  228 |   // list whose tokens had just been thrown away.
> 229 |   expect(answered, "the route answered as if the save had worked").toBeUndefined();
      |                                                                    ^ Error: the route answered as if the save had worked
  230 |   expect(failure?.code).toBe("EPERM");
  231 | 
  232 |   const stored = await readStore();
  233 |   expect(stored.devices.map((device) => device.token)).toEqual(["a".repeat(64), "b".repeat(64)]);
  234 | });
```