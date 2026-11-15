/* eslint-disable @typescript-eslint/no-require-imports */
/* global __dirname:readonly, process:readonly, console:readonly, require:readonly, module:readonly */
"use strict";

/* Musics klasorundeki HTML kacisli dosya adlarini duzeltir.
 * Calisma: app cwd'den `node scripts/fix-music-filenames.cjs [--dry-run]`.
 * `--dry-run` ile hicbir dosya degistirilmez, sadece donusecek adlar listelenir.
 * Hedef ad doluysa ustune yazilmaz; ` (2)`, ` (3)` diye ilerlenir.
 * Yeniden adlandirmadan sonra `.turkify-meta.json` anahtarlari ve
 * `.turkify-library.json` icindeki `disk-<ad>` kimlikleri de guncellenir;
 * aksi halde ust veri ve calma listesi baglantilari kopar.
 */
const fs = require("node:fs");
const path = require("node:path");

const MUSICS_DIR = path.resolve(__dirname, "..", "..", "Musics");
const META_FILE = ".turkify-meta.json";
const LIBRARY_FILE = ".turkify-library.json";

/* Bilincli kopya: src/lib/html-entities.ts ice aktarilamaz (TypeScript),
 * bu yuzden cozme mantigi burada aynen tekrar yazildi. */
function decodeHtmlEntities(value) {
  return value
    // Noktali virgul istege bagli: yt-dlp dosya adini sanitize ederken ";"
    // dusurebiliyor, o yuzden diskte "&#39s" gibi yarim kacislar olusuyor.
    .replace(/&#(\d+);?/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&#x([0-9a-f]+);?/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function fixFileName(fileName) {
  const decoded = decodeHtmlEntities(fileName);
  const cleaned = decoded
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

/* Var olan dosyanin ustune yazmamak icin " (2)", " (3)" diye ilerler. */
function resolveAvailableName(dir, desired, claimed) {
  if (!fs.existsSync(path.join(dir, desired)) && !claimed.has(desired)) {
    return desired;
  }
  const ext = path.extname(desired);
  const stem = desired.slice(0, desired.length - ext.length);
  for (let i = 2; i < 500; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    if (!fs.existsSync(path.join(dir, candidate)) && !claimed.has(candidate)) {
      return candidate;
    }
  }
  return `${stem} (${Date.now()})${ext}`;
}

/* JSON dosyasini BOM'lu olsa bile okur; yoksa ya da bozuksa null doner. */
function readJsonFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/* Gecici dosyaya yazip uzerine tasir; yarim yazilmis JSON birakmaz. */
function writeJsonFile(filePath, value) {
  const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, JSON.stringify(value), "utf8");
  fs.renameSync(temporary, filePath);
}

/* Yeniden adlandirmalari `.turkify-meta.json` anahtarlarina ve
 * `.turkify-library.json` icindeki `disk-<ad>` kimliklerine uygular.
 * Uygulamanin kendi esitleme mantigiyla ayni eslemeyi kurar: ust veride
 * libraryId varsa `download-<libraryId>`, yoksa `disk-<yeniAd>`. */
function updateMetadata(renames) {
  const metaPath = path.join(MUSICS_DIR, META_FILE);
  const libraryPath = path.join(MUSICS_DIR, LIBRARY_FILE);

  // Once dosya adini takip eden varsayilan esleme; ust veri varsa uzerine yazilir.
  const mapping = {};
  for (const { from, to } of renames) {
    mapping[`disk-${from}`] = `disk-${to}`;
    mapping[`disk-${to}`] = `disk-${to}`;
  }

  const meta = readJsonFile(metaPath);
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    let metaChanged = false;
    for (const { from, to } of renames) {
      const entry = meta[from];
      if (!entry || typeof entry !== "object") continue;
      const previous = Array.isArray(entry.previousFileNames) ? entry.previousFileNames : [];
      const previousFileNames = Array.from(new Set([...previous, from]));
      meta[to] = { ...entry, previousFileNames, updatedAt: Date.now() };
      delete meta[from];
      metaChanged = true;
      const stableId =
        typeof entry.libraryId === "string" && entry.libraryId
          ? `download-${entry.libraryId}`
          : `disk-${to}`;
      mapping[`disk-${from}`] = stableId;
      mapping[`disk-${to}`] = stableId;
      for (const name of previousFileNames) mapping[`disk-${name}`] = stableId;
    }
    if (metaChanged) writeJsonFile(metaPath, meta);
  }

  const library = readJsonFile(libraryPath);
  if (!library || typeof library !== "object" || Array.isArray(library)) return;

  const remap = (list) => {
    if (!Array.isArray(list)) return { list, changed: false };
    const seen = new Set();
    const out = [];
    let changed = false;
    for (const id of list) {
      const mapped = typeof id === "string" && mapping[id] ? mapping[id] : id;
      if (mapped !== id) changed = true;
      if (seen.has(mapped)) {
        changed = true;
        continue;
      }
      seen.add(mapped);
      out.push(mapped);
    }
    return { list: out, changed };
  };

  let libraryChanged = false;
  for (const key of ["likedIds", "removedTrackIds"]) {
    const result = remap(library[key]);
    if (result.changed) {
      library[key] = result.list;
      libraryChanged = true;
    }
  }
  if (Array.isArray(library.playlists)) {
    for (const playlist of library.playlists) {
      if (!playlist || typeof playlist !== "object") continue;
      const result = remap(playlist.trackIds);
      if (result.changed) {
        playlist.trackIds = result.list;
        libraryChanged = true;
      }
    }
  }

  if (libraryChanged) {
    // Uygulama her yazimda revizyonu bir artirir; ayni kural burada da gecerli.
    if (
      typeof library.revision === "number" &&
      Number.isSafeInteger(library.revision) &&
      library.revision >= 0
    ) {
      library.revision += 1;
    }
    writeJsonFile(libraryPath, library);
  }
}

function main() {
  const dryRun = process.argv.includes("--dry-run");

  let entries;
  try {
    entries = fs.readdirSync(MUSICS_DIR, { withFileTypes: true });
  } catch (err) {
    console.error(`Musics klasoru okunamadi: ${MUSICS_DIR} (${err && err.message ? err.message : err})`);
    process.exitCode = 1;
    return;
  }

  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "tr"));

  // Klasordeki tum adlar (alt klasorler dahil) hedefle cakismamali.
  const claimed = new Set(entries.map((entry) => entry.name));
  const renames = [];
  let changed = 0;
  let skipped = 0;

  for (const fileName of files) {
    const fixed = fixFileName(fileName);
    if (!fixed || fixed === fileName) {
      skipped += 1;
      continue;
    }
    // Eski ad bosaldi; ayni turdaki hedef cakisma kontrolu gercek duruma gore yapilir.
    claimed.delete(fileName);
    const target = resolveAvailableName(MUSICS_DIR, fixed, claimed);
    claimed.add(target);
    if (dryRun) {
      console.log(`"${fileName}" -> "${target}"`);
    } else {
      try {
        fs.renameSync(path.join(MUSICS_DIR, fileName), path.join(MUSICS_DIR, target));
        console.log(`"${fileName}" -> "${target}"`);
      } catch (err) {
        console.error(`Yeniden adlandirilamadi: "${fileName}" (${err && err.message ? err.message : err})`);
        claimed.delete(target);
        claimed.add(fileName);
        skipped += 1;
        continue;
      }
      renames.push({ from: fileName, to: target });
    }
    changed += 1;
  }

  if (!dryRun && renames.length > 0) {
    try {
      updateMetadata(renames);
    } catch (err) {
      console.error(`Ust veri guncellenemedi: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
    }
  }

  if (dryRun) {
    console.log(`${changed} dosya degisecek, ${skipped} dosya atlanacak.`);
  } else {
    console.log(`${changed} dosya degisti, ${skipped} dosya atlandi.`);
  }
}

if (require.main === module) {
  main();
}

module.exports = { decodeHtmlEntities, fixFileName };
