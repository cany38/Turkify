import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";

import { LAN_COOKIE } from "./host-access";
import { readLibraryFile } from "./library-store";
import { MUSICS_DIR } from "./musics-dir";

import {
  LAN_SHARE_PORT,
  ensureLanShareToken,
  isTrustedPeerAddress,
  lanCookieValue,
  lanShareAddress,
  readLanShareState,
  tokensEqual,
  writeLanShareState,
} from "./share-server";
import { stagedSettings } from "./staged-settings";
import { readTrackMeta } from "./track-meta";
import { readSharedSettings } from "./transfer";

/**
 * Windows paylasim ag gecidi: ayri bir HTTP sunucusu (3401).
 *
 * Android'deki `TurkifyLanServer` sinifinin karsiligidir: ana uygulama
 * loopback'te kalir, bu gecit 0.0.0.0:3401 dinler ve yalnizca okuma
 * endpoint'lerini sunar. Cekme tarafinda hicbir sey degismez: karsi cihaz
 * bunu normal bir Turkify kaynagi gibi gorur.
 *
 * Sunulmayanlar (Android ile ayni):
 * - Yazma endpoint'i yok. Her route GET/HEAD; bilinmeyen yol 404.
 * - Host hakki yok. Indirme baslatma, klasor degistirme, sunucu durdurma
 *   burada hicbir zaman acilmaz.
 * - Guvenilir ag disi baglanti yok. Karsilas IP loopback/RFC1918/Tailscale
 *   degilse baslik okunmadan baglanti kapatilir.
 * - Anahtarsiz eslesme yok. `/api/server` erisilebilirlik yoklamasi icin
 *   anahtarsiz cevap verir, baska hicbir sey vermez.
 */

/** Audio road cap; a video podcast is allowed the size its download got. */
const MAX_SERVED_BYTES = 200 * 1024 * 1024;
const MAX_SERVED_VIDEO_BYTES = 4096 * 1024 * 1024;
const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".webm", ".mkv", ".mov"]);

const CONTENT_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/**
 * Acik soket globalThis'te tutulur, modul degiskeninde degil: dev sunucusu
 * modulu yeniden yukleyince eski soket 3401'de acik kaliyor, yeni modul onu
 * gormeyip "kapali" diyordu; "Ac"a basilinca 3402'de ikinci bir gecit
 * aciliyor ve eslesme adresi kayiyordu.
 */
const gatewayGlobal = globalThis as typeof globalThis & {
  __turkifyShareGateway?: {
    server: http.Server | null;
    port: number;
    startedAt: number;
    /** Suren acilis: ayni anda gelen ikinci "Ac" ikinci bir soket acmasin. */
    starting?: Promise<number> | null;
    lastError?: string | null;
    /** Serializes start/stop so a stale stop cannot overwrite a new start. */
    transition?: Promise<unknown> | null;
  };
};
const gatewayState = (gatewayGlobal.__turkifyShareGateway ??= {
  server: null,
  port: 0,
  startedAt: Date.now(),
  starting: null,
  lastError: null,
  transition: null,
});

function serializeGateway<T>(run: () => Promise<T>): Promise<T> {
  const previous = gatewayState.transition ?? Promise.resolve();
  const next = previous.then(run, run);
  gatewayState.transition = next.catch(() => undefined);
  return next;
}

export function shareGatewayPort(): number {
  return gatewayState.port;
}

export function shareGatewayRunning(): boolean {
  return gatewayState.server !== null;
}

function peerAddress(request: http.IncomingMessage): string {
  const socket = request.socket as { remoteAddress?: string };
  return socket.remoteAddress ?? "";
}

function normalizedPeer(address: string): string {
  let bare = address.trim().toLowerCase();
  if (bare.startsWith("::ffff:")) bare = bare.slice("::ffff:".length);
  return bare.replace(/^\[|\]$/g, "");
}

function jsonBody(response: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    Connection: "close",
  });
  if (response.req.method !== "HEAD") response.write(text);
  response.end();
}

function jsonError(response: http.ServerResponse, status: number, message: string): void {
  jsonBody(response, status, { error: message });
}

function safeChildName(requested: string | null): string | null {
  if (!requested) return null;
  const trimmed = requested.trim();
  if (!trimmed) return null;
  const base = path.basename(trimmed);
  if (base !== trimmed || base.startsWith(".")) return null;
  // Cekme tarafinin kabul ettigi sinirla ayni: uzun adli bir dosya listede
  // gorunup her aktarimda "alinamadi" sayilmasin.
  if (base.length > 255) return null;
  return base;
}

function contentTypeFor(fileName: string): string | null {
  const ext = path.extname(fileName).toLowerCase();
  return CONTENT_TYPES[ext] ?? null;
}

export async function handleRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
  const peer = normalizedPeer(peerAddress(request));
  if (!isTrustedPeerAddress(peer)) {
    request.socket.destroy();
    return;
  }
  const method = (request.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    jsonError(response, 405, "Yalnizca okuma istekleri kabul edilir.");
    return;
  }
  let url: URL;
  try {
    url = new URL(request.url ?? "/", "http://share.local");
  } catch {
    jsonError(response, 400, "Gecersiz istek.");
    return;
  }
  const routePath = url.pathname;

  if (routePath === "/api/server") {
    jsonBody(response, 200, {
      running: true,
      device: "windows",
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - gatewayState.startedAt) / 1000)),
    });
    return;
  }

  // Erisilebilirlik yoklamasi disindaki her sey anahtar ister.
  // Paylasim kapatildiysa anahtar uretilmez: eski eslesmeler de reddedilir.
  const state = await readLanShareState();
  const token = state.enabled ? await ensureLanShareToken() : null;
  const presented = lanCookieValue(request.headers.cookie, LAN_COOKIE);
  if (!token || !presented || !tokensEqual(token, presented)) {
    jsonError(response, 403, "Eslesme anahtari gerekli.");
    return;
  }

  if (routePath === "/api/media/list") {
    await serveTrackList(response);
    return;
  }
  if (routePath === "/api/library") {
    await serveLibraryState(response);
    return;
  }
  if (routePath === "/api/device-keys") {
    await serveSettingsBundle(response);
    return;
  }
  if (routePath === "/api/media") {
    await serveFile(request, response, url.searchParams.get("f"));
    return;
  }
  jsonError(response, 404, "Bu adres yok.");
}

/**
 * Ses ve video: karsi cihaz bir video podcast'u da kendi kutuphanesine
 * cekebilir. Yalnizca oynatilabilir kaplar.
 */
const TRACK_EXT = new Set([
  ".mp3", ".m4a", ".opus", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac",
  ".mp4", ".m4v", ".mkv", ".mov",
]);

/** `/api/media/list` ile ayni sekil: karsi cihazin bekledigi liste. */
async function serveTrackList(response: http.ServerResponse): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(MUSICS_DIR, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      jsonBody(response, 200, []);
      return;
    }
    jsonError(response, 500, "Liste okunamadi.");
    return;
  }
  // Uygulamanin kendi kayit dosyasi (`.turkify-meta.json`). Eskiden var
  // olmayan `.turkify-tracks.json` okunuyordu: karsi tarafa kalici kimlik,
  // dis kimlik ve sanatci hic gitmiyor, aktarilan begeniler ve listeler
  // oradaki sarkilara baglanamiyordu.
  const meta = await readTrackMeta(MUSICS_DIR);
  const items: Record<string, unknown>[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fileName = entry.name;
    if (fileName.startsWith(".")) continue;
    if (!TRACK_EXT.has(path.extname(fileName).toLowerCase())) continue;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(path.join(MUSICS_DIR, fileName));
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    const stem = fileName.slice(0, fileName.length - path.extname(fileName).length);
    const record = meta[fileName] ?? {};
    let coverFile: string | undefined;
    const candidate = typeof record.coverFile === "string" ? path.basename(record.coverFile) : "";
    if (candidate && candidate === record.coverFile && !candidate.startsWith(".")) {
      try {
        const coverStat = await fs.promises.stat(path.join(MUSICS_DIR, candidate));
        if (coverStat.isFile()) coverFile = candidate;
      } catch {
        // Yok: asagidaki kardes resme dusulur.
      }
    }
    if (!coverFile) {
      for (const imageExt of [".jpg", ".jpeg", ".png", ".webp"]) {
        try {
          const sibling = `${stem}${imageExt}`;
          const siblingStat = await fs.promises.stat(path.join(MUSICS_DIR, sibling));
          if (siblingStat.isFile()) {
            coverFile = sibling;
            break;
          }
        } catch {
          // Yok, sonrakine bak.
        }
      }
    }
    const item: Record<string, unknown> = {
      fileName,
      title: typeof record.title === "string" && record.title ? record.title : stem,
      artist: typeof record.artist === "string" ? record.artist : "",
      album: typeof record.album === "string" ? record.album : "",
      size: stat.size,
      modifiedAt: stat.mtimeMs,
    };
    if (record.origin === "spotify" || record.origin === "youtube") item.origin = record.origin;
    if (coverFile) item.coverFile = coverFile;
    if (typeof record.externalId === "string" && record.externalId) item.externalId = record.externalId;
    if (typeof record.libraryId === "string" && record.libraryId) item.libraryId = record.libraryId;
    items.push(item);
  }
  items.sort((a, b) => Number(b.modifiedAt ?? 0) - Number(a.modifiedAt ?? 0));
  jsonBody(response, 200, items);
}

async function serveLibraryState(response: http.ServerResponse): Promise<void> {
  const state = await readLibraryFile(MUSICS_DIR);
  jsonBody(response, 200, { state });
}

/**
 * Bu cihazin sayfasinin paylasima koydugu anahtar/ayar paketi, yoksa baska
 * bir cihazdan cekilenin aynisi. Eskiden yalnizca cekilen dosya okunurdu;
 * sayfanin bellege koydugu paket bu gecitten hic cikmazdi.
 */
async function serveSettingsBundle(response: http.ServerResponse): Promise<void> {
  const bundle = stagedSettings() ?? (await readSharedSettings(MUSICS_DIR));
  jsonBody(response, 200, { bundle: bundle ?? null });
}

async function serveFile(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  requested: string | null,
): Promise<void> {
  const fileName = safeChildName(requested);
  if (!fileName) {
    jsonError(response, 400, "Dosya adi gerekli.");
    return;
  }
  const contentType = contentTypeFor(fileName);
  if (!contentType) {
    jsonError(response, 400, "Desteklenmeyen dosya turu.");
    return;
  }
  const filePath = path.join(MUSICS_DIR, fileName);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error("not a file");
  } catch {
    jsonError(response, 404, "Dosya bulunamadi.");
    return;
  }
  const size = stat.size;
  const limit = VIDEO_EXTENSIONS.has(path.extname(fileName).toLowerCase())
    ? MAX_SERVED_VIDEO_BYTES
    : MAX_SERVED_BYTES;
  if (size <= 0) {
    jsonError(response, 404, "Dosya okunamadi.");
    return;
  }
  if (size > limit) {
    jsonError(response, 413, "Dosya cok buyuk.");
    return;
  }
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": contentType.startsWith("image/") ? "public, max-age=31536000, immutable" : "no-store",
    Connection: "close",
  };
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (match) {
      const startRaw = match[1];
      const endRaw = match[2];
      let start = startRaw ? parseInt(startRaw, 10) : 0;
      let end = endRaw ? parseInt(endRaw, 10) : size - 1;
      if (!startRaw && endRaw) {
        start = Math.max(0, size - parseInt(endRaw, 10));
        end = size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
        response.writeHead(416, {
          ...headers,
          "Content-Range": `bytes */${size}`,
          "Content-Length": 0,
        });
        response.end();
        return;
      }
      end = Math.min(end, size - 1);
      response.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      });
      if (response.req.method !== "HEAD") streamFile(filePath, response, { start, end });
      else response.end();
      return;
    }
  }
  response.writeHead(200, { ...headers, "Content-Length": String(size) });
  if (response.req.method !== "HEAD") streamFile(filePath, response);
  else response.end();
}

/**
 * Dosyayi cevaba akitir ve her iki durumda da kapatir.
 *
 * Duz `.pipe()` okuma hatasini dinlemiyordu (okunurken silinen dosya
 * yakalanmamis hata firlatiyordu) ve karsi cihaz yarida kapatinca okuma
 * akisini acik birakiyordu; Windows'ta o sarki silinemez, yeniden
 * adlandirilamaz kaliyordu. `pipeline` hata ya da erken kapanista iki ucu da
 * kapatir.
 */
function streamFile(
  filePath: string,
  response: http.ServerResponse,
  range?: { start: number; end: number },
): void {
  pipeline(fs.createReadStream(filePath, range), response, () => {
    // Basliklar gitti; yarim kalan cevaba yazilacak bir sey yok.
  });
}

/**
 * Paylasimi acar: bayragi dosyaya yazar, anahtari uretir, 0.0.0.0:3401
 * dinlemeye baslar. Port doluysa 3408'e kadar dener; hicbiri bossa
 * hata verir, arayuz "acilamadi" der.
 */
export function startShareGateway(preferredPort = LAN_SHARE_PORT): Promise<number> {
  return serializeGateway(() => startShareGatewayNow(preferredPort));
}

async function startShareGatewayNow(preferredPort: number): Promise<number> {
  if (gatewayState.server) {
    // A previous stop may have left the on-disk flag false while the socket
    // stayed open; starting again must repair the flag, not just return.
    await writeLanShareState(true);
    return gatewayState.port;
  }
  // Soket ancak dinleme basladiginda kaydediliyor; o ana kadar gelen ikinci
  // istek ayni acilisi bekler. Yoksa ikisi de "kapali" gorup biri 3401'i,
  // digeri 3402'yi aciyordu ve 3401 bir daha kapatilamiyordu.
  gatewayState.starting ??= openShareGateway(preferredPort).finally(() => {
    gatewayState.starting = null;
  });
  return gatewayState.starting;
}

async function openShareGateway(preferredPort: number): Promise<number> {
  await writeLanShareState(true);
  await ensureLanShareToken();
  const inUseErrors: NodeJS.ErrnoException[] = [];
  const permissionErrors: NodeJS.ErrnoException[] = [];
  const otherErrors: unknown[] = [];

  for (let offset = 0; offset < 8; offset++) {
    const candidate = preferredPort + offset;
    try {
      await listenOnce(candidate);
      gatewayState.startedAt = Date.now();
      gatewayState.lastError = null;
      return candidate;
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err?.code === "EADDRINUSE") {
        inUseErrors.push(err);
      } else if (err?.code === "EACCES" || err?.code === "EPERM") {
        permissionErrors.push(err);
      } else {
        otherErrors.push(error);
      }
    }
  }

  await writeLanShareState(false).catch(() => undefined);

  let descriptiveError: string;
  if (inUseErrors.length > 0 && inUseErrors.length >= (8 - otherErrors.length)) {
    descriptiveError = `Port çakışması: ${preferredPort}-${preferredPort + 7} portları başka bir uygulama veya servis tarafından kullanılıyor. Lütfen çakışan uygulamayı kapatın veya portu serbest bırakın.`;
  } else if (permissionErrors.length > 0) {
    descriptiveError = `Güvenlik duvarı veya yetki engeli: 0.0.0.0:${preferredPort} portu açılamadı. Windows Defender Güvenlik Duvarı izinlerini kontrol edin veya uygulamayı yönetici olarak çalıştırın.`;
  } else {
    const firstErr = otherErrors[0] as Error | undefined;
    descriptiveError = firstErr?.message ? `Ağ geçidi başlatılamadı: ${firstErr.message}` : "Port açılamadı.";
  }

  gatewayState.lastError = descriptiveError;
  const errorObj = new Error(descriptiveError);
  if (inUseErrors.length > 0) (errorObj as NodeJS.ErrnoException).code = "EADDRINUSE";
  else if (permissionErrors.length > 0) (errorObj as NodeJS.ErrnoException).code = "EACCES";
  throw errorObj;
}

/** Paylasimi kapatir: soketi kapatir, bayragi dosyaya yazar. Anahtar ayni kalir. */
export function stopShareGateway(): Promise<void> {
  return serializeGateway(() => stopShareGatewayNow());
}

async function stopShareGatewayNow(): Promise<void> {
  // Acilis surerken gelen "Kapat", acilis bitince acilan soketi kapatir.
  if (gatewayState.starting) await gatewayState.starting.catch(() => undefined);
  const current = gatewayState.server;
  gatewayState.server = null;
  gatewayState.port = 0;
  if (current) {
    await new Promise<void>((resolve) => {
      // One settle only: the close callback and the forced drop race, and a
      // promise that resolves twice still has to be awaited by its caller.
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      current.close(() => done());
      // Bekleyen baglanti 1 saniyede zorla dusurulur; yoksa port acik kalir.
      setTimeout(() => {
        try {
          current.closeAllConnections();
        } catch {
          // Zaten kapali olabilir.
        }
        done();
      }, 1000).unref?.();
    });
  }
  await writeLanShareState(false);
}

function listenOnce(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      void handleRequest(request, response).catch(() => {
        try {
          if (!response.headersSent) jsonError(response, 500, "Sunucu hatasi.");
          else response.end();
        } catch {
          // Cevap yarim kaldiysa baglantiyi kapatmaktan baska care yok.
          request.socket.destroy();
        }
      });
    });
    server.on("clientError", (_error, socket) => {
      socket.destroy();
    });
    server.on("error", (error) => {
      reject(error);
    });
    server.listen(port, "0.0.0.0", 16, () => {
      gatewayState.server = server;
      gatewayState.port = port;
      resolve();
    });
  });
}

export async function shareGatewayStatus(): Promise<{
  enabled: boolean;
  port: number;
  address: string | null;
  url: string | null;
  pairingUrl: string | null;
  uptimeSeconds: number;
  error?: string | null;
}> {
  const state = await readLanShareState();
  // Bayrak dosyada acik ama bu process'te soket yoksa (yeniden baslatma):
  // arayuz "kapali" gosterir; kullanici tek tikla yeniden acar. Eski
  // eslesmeler paylasim kapaliyken zaten reddedilir, guvenlik bozulmaz.
  const running = shareGatewayRunning();
  const enabled = state.enabled && running;
  const port = running ? gatewayState.port : LAN_SHARE_PORT;
  // Adres paylasimdan bagimsiz hesaplanir: kapali durumdaki statu "cefrimdisi"
  // sayilmamali, yoksa arayuzdeki acma dugmesi Wi-Fi'ya ragmen kilitlenir.
  const address = lanShareAddress();
  const token = enabled ? await ensureLanShareToken() : null;
  const url = enabled && address ? `http://${address}:${port}` : null;
  const pairingUrl = url && token ? `${url}/?token=${token}` : null;
  return {
    enabled,
    port,
    address,
    url,
    pairingUrl,
    uptimeSeconds: enabled ? Math.max(0, Math.floor((Date.now() - gatewayState.startedAt) / 1000)) : 0,
    ...(gatewayState.lastError ? { error: gatewayState.lastError } : {}),
  };
}











