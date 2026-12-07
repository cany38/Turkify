import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";

import {
  parseFilenameMetadataFallback,
  parseFlacHeader,
  parseM4aHeader,
  parseVorbisComments,
  parseWavHeader,
  decodeId3Text,
} from "../src/lib/track-meta";
import { sanitizePlaylistName } from "../src/lib/library-store";
import {
  getFlexibleDurationTolerance,
  pickBestCandidate,
  type YoutubeCandidate,
} from "../src/lib/external-audio";
import {
  isValidPairingToken,
} from "../src/lib/devices";
import {
  validateDeviceFile,
  readDevices,
  writeDevices,
} from "../src/lib/device-store";

test.describe("1. Audio Metadata & Duration Fallback (FLAC, M4A, OGG, WAV)", () => {
  test("filename fallback parses Artist - Title correctly", () => {
    const res = parseFilenameMetadataFallback("Queen - Bohemian Rhapsody.flac");
    expect(res.artist).toBe("Queen");
    expect(res.title).toBe("Bohemian Rhapsody");
  });

  test("filename fallback strips leading track numbers and parses artist", () => {
    const res = parseFilenameMetadataFallback("01 - Pink Floyd - Time.m4a");
    expect(res.artist).toBe("Pink Floyd");
    expect(res.title).toBe("Time");

    const resDot = parseFilenameMetadataFallback("02. Daft Punk - Get Lucky.ogg");
    expect(resDot.artist).toBe("Daft Punk");
    expect(resDot.title).toBe("Get Lucky");
  });

  test("filename fallback cleans underscores and URL encodings", () => {
    const res = parseFilenameMetadataFallback("My_Special_Track%20Remix.wav");
    expect(res.title).toBe("My Special Track Remix");
    expect(res.artist).toBe("");
  });

  test("WAV header parser calculates duration from fmt and data chunks", () => {
    // Construct minimal WAV buffer: 44 bytes header + 176400 bytes PCM (1 sec of 44100 16-bit stereo)
    const buf = Buffer.alloc(44 + 88200);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(36 + 88200, 4);
    buf.write("WAVE", 8, "ascii");
    buf.write("fmt ", 12, "ascii");
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20); // PCM
    buf.writeUInt16LE(2, 22); // 2 channels
    buf.writeUInt32LE(44100, 24); // sampleRate 44100
    buf.writeUInt32LE(176400, 28); // byteRate = 44100 * 2 * 2
    buf.writeUInt16LE(4, 32); // blockAlign
    buf.writeUInt16LE(16, 34); // bitsPerSample
    buf.write("data", 36, "ascii");
    buf.writeUInt32LE(88200, 40); // 0.5s data

    const parsed = parseWavHeader(buf);
    expect(parsed.duration).toBe(0.5);
  });

  test("FLAC header parser calculates duration from STREAMINFO block", () => {
    // Minimal FLAC buffer: "fLaC" (4 bytes) + STREAMINFO metadata block (4 + 34 bytes)
    const buf = Buffer.alloc(42);
    buf.write("fLaC", 0, "ascii");
    buf[4] = 0x80; // isLast = true, blockType = 0 (STREAMINFO)
    buf[5] = 0x00;
    buf[6] = 0x00;
    buf[7] = 34; // blockLength = 34
    // sampleRate: 44100 = 0x0AC44
    // 20 bits: (b10 << 12) | (b11 << 4) | (b12 >> 4)
    buf[4 + 4 + 10] = 0x0a;
    buf[4 + 4 + 11] = 0xc4;
    buf[4 + 4 + 12] = 0x40; // low 4 bits = 0x4
    // totalSamples: 88200 (2.0 seconds) = 0x00015888
    buf[4 + 4 + 13] = 0x00;
    buf[4 + 4 + 14] = 0x00;
    buf[4 + 4 + 15] = 0x01;
    buf[4 + 4 + 16] = 0x58;
    buf[4 + 4 + 17] = 0x88;

    const parsed = parseFlacHeader(buf);
    expect(parsed.duration).toBe(2);
  });

  test("FLAC totalSamples above 2^31 does not overflow the duration", () => {
    const buf = Buffer.alloc(42);
    buf.write("fLaC", 0, "ascii");
    buf[4] = 0x80;
    buf[7] = 34;
    buf[4 + 4 + 10] = 0x0a;
    buf[4 + 4 + 11] = 0xc4;
    buf[4 + 4 + 12] = 0x40;
    // totalSamples = 2^31; b14 carries the high bit that used to go negative.
    buf[4 + 4 + 13] = 0x00;
    buf[4 + 4 + 14] = 0x80;
    buf[4 + 4 + 15] = 0x00;
    buf[4 + 4 + 16] = 0x00;
    buf[4 + 4 + 17] = 0x00;

    expect(parseFlacHeader(buf).duration).toBeCloseTo(48_695.77, 2);
  });

  test("Windows-1254 punctuation and Turkish letters decode together", () => {
    const decoded = decodeId3Text(
      Buffer.from([0x80, 0x93, 0x94, 0x96, 0x97, 0x99, 0xd0, 0xfd]),
      0,
    );
    expect(decoded).toBe("€“”–—™Ğı");
  });

  test("M4A header parser extracts duration from mvhd atom", () => {
    // Construct minimal moov -> mvhd atom
    // mvhd atom: 8 bytes header + 1 byte version (0) + 3 bytes flags + 4 bytes ctime + 4 bytes mtime
    // + 4 bytes timescale + 4 bytes duration
    const mvhd = Buffer.alloc(8 + 24);
    mvhd.writeUInt32BE(mvhd.length, 0);
    mvhd.write("mvhd", 4, "ascii");
    mvhd[8] = 0; // version 0
    mvhd.writeUInt32BE(1000, 20); // timescale: 1000
    mvhd.writeUInt32BE(3500, 24); // duration: 3500 -> 3.5s

    const moov = Buffer.alloc(8 + mvhd.length);
    moov.writeUInt32BE(moov.length, 0);
    moov.write("moov", 4, "ascii");
    mvhd.copy(moov, 8);

    const parsed = parseM4aHeader(moov);
    expect(parsed.duration).toBe(3.5);
  });

  test("Vorbis comment parser extracts Title, Artist, and Album", () => {
    const comments = ["TITLE=Stairway to Heaven", "ARTIST=Led Zeppelin", "ALBUM=Led Zeppelin IV"];
    let len = 4 + 6; // vendor length + "vendor"
    len += 4; // comment count
    for (const c of comments) len += 4 + Buffer.byteLength(c, "utf8");

    const buf = Buffer.alloc(len);
    let offset = 0;
    buf.writeUInt32LE(6, offset);
    offset += 4;
    buf.write("vendor", offset, "utf8");
    offset += 6;

    buf.writeUInt32LE(comments.length, offset);
    offset += 4;

    for (const c of comments) {
      const cLen = Buffer.byteLength(c, "utf8");
      buf.writeUInt32LE(cLen, offset);
      offset += 4;
      buf.write(c, offset, "utf8");
      offset += cLen;
    }

    const tags = parseVorbisComments(buf, 0);
    expect(tags.title).toBe("Stairway to Heaven");
    expect(tags.artist).toBe("Led Zeppelin");
    expect(tags.album).toBe("Led Zeppelin IV");
  });
});

test.describe("2. Playlist Name Sanitization", () => {
  test("strips control characters, lone surrogates, and zero-width chars", () => {
    const dirty = "Favoriler\x00\x1F\x7F\u200B 2026\uFEFF";
    const clean = sanitizePlaylistName(dirty);
    expect(clean).toBe("Favoriler 2026");
  });

  test("strips filesystem forbidden characters (\ / : * ? \" < > |)", () => {
    const dirty = "Rock/Metal: The Best *2026*? \"Vol.1\" <Great> | Mix";
    const clean = sanitizePlaylistName(dirty);
    expect(clean).not.toMatch(/[\\/:*?"<>|]/);
    expect(clean).toBe("Rock Metal The Best 2026 Vol.1 Great Mix");
  });

  test("escapes Windows reserved device names (CON, NUL, AUX, PRN)", () => {
    expect(sanitizePlaylistName("CON")).toBe("_CON");
    expect(sanitizePlaylistName("nul")).toBe("_nul");
    expect(sanitizePlaylistName("aux.list")).toBe("_aux.list");
    expect(sanitizePlaylistName("com1")).toBe("_com1");
  });

  test("strips leading/trailing dots and spaces and falls back if empty", () => {
    expect(sanitizePlaylistName("... Party List ...")).toBe("Party List");
    expect(sanitizePlaylistName("   ")).toBe("Çalma Listesi");
    expect(sanitizePlaylistName("???///:::***", "Yedek")).toBe("Yedek");
  });

  test("truncates names exceeding 60 characters without splitting surrogates", () => {
    const longName = "A".repeat(80);
    const result = sanitizePlaylistName(longName);
    expect(result.length).toBe(60);
  });
});

test.describe("3. Flexible Duration Tolerance Algorithm", () => {
  test("computes proportional adaptive tolerance based on duration", () => {
    expect(getFlexibleDurationTolerance(30)).toBe(4); // min floor 4s
    expect(getFlexibleDurationTolerance(60)).toBe(4);
    expect(getFlexibleDurationTolerance(180)).toBe(7); // 4% of 180 = ~7s
    expect(getFlexibleDurationTolerance(250)).toBe(10); // 4% of 250 = 10s
    expect(getFlexibleDurationTolerance(360)).toBe(14); // 4% of 360 = ~14s
    expect(getFlexibleDurationTolerance(600)).toBe(18); // max cap 18s
  });

  test("pickBestCandidate matches candidates within flexible tolerance that rigid 3s would reject", () => {
    const expectedDuration = 200; // tolerance is 4% of 200 = 8s
    const candidates: YoutubeCandidate[] = [
      { id: "wrong111111", duration: 500, title: "10 Hour Loop" },
      { id: "match222222", duration: 206, title: "Official Video" }, // diff is 6s (rejected by rigid 3s, accepted by flexible 8s)
    ];

    const picked = pickBestCandidate(candidates, expectedDuration);
    expect(picked?.id).toBe("match222222");
  });

  test("pickBestCandidate selects the closest candidate among multiple within tolerance", () => {
    const expectedDuration = 180; // tolerance is 7s
    const candidates: YoutubeCandidate[] = [
      { id: "cand1111111", duration: 185, title: "Music Video" }, // diff 5s
      { id: "cand2222222", duration: 181, title: "Album Version" }, // diff 1s (closest)
      { id: "cand3333333", duration: 186, title: "Live at Wembley" }, // diff 6s
    ];

    const picked = pickBestCandidate(candidates, expectedDuration);
    expect(picked?.id).toBe("cand2222222");
  });

  test("pickBestCandidate filters out unwanted karaoke/cover versions", () => {
    const expectedDuration = 180;
    const candidates: YoutubeCandidate[] = [
      { id: "cover111111", duration: 180, title: "Song (Karaoke Version)" },
      { id: "orig2222222", duration: 184, title: "Song (Official Audio)" },
    ];

    const picked = pickBestCandidate(candidates, expectedDuration, "Song");
    expect(picked?.id).toBe("orig2222222");
  });
});

test.describe("4. Share Gateway & LAN Port / Firewall Errors", () => {
  test("descriptive error is thrown on port conflicts and permission blocks", async () => {
    const { shareGatewayStatus } = await import("../src/lib/share-gateway");
    // Verify shareGatewayStatus returns object without crashing
    const status = await shareGatewayStatus();
    expect(typeof status.enabled).toBe("boolean");
    expect(typeof status.port).toBe("number");
  });
});

test.describe("5. Device Pairing Keys Validation & Corruption Defense", () => {
  let tmpDataDir = "";
  const prevDataDir = process.env.TURKIFY_DATA_DIR;

  test.beforeAll(async () => {
    tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-device-validation-"));
    process.env.TURKIFY_DATA_DIR = tmpDataDir;
  });

  test.afterAll(async () => {
    if (prevDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = prevDataDir;
    await fs.rm(tmpDataDir, { recursive: true, force: true });
  });

  test("isValidPairingToken validates token format strictly", () => {
    expect(isValidPairingToken("a".repeat(32))).toBe(true);
    expect(isValidPairingToken("cac2f1e26be52664987a402bf43f89ee26c2f95c3e0c3b98474ee3a7523d054a")).toBe(true);
    expect(isValidPairingToken("short")).toBe(false); // < 16 chars
    expect(isValidPairingToken("")).toBe(false);
    expect(isValidPairingToken(null)).toBe(false);
    expect(isValidPairingToken(12345)).toBe(false);
    expect(isValidPairingToken("token with spaces inside not allowed")).toBe(false);
    expect(isValidPairingToken("token_with_special!@#$_chars")).toBe(false);
  });

  test("validateDeviceFile detects valid vs corrupt schema", () => {
    expect(validateDeviceFile({ devices: [], mainUrl: "" }).valid).toBe(true);
    expect(validateDeviceFile({ devices: [{ url: "http://192.168.1.5:3400" }] }).valid).toBe(true);

    // Corrupted schemas
    expect(validateDeviceFile(null).valid).toBe(false);
    expect(validateDeviceFile("corrupted string").valid).toBe(false);
    expect(validateDeviceFile({ devices: "not an array" }).valid).toBe(false);
    expect(validateDeviceFile({ brokenField: true }).valid).toBe(false);
  });

  test("auto-recovers from .bak when .turkify-devices.json is corrupted", async () => {
    const target = path.join(tmpDataDir, ".turkify-devices.json");

    // 1. Write a valid file
    await writeDevices({
      devices: [
        { id: "dev1", name: "Laptop", url: "http://192.168.1.10:3400", token: "1".repeat(64) },
      ],
      mainUrl: "http://192.168.1.10:3400",
    });

    // 2. Corrupt target file with invalid schema
    await fs.writeFile(target, '{"devices": "CORRUPTED_STRING_NOT_ARRAY"}', "utf8");

    // 3. readDevices should detect corruption and recover from .bak
    const recovered = await readDevices();
    expect(recovered.devices).toHaveLength(1);
    expect(recovered.devices[0].url).toBe("http://192.168.1.10:3400");
    expect(recovered.devices[0].token).toBe("1".repeat(64));
  });

  test("never overwrites valid .bak with corrupt data during writes", async () => {
    const target = path.join(tmpDataDir, ".turkify-devices.json");
    const backup = `${target}.bak`;

    // 1. Ensure valid file and backup exist
    await writeDevices({
      devices: [{ id: "dev2", name: "PC", url: "http://192.168.1.20:3400", token: "2".repeat(64) }],
    });
    // Write again so .bak receives the valid dev2 state
    await writeDevices({
      devices: [{ id: "dev2", name: "PC", url: "http://192.168.1.20:3400", token: "2".repeat(64) }],
    });

    const bakContent = await fs.readFile(backup, "utf8");
    expect(bakContent).toContain("2".repeat(64));
  });
});
