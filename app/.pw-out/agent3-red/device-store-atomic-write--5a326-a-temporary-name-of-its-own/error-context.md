# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: device-store-atomic-write.spec.ts >> each save writes through a temporary name of its own
- Location: tests\device-store-atomic-write.spec.ts:105:5

# Error details

```
Error: both saves shared one temporary name: C:\Users\canyi\AppData\Local\Temp\turkify-device-store-rQljx1\.turkify-devices.json.tmp-26088 , C:\Users\canyi\AppData\Local\Temp\turkify-device-store-rQljx1\.turkify-devices.json.tmp-26088

expect(received).toBe(expected) // Object.is equality

Expected: 2
Received: 1
```

# Test source

```ts
  21  |  *
  22  |  * Runs against a throwaway data folder; the user's own device list is untouched.
  23  |  */
  24  | 
  25  | const previousDataDir = process.env.TURKIFY_DATA_DIR;
  26  | const STORE_NAME = ".turkify-devices.json";
  27  | 
  28  | let dataDir = "";
  29  | 
  30  | test.beforeAll(async () => {
  31  |   dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-device-store-"));
  32  |   process.env.TURKIFY_DATA_DIR = dataDir;
  33  | });
  34  | 
  35  | test.afterAll(async () => {
  36  |   if (previousDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
  37  |   else process.env.TURKIFY_DATA_DIR = previousDataDir;
  38  |   await fs.rm(dataDir, { recursive: true, force: true });
  39  | });
  40  | 
  41  | function storeFile(): string {
  42  |   return path.join(dataDir, STORE_NAME);
  43  | }
  44  | 
  45  | async function readStore(): Promise<{ devices: { url: string; token?: string }[]; mainUrl: string }> {
  46  |   return JSON.parse(await fs.readFile(storeFile(), "utf8"));
  47  | }
  48  | 
  49  | /** A device list as the settings page sends it: entries without any token. */
  50  | function pageSends(...urls: string[]): { devices: { id: string; name: string; url: string }[] } {
  51  |   return {
  52  |     devices: urls.map((url, index) => ({ id: `p${index}`, name: `Cihaz ${index}`, url })),
  53  |   };
  54  | }
  55  | 
  56  | async function seedPairedDevices(): Promise<void> {
  57  |   const { writeDevices } = await import("../src/lib/device-store");
  58  |   await writeDevices({
  59  |     devices: [
  60  |       { id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "a".repeat(64) },
  61  |       { id: "b", name: "Phone", url: "http://192.168.1.40:3401", token: "b".repeat(64) },
  62  |     ],
  63  |   });
  64  | }
  65  | 
  66  | /** Runs `run` with one `fs.readFile` of the store file failing, and counts the hits. */
  67  | async function withOneReadFailure(code: string, run: () => Promise<void>): Promise<number> {
  68  |   const real = fs.readFile;
  69  |   const target = path.resolve(storeFile());
  70  |   let failures = 0;
  71  |   (fs as { readFile: unknown }).readFile = async (file: unknown, ...rest: unknown[]) => {
  72  |     if (failures === 0 && path.resolve(String(file)) === target) {
  73  |       failures += 1;
  74  |       const error: NodeJS.ErrnoException = new Error(`${code}: injected, open '${String(file)}'`);
  75  |       error.code = code;
  76  |       throw error;
  77  |     }
  78  |     return (real as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
  79  |   };
  80  |   try {
  81  |     await run();
  82  |   } finally {
  83  |     (fs as { readFile: unknown }).readFile = real;
  84  |   }
  85  |   return failures;
  86  | }
  87  | 
  88  | /** The temporary names every save wrote through, in the order they were used. */
  89  | async function withTempNameRecorder(run: () => Promise<void>): Promise<string[]> {
  90  |   const real = fs.writeFile;
  91  |   const names: string[] = [];
  92  |   (fs as { writeFile: unknown }).writeFile = async (file: unknown, ...rest: unknown[]) => {
  93  |     const name = String(file);
  94  |     if (name.includes(`${STORE_NAME}.tmp-`)) names.push(name);
  95  |     return (real as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
  96  |   };
  97  |   try {
  98  |     await run();
  99  |   } finally {
  100 |     (fs as { writeFile: unknown }).writeFile = real;
  101 |   }
  102 |   return names;
  103 | }
  104 | 
  105 | test("each save writes through a temporary name of its own", async () => {
  106 |   const { writeDevices } = await import("../src/lib/device-store");
  107 | 
  108 |   const names = await withTempNameRecorder(async () => {
  109 |     await Promise.all([
  110 |       writeDevices({
  111 |         devices: [{ id: "a", name: "PC", url: "192.168.1.29:3400", token: "a".repeat(64) }],
  112 |       }),
  113 |       writeDevices({
  114 |         devices: [{ id: "b", name: "Phone", url: "192.168.1.40:3401", token: "b".repeat(64) }],
  115 |       }),
  116 |     ]);
  117 |   });
  118 | 
  119 |   expect(names, "both saves should have written a temporary file").toHaveLength(2);
  120 |   // The pid is the same for both, so only something per-save keeps them apart.
> 121 |   expect(new Set(names).size, `both saves shared one temporary name: ${names.join(" , ")}`).toBe(2);
      |                                                                                             ^ Error: both saves shared one temporary name: C:\Users\canyi\AppData\Local\Temp\turkify-device-store-rQljx1\.turkify-devices.json.tmp-26088 , C:\Users\canyi\AppData\Local\Temp\turkify-device-store-rQljx1\.turkify-devices.json.tmp-26088
  122 | });
  123 | 
  124 | test("two saves at the same moment never fight over the store file", async () => {
  125 |   const { writeDevices } = await import("../src/lib/device-store");
  126 | 
  127 |   for (let round = 0; round < 40; round += 1) {
  128 |     const results = await Promise.allSettled([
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
```