# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: transfer.spec.ts >> an interrupted copy leaves nothing the library would read
- Location: tests\transfer.spec.ts:132:5

# Error details

```
Error: expect(received).toBe(expected) // Object.is equality

Expected: 2
Received: 0
```

# Test source

```ts
  46  |   expect(pending).toHaveLength(0);
  47  | });
  48  | 
  49  | test("the local folder is read without blowing up when it does not exist", async () => {
  50  |   const missing = path.join(os.tmpdir(), `turkify-absent-${Date.now()}`);
  51  |   expect((await localFileNames(missing)).size).toBe(0);
  52  | 
  53  |   const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-transfer-"));
  54  |   await fs.writeFile(path.join(dir, "One.mp3"), "x");
  55  |   await fs.writeFile(path.join(dir, ".turkify-meta.json"), "{}");
  56  |   const names = await localFileNames(dir);
  57  |   expect(names.has("one.mp3")).toBe(true);
  58  | });
  59  | 
  60  | test("a main device that refuses says so in words the user can act on", async () => {
  61  |   const refuse: typeof fetch = async () => new Response("no", { status: 403 });
  62  |   await expect(fetchRemoteTracks("http://pc:3400", undefined, refuse)).rejects.toThrow(
  63  |     /eslesme adresiyle yeniden ekle/i,
  64  |   );
  65  | });
  66  | 
  67  | test("junk entries in the remote list are dropped, good ones kept", async () => {
  68  |   const listing: typeof fetch = async () =>
  69  |     new Response(
  70  |       JSON.stringify([
  71  |         { fileName: "good.mp3", title: "Good", artist: "A" },
  72  |         { fileName: "../escape.mp3" },
  73  |         { fileName: "notes.txt" },
  74  |         "nonsense",
  75  |         null,
  76  |       ]),
  77  |       { status: 200, headers: { "Content-Type": "application/json" } },
  78  |     );
  79  |   const tracks = await fetchRemoteTracks("http://pc:3400", "tok", listing);
  80  |   expect(tracks).toHaveLength(1);
  81  |   expect(tracks[0]).toMatchObject({ fileName: "good.mp3", title: "Good", artist: "A" });
  82  | });
  83  | 
  84  | test("only one transfer can hold the slot, however many clicks arrive", async () => {
  85  |   const { reserveTransfer, releaseTransfer, runningTransfer, transferJobs } = await import(
  86  |     "../src/lib/transfer"
  87  |   );
  88  |   transferJobs.clear();
  89  | 
  90  |   // Two clicks landing in the same tick: the second must get nothing.
  91  |   const first = reserveTransfer("http://pc:3400");
  92  |   const second = reserveTransfer("http://pc:3400");
  93  |   expect(first).not.toBeNull();
  94  |   expect(second).toBeNull();
  95  |   expect(runningTransfer()?.id).toBe(first);
  96  | 
  97  |   // Once the first is done the slot frees up again.
  98  |   releaseTransfer(first!);
  99  |   expect(runningTransfer()).toBeNull();
  100 |   expect(reserveTransfer("http://pc:3400")).not.toBeNull();
  101 |   transferJobs.clear();
  102 | });
  103 | 
  104 | test("a second run copies nothing, because everything is already here", () => {
  105 |   // Idempotence is what makes pressing the button twice harmless: the second
  106 |   // pass compares against the folder as it now stands.
  107 |   const remote = [{ fileName: "a.mp3" }, { fileName: "b.m4a" }];
  108 |   const afterFirstRun = new Set(["a.mp3", "b.m4a"]);
  109 |   expect(pendingTransfers(remote, afterFirstRun)).toHaveLength(0);
  110 | 
  111 |   // And a track added on the main device since then is picked up on its own.
  112 |   const withNewTrack = [...remote, { fileName: "c.opus" }];
  113 |   expect(pendingTransfers(withNewTrack, afterFirstRun).map((t) => t.fileName)).toEqual(["c.opus"]);
  114 | });
  115 | 
  116 | test("a track with different file name but same externalId is not queued", () => {
  117 |   // Windows names by title-artist, APK by random hex: same song, other name.
  118 |   const remote = [{ fileName: "Tarkan - Dudu.m4a", externalId: "youtube-xyz" }];
  119 |   const local = new Set(["9f3a.m4a"]);
  120 |   const localExternalIds = new Set(["youtube-xyz"]);
  121 |   expect(pendingTransfers(remote, local, localExternalIds)).toHaveLength(0);
  122 | });
  123 | 
  124 | test("same externalId listed twice remotely is queued once", () => {
  125 |   const remote = [
  126 |     { fileName: "Tarkan - Dudu.m4a", externalId: "youtube-xyz" },
  127 |     { fileName: "Tarkan - Dudu1.m4a", externalId: "youtube-xyz" },
  128 |   ];
  129 |   expect(pendingTransfers(remote, new Set())).toHaveLength(1);
  130 | });
  131 | 
  132 | test("an interrupted copy leaves nothing the library would read", async () => {
  133 |   const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-partials-"));
  134 |   // What a process killed mid-copy leaves behind.
  135 |   await fs.writeFile(path.join(dir, "Song.mp3.part-1234-abcd"), "half");
  136 |   await fs.writeFile(path.join(dir, "Other.webm.part-9"), "half");
  137 |   // Real tracks and bookkeeping must survive the sweep untouched.
  138 |   await fs.writeFile(path.join(dir, "Song.mp3"), "whole");
  139 |   await fs.writeFile(path.join(dir, ".turkify-meta.json"), "{}");
  140 | 
  141 |   // A half file could never be taken for a track anyway: every name is gated
  142 |   // on an audio extension, and ".part-…" is not one. `/api/media/list` skips
  143 |   // it for the same reason, so the sweep is about disk space, not safety.
  144 |   expect(safeTransferName("Song.mp3.part-1234-abcd")).toBeNull();
  145 | 
> 146 |   expect(await sweepPartials(dir)).toBe(2);
      |                                    ^ Error: expect(received).toBe(expected) // Object.is equality
  147 | 
  148 |   const left = (await fs.readdir(dir)).sort();
  149 |   expect(left).toEqual([".turkify-meta.json", "Song.mp3"]);
  150 | });
  151 | 
  152 | test("sweeping a folder that is not there is not an error", async () => {
  153 |   const missing = path.join(os.tmpdir(), `turkify-absent-${Date.now()}`);
  154 |   expect(await sweepPartials(missing)).toBe(0);
  155 | });
  156 | 
```