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
/* Code point, not code unit: `String.fromCharCode(0x1F600)` truncates to the
 * private-use U+F600. Invalid/surrogate references stay as written. */
function codePointEntity(code, radix, original) {
  const codePoint = parseInt(code, radix);
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return original;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return original;
  return String.fromCodePoint(codePoint);
}

function decodeHtmlEntities(value) {
  return value
    // Noktali virgul istege bagli: yt-dlp dosya adini sanitize ederken ";"
    // dusurebiliyor, o yuzden diskte "&#39s" gibi yarim kacislar olusuyor.
    .replace(/&#(\d+);?/g, (match, code) => codePointEntity(code, 10, match))
    .replace(/&#x([0-9a-f]+);?/gi, (match, code) => codePointEntity(code, 16, match))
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

/* Atomically claims `target` without replacing an existing file. `renameSync`
 * has no no-replace form: a check-then-rename lets another process create the
 * target in between and this script could overwrite it. Hard-link first, then
 * drop the source, matching musics-dir.ts; COPYFILE_EXCL is the fallback. */
function tryMoveNoReplace(source, target) {
  let claimedTarget = false;
  try {
    fs.linkSync(source, target);
    claimedTarget = true;
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    if (!err || !["EXDEV", "EPERM", "EOPNOTSUPP", "ENOTSUP"].includes(err.code)) throw err;
    try {
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      claimedTarget = true;
    } catch (copyErr) {
      if (copyErr && copyErr.code === "EEXIST") return false;
      throw copyErr;
    }
  }
  try {
    fs.unlinkSync(source);
  } catch (err) {
    // Do not leave a second copy behind if the source could not be removed.
    if (claimedTarget) {
      try { fs.unlinkSync(target); } catch { /* best effort */ }
    }
    throw err;
  }
  return true;
}

function renameWithUniqueName(dir, from, desired, claimed) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const target = resolveAvailableName(dir, desired, claimed);
    claimed.add(target);
    try {
      if (tryMoveNoReplace(path.join(dir, from), path.join(dir, target))) return target;
    } catch (err) {
      claimed.delete(target);
      throw err;
    }
    // A racing writer took the name after the check; the claim failed, so
    // leave it reserved and let the next iteration pick the next suffix.
  }
  throw new Error(`Kullanilabilir ad bulunamadi: ${desired}`);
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
function updateMetadata(renames, dir = MUSICS_DIR) {
  const metaPath = path.join(dir, META_FILE);
  const libraryPath = path.join(dir, LIBRARY_FILE);

  // A target can be a name another rename just vacated. Reserve every source
  // mapping first, and never let a target self-map overwrite a different
  // file's source mapping: X->Y followed by Z->X must not turn the old X id
  // into the Z file that now sits at X.
  const sourceNames = new Set(renames.map(({ from }) => from));
  const mapping = {};
  for (const { from, to } of renames) {
    mapping[`disk-${from}`] = `disk-${to}`;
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
      if (!sourceNames.has(to)) mapping[`disk-${to}`] = stableId;
      for (const name of previousFileNames) {
        // A previous name may now belong to another file in this batch; its
        // source mapping wins over this entry's history.
        if (sourceNames.has(name)) continue;
        mapping[`disk-${name}`] = stableId;
      }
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
    if (dryRun) {
      const target = resolveAvailableName(MUSICS_DIR, fixed, claimed);
      claimed.add(target);
      console.log(`"${fileName}" -> "${target}"`);
      changed += 1;
      continue;
    }
    try {
      const target = renameWithUniqueName(MUSICS_DIR, fileName, fixed, claimed);
      console.log(`"${fileName}" -> "${target}"`);
      renames.push({ from: fileName, to: target });
      changed += 1;
    } catch (err) {
      console.error(`Yeniden adlandirilamadi: "${fileName}" (${err && err.message ? err.message : err})`);
      claimed.add(fileName);
      skipped += 1;
      continue;
    }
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

module.exports = {
  decodeHtmlEntities,
  fixFileName,
  updateMetadata,
  tryMoveNoReplace,
  renameWithUniqueName,
};
