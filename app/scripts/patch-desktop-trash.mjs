/**
 * Applies the trash-button policy patch (liked hides trash, library delete
 * confirms) to the desktop editions' i18n.ts and turkify-app.tsx.
 * track-list.tsx was copied verbatim from the patched android file.
 *
 * Tolerates CRLF files, is idempotent (already-patched files are skipped),
 * and fails loudly when an anchor is missing or ambiguous.
 *
 * Usage: node patch-desktop-trash.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";

const ROOT = "C:/Users/canyi/Desktop/opencode projeler/Turkify";
const APPS = [
  `${ROOT}/Turkify windows/app`,
  `${ROOT}/Turkify windows/Turkify Windows Beta/app`,
  `${ROOT}/turkify linux/app`,
  `${ROOT}/turkify mac/app`,
];

const I18N_PATCHES = [
  {
    anchor: `    createFirst: string;\n    whichList: string;\n    chooseList: string;\n  };`,
    replacement: `    createFirst: string;\n    whichList: string;\n    chooseList: string;\n    removeConfirmTitle: (p: { title: string }) => string;\n    removeConfirmMessage: string;\n    removeConfirmAction: string;\n    removeConfirmCancel: string;\n  };`,
  },
  {
    anchor: `    removeFromLibraryTitle: "Kitaplıktan kaldır",`,
    replacement: `    removeFromLibraryTitle: "Kitaplıktan kaldır",\n    removeConfirmTitle: (p) => \`\\"\${p.title}\\" silinsin mi?\`,\n    removeConfirmMessage: "Parça kütüphaneden kaldırılır; indirilen ses dosyası da diskten silinir. Bu işlem geri alınamaz.",\n    removeConfirmAction: "Sil",\n    removeConfirmCancel: "Vazgeç",`,
  },
  {
    anchor: `    removeFromLibraryTitle: "Remove from library",`,
    replacement: `    removeFromLibraryTitle: "Remove from library",\n    removeConfirmTitle: (p) => \`Delete "\${p.title}"?\`,\n    removeConfirmMessage: "The song is removed from your library and the downloaded audio file is deleted from disk. This cannot be undone.",\n    removeConfirmAction: "Delete",\n    removeConfirmCancel: "Cancel",`,
  },
  {
    anchor: `    removeFromLibraryTitle: "Kitabxanadan sil",`,
    replacement: `    removeFromLibraryTitle: "Kitabxanadan sil",\n    removeConfirmTitle: (p) => \`\\"\${p.title}\\" silinsin?\`,\n    removeConfirmMessage: "Mahnı kitabxanadan çıxarılır; endirilmiş səs faylı da diskdən silinir. Bu əməliyyat geri qaytarılmır.",\n    removeConfirmAction: "Sil",\n    removeConfirmCancel: "Ləğv et",`,
  },
];

const APP_PATCHES = [
  {
    anchor: `                    onPlay={(t) => playInContext(homeTracks, t, homeTab === "liked" ? "home:liked" : "all")}`,
    replacement: `                    hideRemove={homeTab === "liked"}\n                    onPlay={(t) => playInContext(homeTracks, t, homeTab === "liked" ? "home:liked" : "all")}`,
  },
  {
    anchor: `                    onPlay={(t) => playInContext(likedTracks, t, "liked")}`,
    replacement: `                    hideRemove\n                    onPlay={(t) => playInContext(likedTracks, t, "liked")}`,
  },
];

function apply(file, patches) {
  let text = readFileSync(file, "utf8");
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  for (const { anchor, replacement } of patches) {
    const anchorNl = anchor.replaceAll("\n", nl);
    const replacementNl = replacement.replaceAll("\n", nl);
    if (text.includes(replacementNl)) {
      console.log("already patched, skip:", file);
      return;
    }
    const first = text.indexOf(anchorNl);
    if (first === -1) throw new Error(`Anchor not found in ${file}: ${anchor.slice(0, 60)}`);
    if (text.indexOf(anchorNl, first + 1) !== -1) throw new Error(`Anchor not unique in ${file}: ${anchor.slice(0, 60)}`);
    text = text.replace(anchorNl, replacementNl);
  }
  writeFileSync(file, text);
  console.log("patched:", file);
}

for (const app of APPS) {
  apply(`${app}/src/lib/i18n.ts`, I18N_PATCHES);
  apply(`${app}/src/components/turkify-app.tsx`, APP_PATCHES);
}
console.log("all desktop editions patched");
