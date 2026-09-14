/**
 * Ports the "Son aradıkların" search-recents feature to the desktop editions:
 * - copies lib/search-recents.ts verbatim
 * - i18n: search.recentsTitle (interface + tr/en/az)
 * - turkify-app: imports, recents state, remember on play/download, and the
 *   recents list in the search tab's empty state
 *
 * CRLF-tolerant, idempotent, fails loudly on missing/ambiguous anchors.
 * Complex replacements are built from single-quoted line arrays so backticks
 * and ${} in the target JSX never collide with JS string syntax.
 *
 * Usage: node patch-desktop-search-recents.mjs
 */

import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const ROOT = "C:/Users/canyi/Desktop/opencode projeler/Turkify";
const APPS = [
  `${ROOT}/Turkify windows/app`,
  `${ROOT}/Turkify windows/Turkify Windows Beta/app`,
  `${ROOT}/turkify linux/app`,
  `${ROOT}/turkify mac/app`,
];

const I18N_PATCHES = [
  {
    anchor: '  search: {\n    title: string;\n    inputLabel: string;',
    replacement: '  search: {\n    title: string;\n    recentsTitle: string;\n    inputLabel: string;',
  },
  {
    anchor: '  search: {\n    title: "Ara",\n    inputLabel: "Parça ya da sanatçı ara",',
    replacement: '  search: {\n    title: "Ara",\n    recentsTitle: "Son aradıkların",\n    inputLabel: "Parça ya da sanatçı ara",',
  },
  {
    anchor: '  search: {\n    title: "Search",\n    inputLabel: "Search songs or artists",',
    replacement: '  search: {\n    title: "Search",\n    recentsTitle: "Your recent searches",\n    inputLabel: "Search songs or artists",',
  },
  {
    anchor: '  search: {\n    title: "Axtar",\n    inputLabel: "Mahnı və ya ifaçı axtarın",',
    replacement: '  search: {\n    title: "Axtar",\n    recentsTitle: "Son axtardıqların",\n    inputLabel: "Mahnı və ya ifaçı axtarın",',
  },
];

const IMPORTS_ANCHOR = 'import { SMART_RECENT_MS } from "../lib/smart-queue";';
const IMPORTS_LINES = [
  'import { SMART_RECENT_MS } from "../lib/smart-queue";',
  'import { pushSearchRecent, readSearchRecents } from "../lib/search-recents";',
  'import { resolveTrackLikeState } from "../lib/library-identity";',
];

const STATE_ANCHOR = '  const musicSearch = useMusicSearch(spotifyKeys, youtubeKey, externalSources);';
const STATE_LINES = [
  '  const musicSearch = useMusicSearch(spotifyKeys, youtubeKey, externalSources);',
  '  // Songs tapped in search results (played or downloaded), newest first —',
  '  // the search tab shows these before anything is typed.',
  '  const [searchRecents, setSearchRecents] = useState<ExternalTrack[]>([]);',
  '  useEffect(() => {',
  '    setSearchRecents(readSearchRecents());',
  '  }, []);',
  '  const rememberSearchTap = useCallback((track: ExternalTrack) => {',
  '    pushSearchRecent(track);',
  '    setSearchRecents(readSearchRecents());',
  '  }, []);',
];

const PLAY_ANCHOR = '    (track: ExternalTrack) => {\n      const local = downloadedLocalByExternalId.get(track.id);';
const PLAY_LINES = [
  '    (track: ExternalTrack) => {',
  '      rememberSearchTap(track);',
  '      const local = downloadedLocalByExternalId.get(track.id);',
];

const DEPS_ANCHOR = '    [player, codecPreference.audioFormat, downloadedLocalByExternalId, allTracks],';
const DEPS_LINES = [
  '    [player, codecPreference.audioFormat, downloadedLocalByExternalId, allTracks, rememberSearchTap],',
];

const DL_ANCHOR = '                    onDownloadTrack={searchDownloader.download}';
const DL_LINES = [
  '                    onDownloadTrack={(track, onSaved, formatOverride) => {',
  '                      rememberSearchTap(track);',
  '                      return searchDownloader.download(track, onSaved, formatOverride);',
  '                    }}',
];

const UI_ANCHOR = [
  '              {searchSources.local && <section aria-labelledby="search-results-title">',
  '                <h2 id="search-results-title" className="text-xl font-bold sm:text-2xl">',
  '                  {searchResults === null',
  '                    ? t.search.promptTitle',
  '                    : t.search.resultsCount({ count: searchResults.length })}',
  '                </h2>',
  '                {searchResults === null ? (',
  '                  <p className="mt-2 flex items-center gap-2 text-[15px] text-[#B3B3B3]">',
  '                    <MusicIcon className="h-5 w-5 shrink-0" />',
  '                    {t.search.hint}',
  '                  </p>',
  '                ) : (',
];
const UI_LINES = [
  '              {searchSources.local && <section aria-labelledby="search-results-title">',
  '                <h2 id="search-results-title" className="text-xl font-bold sm:text-2xl">',
  '                  {searchResults === null',
  '                    ? searchRecents.length > 0',
  '                      ? t.search.recentsTitle',
  '                      : t.search.promptTitle',
  '                    : t.search.resultsCount({ count: searchResults.length })}',
  '                </h2>',
  '                {searchResults === null ? (',
  '                  searchRecents.length > 0 ? (',
  '                    <ul className="mt-2 flex flex-col">',
  '                      {searchRecents.map((track) => {',
  '                        const likeState = resolveTrackLikeState(library.likedIds, track);',
  '                        const recentsDownloadState = searchDownloader.states[track.id];',
  '                        const isRecentsDownloading = recentsDownloadState?.stage === "downloading";',
  '                        const isRecentsDownloaded =',
  '                          diskLibrary.downloadedExternalIds.includes(track.id) ||',
  '                          recentsDownloadState?.stage === "done";',
  '                        return (',
  '                          <li key={track.id} className="flex min-h-[64px] items-center gap-1 rounded-lg">',
  '                            <button',
  '                              type="button"',
  '                              onClick={() => handlePlayExternal(track)}',
  '                              className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1 py-1 text-left transition-colors hover:bg-[#282828]/60 focus-visible:outline-2 focus-visible:outline-[#1DB954]"',
  '                            >',
  '                              <img',
  '                                src={track.cover}',
  '                                alt=""',
  '                                loading="lazy"',
  '                                className="h-12 w-12 shrink-0 rounded object-cover"',
  '                              />',
  '                              <span className="min-w-0 flex-1">',
  '                                <span className="block truncate text-[15px] font-medium text-white">{track.title}</span>',
  '                                <span className="block truncate text-sm text-[#B3B3B3]">{track.artist}</span>',
  '                              </span>',
  '                            </button>',
  '                            <button',
  '                              type="button"',
  '                              onClick={() => handleToggleLike(likeState.id)}',
  '                              aria-pressed={likeState.liked}',
  '                              aria-label={likeState.liked ? t.trackList.unlikeTitle : t.trackList.likeTitle}',
  '                              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors ${',
  '                                likeState.liked ? "text-[#FF6B81]" : "text-[#B3B3B3] hover:text-[#FF6B81]"',
  '                              }`}',
  '                            >',
  '                              <HeartIcon className="h-5 w-5" filled={likeState.liked} />',
  '                            </button>',
  '                            {!isRecentsDownloaded && (',
  '                              <button',
  '                                type="button"',
  '                                disabled={isRecentsDownloading}',
  '                                onClick={() => {',
  '                                  rememberSearchTap(track);',
  '                                  void searchDownloader.download(track, handleDownloaded);',
  '                                }}',
  '                                aria-label={isRecentsDownloading ? `${t.download.downloading}: ${track.title}` : `${t.download.action} ${track.title}`}',
  '                                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors ${',
  '                                  isRecentsDownloading ? "text-[#1DB954]" : "text-[#B3B3B3] hover:text-white"',
  '                                }`}',
  '                              >',
  '                                <DownloadIcon className={`h-5 w-5 ${isRecentsDownloading ? "animate-pulse" : ""}`} />',
  '                              </button>',
  '                            )}',
  '                          </li>',
  '                        );',
  '                      })}',
  '                    </ul>',
  '                  ) : (',
  '                    <p className="mt-2 flex items-center gap-2 text-[15px] text-[#B3B3B3]">',
  '                      <MusicIcon className="h-5 w-5 shrink-0" />',
  '                      {t.search.hint}',
  '                    </p>',
  '                  )',
  '                ) : (',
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
    if (first === -1) throw new Error(`Anchor not found in ${file}: ${anchor.slice(0, 70)}`);
    if (text.indexOf(anchorNl, first + 1) !== -1) throw new Error(`Anchor not unique in ${file}: ${anchor.slice(0, 70)}`);
    text = text.replace(anchorNl, replacementNl);
  }
  writeFileSync(file, text);
  console.log("patched:", file);
}

// 1) lib/search-recents.ts kopyası
for (const app of APPS) {
  copyFileSync(`${ROOT}/turkify android/app/src/lib/search-recents.ts`, `${app}/src/lib/search-recents.ts`);
  console.log("copied search-recents.ts →", app);
}

// 2) i18n
for (const app of APPS) {
  apply(`${app}/src/lib/i18n.ts`, I18N_PATCHES);
}

// 3) turkify-app
for (const app of APPS) {
  apply(`${app}/src/components/turkify-app.tsx`, [
    { anchor: IMPORTS_ANCHOR, replacement: IMPORTS_LINES.join("\n") },
    { anchor: STATE_ANCHOR, replacement: STATE_LINES.join("\n") },
    { anchor: PLAY_ANCHOR, replacement: PLAY_LINES.join("\n") },
    { anchor: DEPS_ANCHOR, replacement: DEPS_LINES.join("\n") },
    { anchor: DL_ANCHOR, replacement: DL_LINES.join("\n") },
    { anchor: UI_ANCHOR.join("\n"), replacement: UI_LINES.join("\n") },
  ]);
}
console.log("all desktop editions patched");
