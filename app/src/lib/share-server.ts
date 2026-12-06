import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveDataDir } from "./data-dir";


/**
 * Masaustu tek-tik LAN paylasiminin kalici durumu.
 *
 * Telefonda paylasim anahtari cihazda uretilir ve ayri bir soket acilir.
 * Buradaki karsiligi budur: eslesme anahtari `.runtime/lan-token` dosyasinda
 * durur ve ana sunucu yeniden baslasa bile aynidir. Acik/kapali bayragi ise
 * `.runtime/lan-share.json` dosyasindadir.
 *
 * Server-side only: `fs`/`os` kullanir, client bundle'a girmemelidir.
 */

// Uygulamanin kendisi 3402'de; gecit onunla cakismasin diye 3403'ten baslar.
export const LAN_SHARE_PORT = 3403;
const LAN_TOKEN_FILE = "lan-token";
const LAN_SHARE_STATE_FILE = "lan-share.json";

function runtimeDir(): string {
  return path.join(resolveDataDir(), ".runtime");
}

function isTokenShape(value: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(value);
}

const tokenGlobal = globalThis as typeof globalThis & {
  __turkifyLanTokenPending?: Promise<string> | null;
};

/**
 * Eslesme anahtari: varsa dosyadaki, yoksa uretilip dosyaya yazilan.
 *
 * Ayni anda gelen iki cagri ayni anahtari almali: biri dosyada hic olmayan bir
 * anahtarla QR kurarsa telefon 403 alir. Surec icinde tek uretim beklenir,
 * surecler arasinda da dosya `wx` ile yalnizca bir kez olusturulur.
 */
export function ensureLanShareToken(): Promise<string> {
  tokenGlobal.__turkifyLanTokenPending ??= readOrCreateToken().finally(() => {
    tokenGlobal.__turkifyLanTokenPending = null;
  });
  return tokenGlobal.__turkifyLanTokenPending;
}

const TOKEN_WAIT_ATTEMPTS = 50;
const TOKEN_WAIT_MS = 10;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readOrCreateToken(): Promise<string> {
  const dir = runtimeDir();
  const file = path.join(dir, LAN_TOKEN_FILE);
  const existing = await readLanShareToken();
  if (existing) return existing;
  const fresh = crypto.randomBytes(32).toString("hex");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(file, fresh, { encoding: "utf8", mode: 0o600, flag: "wx" });
    // Another process may have replaced the file between our create and
    // read; return what is actually on disk.
    return (await readLanShareToken()) ?? fresh;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // Another process created the file first. Its write may still be in
  // flight, so wait for a complete valid token instead of reading a
  // half-written value or replacing it with ours.
  for (let attempt = 0; attempt < TOKEN_WAIT_ATTEMPTS; attempt += 1) {
    const winner = await readLanShareToken();
    if (winner) return winner;
    await delay(TOKEN_WAIT_MS);
  }
  // The file exists but never became valid: repair it atomically, then
  // return the token that actually landed on disk.
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fs.writeFile(temporary, fresh, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
  return (await readLanShareToken()) ?? fresh;
}

/** Dosyadaki anahtari okur; yoksa null. Uretmez. */
export async function readLanShareToken(): Promise<string | null> {
  try {
    const raw = (await fs.readFile(path.join(runtimeDir(), LAN_TOKEN_FILE), "utf8")).trim();
    return isTokenShape(raw) ? raw : null;
  } catch {
    return null;
  }
}

export interface LanShareState {
  enabled: boolean;
  updatedAt: number;
}

export async function readLanShareState(): Promise<LanShareState> {
  try {
    const raw = await fs.readFile(path.join(runtimeDir(), LAN_SHARE_STATE_FILE), "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (parsed.enabled === true) {
      const updatedAt =
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? Math.max(0, Math.floor(parsed.updatedAt))
          : 0;
      return { enabled: true, updatedAt };
    }
  } catch {
    // Yok ya da bozuk: kapali sayilir, asla hata degil.
  }
  return { enabled: false, updatedAt: 0 };
}

export async function writeLanShareState(enabled: boolean): Promise<LanShareState> {
  const state: LanShareState = { enabled, updatedAt: Date.now() };
  const dir = runtimeDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, LAN_SHARE_STATE_FILE);
  // Yazim basina ayri gecici ad: ust uste gelen iki yazim ayni dosyaya
  // yazip birinin yeniden adlandirmasi ENOENT ile dusmesin.
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fs.writeFile(temporary, JSON.stringify(state), "utf8");
    await fs.rename(temporary, target);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
  return state;
}

/** Bilgisayarin icindeki sanal aglarin kart adlari; disaridan erisilemezler. */
const VIRTUAL_ADAPTER = /vethernet|\bwsl\b|hyper-v|docker|virtualbox|vbox|vmware|virbr|^veth|^br-|wireguard|openvpn|wintun|zerotier|nordlynx|protonvpn|mullvad|anyconnect|fortinet|fortissl|globalprotect|tap-windows|^tap$/i;

/**
 * Bu bilgisayarin yerel agdaki adresi.
 *
 * Tasiyicinin verdigi herkese acik adres sayilmaz: yalnizca ozel araliklar
 * (10/8, 172.16/12, 192.168/16) ve Tailscale (100.64/10) kabul edilir.
 * Uygun adres yoksa null doner; asla throw yok.
 */
export function lanShareAddress(): string | null {
  let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  try {
    interfaces = os.networkInterfaces();
  } catch {
    return null;
  }
  const candidates: { address: string; rank: number }[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry || entry.family !== "IPv4" || entry.internal) continue;
      const address = entry.address.trim();
      if (!isShareableAddress(address)) continue;
      // Gercek ag karti once, Tailscale sonra, sanal kartlar en son: Docker ve
      // sanal makineler 172.x adresi alir ve telefon oraya hic ulasamaz.
      const rank = VIRTUAL_ADAPTER.test(name) ? 2 : address.startsWith("100.") ? 1 : 0;
      candidates.push({ address, rank });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank);
  return candidates[0]?.address ?? null;
}

export function isShareableAddress(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => {
    if (!/^\d{1,3}$/.test(part)) return -1;
    return Number(part);
  });
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Gelen baglantinin guvenilir agdan gelip gelmedigi.
 *
 * Android'deki `TurkifyTransfer.isTrustworthyCleartextHost` kuralinin aynisi:
 * loopback, RFC1918 ve Tailscale araliklari. Node soketi IPv4'u IPv6
 * eslemeli (`::ffff:192.168.1.50`) verebilir; gecerli gomulu IPv4 varsa o
 * degerlendirilir, diger IPv6'lar reddedilir.
 */
export function isTrustedPeerAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const bare = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare) return false;
  if (bare.startsWith("::ffff:")) {
    const embedded = bare.slice("::ffff:".length);
    if (isShareableAddress(embedded)) return true;
    // Gecersiz gomulu adres IPv6 olarak degil, reddedilmis sayilir.
    if (embedded.includes(".")) return false;
  }
  if (bare === "localhost" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") return true;
  if (bare.endsWith(".localhost")) return true;
  if (/^127\.(\d{1,3}\.){2}\d{1,3}$/.test(bare)) return true;
  if (bare.includes(":")) return false;
  return isShareableAddress(bare);
}

/** `Cookie: a=1; turkify_lan=...` basligindan eslesme anahtarini cikarir. */
export function lanCookieValue(header: string | null | undefined, name: string): string | null {
  if (!header) return null;
  for (const pair of header.split(";")) {
    const entry = pair.trim();
    const mark = entry.indexOf("=");
    if (mark <= 0) continue;
    if (entry.slice(0, mark).trim() === name) {
      const value = entry.slice(mark + 1).trim();
      if (value) return value;
    }
  }
  return null;
}

/** Sabit sureli karsilastirma: yanlis anahtar zamanlamadan bilgi sizdirmaz. */
export function tokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
