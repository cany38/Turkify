/* eslint-disable @typescript-eslint/no-require-imports */
/* global __dirname:readonly, process:readonly, console:readonly, require:readonly, module:readonly */
"use strict";

/* Musics klasorundeki HTML kacisli dosya adlarini duzeltir.
 * Calisma: app cwd'den `node scripts/fix-music-filenames.cjs [--dry-run]`.
 * `--dry-run` ile hicbir dosya degistirilmez, sadece donusecek adlar listelenir.
 * Hedef ad doluysa ustune yazilmaz; ` (2)`, ` (3)` diye ilerlenir.
 */
const fs = require("node:fs");
const path = require("node:path");

const MUSICS_DIR = path.resolve(__dirname, "..", "..", "Musics");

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
    }
    changed += 1;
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
