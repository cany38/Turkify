// @ts-nocheck
/**
 * Turkify i18n core: no external library, hand-rolled.
 *
 * Contract (everyone follows, slice 2 included):
 * - `Messages` is the single source of truth; plain texts are `string`,
 *   parameterized texts are functions.
 * - `MESSAGES` is typed `Record<Locale, Messages>`: adding a key to one
 *   language and not the other is a compile error. No `Partial`, `any`,
 *   index signatures or optional fields.
 * - Turkish texts are pinned bit for bit (QA regression selects on these
 *   texts); do not change a single character on the Turkish side.
 * - Slice 2 adds its own keys (player, track-list, playlist-panel, hook
 *   messages) as new field groups on the same `Messages` interface; existing
 *   groups stay untouched.
 */

export type Locale = "tr" | "en" | "az";

export const DEFAULT_LOCALE: Locale = "tr";

export const LOCALE_STORAGE_KEY = "turkify:locale:v1";

/** BCP 47 tag for locale-sensitive ops like `toLocaleLowerCase`. */
export function localeTag(locale: Locale): string {
  if (locale === "tr") return "tr-TR";
  if (locale === "az") return "az-AZ";
  return "en-US";
}

/** Returns `null` on invalid/unknown values, never a broken value silently. */
export function readStoredLocale(): Locale | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === "tr" || raw === "en" || raw === "az") return raw;
    return null;
  } catch {
    // A broken record / blocked access must not crash the app; ignore.
    return null;
  }
}

export function writeStoredLocale(locale: Locale): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    return true;
  } catch {
    // Quota full / access blocked: ignore silently.
    return false;
  }
}

export interface Messages {
  locale: {
    /** Picker group label. */
    label: string;
    /** Language names (for picker `title`/`aria-label`). */
    turkish: string;
    english: string;
    azerbaijani: string;
  };
  nav: {
    home: string;
    search: string;
    library: string;
    podcasts: string;
    liked: string;
    settings: string;
    mobileShort: {
      home: string;
      search: string;
      library: string;
      podcasts: string;
      liked: string;
      settings: string;
    };
    mainNavLabel: string;
    mobileNavLabel: string;
    listsHeading: string;
    noLists: string;
  };
  home: {
    greeting: {
      morning: string;
      afternoon: string;
      evening: string;
      night: string;
      neutral: string;
    };
    featured: string;
    allTracks: string;
    allEmpty: string;
    filterPlaceholder: string;
    filterEmpty: string;
    playTrack: (p: { title: string }) => string;
    coverAlt: (p: { album: string }) => string;
    openPlaylist: (p: { name: string }) => string;
    playlistBadge: string;
    playlistCoverAlt: (p: { name: string }) => string;
  };
  search: {
    title: string;
    discover: string;
    recentsTitle: string;
    inputLabel: string;
    placeholder: string;
    clearSearch: string;
    clear: string;
    suggestionsLabel: string;
    recentSearchesLabel: string;
    localSource: string;
    podcastSource: string;
    musicSource: string;
    modeLabel: string;
    promptTitle: string;
    resultsCount: (p: { count: number }) => string;
    hint: string;
    noResults: (p: { query: string }) => string;
    invalidResponse: string;
    failed: string;
    unknownError: string;
  };
  discover: {
    fewListens: string;
    empty: string;
    failed: (p: { reason: string }) => string;
    partial: (p: { reason: string }) => string;
    retry: string;
    retryMore: string;
  };
  podcasts: {
    title: string;
    subtitle: (p: { count: number }) => string;
    likedTab: string;
    allTab: string;
    empty: string;
    likedEmpty: string;
  };
  library: {
    title: string;
    description: string;
    chooseFile: string;
    multiHint: string;
    deviceTitle: (p: { count: number }) => string;
    deviceEmpty: string;
    noFiles: string;
    manageLabel: string;
    sessionRow: (p: { name: string }) => string;
    removeFile: (p: { title: string }) => string;
    remove: string;
    saveErrorUnreadable: string;
    saveErrorTooLarge: string;
    saveErrorCoverDropped: string;
  };
  files: {
    untitled: string;
    localArtist: string;
    localAlbum: string;
    added: (p: { count: number }) => string;
    saveFailed: (p: { names: string }) => string;
    removeFailed: (p: { title: string }) => string;
    unsupported: (p: { names: string }) => string;
  };
  liked: {
    title: string;
    subtitle: (p: { count: number }) => string;
    empty: string;
  };
  settings: {
    title: string;
    languageTitle: string;
    codecTitle: string;
    codecDescription: string;
    opusLabel: string;
    opusDescription: string;
    opusBadge: string;
    aacLabel: string;
    aacDescription: string;
    aacBadge: string;
    codecSelected: string;
    videoQualityTitle: string;
    codecChangeTitle: (p: { codec: string }) => string;
    codecChangeMessage: string;
    manualUploadDialogNote: string;
    codecCancel: string;
    futureOnly: string;
    migrateExisting: string;
    migrationStarting: string;
    migrationTitle: string;
    migrationProgress: (p: { completed: number; total: number }) => string;
    migrationCurrent: (p: { title: string }) => string;
    manualUploadNote: (p: { count: number }) => string;
    failedTracks: (p: { count: number }) => string;
    retryFailed: string;
    retrying: string;
    dismissFailed: string;
    dismissSummary: string;
    migrationCompleted: string;
    connectionsTitle: string;
    connectionsDescription: string;
    youtubeLabel: string;
    statusConnected: string;
    statusNotConnected: string;
    removeKeys: string;
    removeConfirmTitle: (p: { service: string }) => string;
    removeConfirmMessage: string;
    removeConfirm: string;
    removeCancel: string;
    devicesTitle: string;
    devicesDescription: string;
    devicesEmpty: string;
    devicesThisDevice: string;
    devicesOnline: string;
    devicesOffline: string;
    devicesChecking: string;
    devicesRemove: string;
    devicesAdd: string;
    devicesNamePlaceholder: string;
    devicesUrlPlaceholder: string;
    devicesInvalidUrl: string;
    devicesOfflineHint: string;
    devicesTransfer: string;
    devicesTransferring: string;
    devicesTransferNoKey: string;
    devicesTransferProgress: (p: { copied: number; total: number }) => string;
    devicesTransferDone: (p: { copied: number }) => string;
    devicesTransferFailed: (p: { count: number }) => string;
    devicesTransferSettingsPulled: (p: { history: number }) => string;
    devicesTransferSettingsMissing: string;
    devicesTransferSettingsFailed: (p: { error: string }) => string;
    devicesTransferCancel: string;
    devicesTransferCleartextTitle: string;
    devicesTransferCleartextWarning: string;
    devicesUrlHint: string;
    shareServerTitle: string;
    shareServerDescription: string;
    shareServerOn: string;
    shareServerOff: string;
    shareServerStarting: string;
    shareServerEnable: string;
    shareServerDisable: string;
    shareServerAddressLabel: string;
    shareServerCopy: string;
    shareServerCopied: string;
    shareServerOfflineHint: string;
    shareServerHint: string;
    shareServerBatteryHint: string;
    shareServerFailed: string;
    shareServerSettingsFailed: (p: { error: string }) => string;
    shareServerBackgroundNote: string;
    shareServerStoppedNote: string;
    pwaImportTitle: string;
    pwaImportDescription: string;
    pwaImportSteps: string;
    pwaImportButton: string;
    pwaImportWorking: (p: { done: number; total: number }) => string;
    pwaImportDone: (p: { added: number; updated: number; covers: number }) => string;
    pwaImportLibrary: (p: { likes: number; playlists: number }) => string;
    pwaImportSettings: string;
    pwaImportSkipped: (p: { count: number }) => string;
    pwaImportLibraryFailed: string;
    pwaImportInvalid: string;
    pwaImportFailed: (p: { error: string }) => string;
    serverCancel: string;
    codecStorageError: string;
    devicesSaveFailed: string;
    devicesSaveFailedWithReason: (p: { reason: string }) => string;
    devicesLoadFailed: string;
    wrappedMetaTitle: string;
    wrappedMetaDescription: string;
    wrappedMetaToggle: string;
    wrappedMetaOn: string;
    wrappedMetaOff: string;
    dataDeleteTitle: string;
    dataDeleteDescription: string;
    dataDeleteOpen: string;
    dataDeleteDialogTitle: string;
    dataDeleteConfirmTitle: string;
    dataDeleteOrangeMessage: string;
    dataDeleteRedMessage: string;
    dataDeleteCancel: string;
    dataDeleteContinue: string;
    dataDeleteConfirm: string;
    dataDeleteDeleting: string;
    dataDeleteFailed: (p: { error: string }) => string;
  };
  playlistView: {
    fallbackTitle: string;
    notFound: string;
    trackCount: (p: { count: number }) => string;
    empty: string;
    backToLibrary: string;
    playPlaylist: (p: { name: string }) => string;
    pausePlaylist: (p: { name: string }) => string;
    coverAlt: (p: { name: string }) => string;
    searchPlaceholder: string;
  };
  player: {
    regionLabel: string;
    dismissError: string;
    resolving: string;
    emptyHint: string;
    prevTrack: string;
    noPrevTrack: string;
    noTrack: string;
    play: string;
    pause: string;
    selectFirst: string;
    nextTrack: string;
    noNextTrack: string;
    repeatOff: string;
    repeatContext: string;
    repeatOne: string;
    shuffleOff: string;
    shuffleOn: string;
    smartShuffle: string;
    smartBadge: string;
    smartListOnly: string;
    smartRepeatOne: string;
    smartFetchFailed: string;
    smartOn: string;
    smartOff: string;
    radioGeneral: string;
    trackMenu: string;
    showVideo: string;
    hideVideo: string;
    seekLabel: string;
    mute: string;
    unmute: string;
    volumeLabel: string;
  };
  nowPlaying: {
    openLabel: string;
    closeLabel: string;
    playlistKicker: string;
    searchKicker: string;
    genericKicker: string;
    outputLabel: string;
  };
  videoDock: {
    regionLabel: string;
    expand: string;
    collapse: string;
    play: string;
    pause: string;
    forward: string;
    backward: string;
    fullscreen: string;
    exitFullscreen: string;
    pip: string;
    exitPip: string;
  };
  trackList: {
    listLabel: string;
    coverAlt: (p: { album: string }) => string;
    badgeSpotify: string;
    badgeYoutube: string;
    badgePodcast: string;
    playTrack: (p: { title: string }) => string;
    unlikeTrack: (p: { title: string }) => string;
    likeTrack: (p: { title: string }) => string;
    unlikeTitle: string;
    likeTitle: string;
    removeFromList: (p: { title: string }) => string;
    removeFromListTitle: string;
    removeFromLibrary: (p: { title: string }) => string;
    removeFromLibraryTitle: string;
    addToList: (p: { title: string }) => string;
    addToListTitle: string;
    createFirst: string;
    whichList: string;
    chooseList: string;
    closePicker: string;
    removeConfirmTitle: (p: { title: string }) => string;
    removeConfirmMessage: string;
    removeConfirmAction: string;
    removeConfirmCancel: string;
  };
  playlistPanel: {
    newPlaylist: string;
    menuTitle: string;
    coverLabel: string;
    coverChoose: string;
    coverTooLarge: string;
    nameLabel: string;
    namePlaceholder: string;
    cancel: string;
    create: string;
    listTitle: (p: { count: number }) => string;
    emptyLists: string;
    trackCount: (p: { count: number }) => string;
    confirmDelete: string;
    confirmYes: string;
    confirmCancel: string;
    deleteList: (p: { name: string }) => string;
    deleteListTitle: string;
    addSongs: string;
    addSongsSearch: string;
    addSongsAdd: (p: { count: number }) => string;
    addSongsEmpty: string;
    showMore: (p: { count: number }) => string;
    addedBulk: (p: { name: string; count: number }) => string;
    editList: string;
    editMenuTitle: string;
    save: string;
    removeCover: string;
    updated: (p: { name: string }) => string;
  };
  playerErrors: {
    corruptFile: string;
    /** A streamed (non-downloaded) track whose source could not be reached. */
    streamFailed: string;
    noAudio: string;
    missingSource: string;
    blocked: string;
    startFailed: string;
  };
  playlists: {
    emptyName: string;
    duplicateName: string;
    created: (p: { name: string }) => string;
    notFound: string;
    alreadyInList: string;
    removedFromList: (p: { name: string }) => string;
    addedToList: (p: { name: string }) => string;
  };
  remix: {
    buttonLabel: string;
    title: string;
    presetNormal: string;
    presetSlowed: string;
    presetSpedUp: string;
    speedLabel: string;
    reverbLabel: string;
    bassLabel: string;
    reset: string;
    saveTrackDefault: string;
    trackDefaultSaved: string;
    trackDefaultFailed: string;
    levelerLabel: string;
    levelerHint: string;
    levelerUnavailable: string;
    speedValue: (p: { value: string }) => string;
    percentValue: (p: { value: number }) => string;
  };
  queuePanel: {
    title: string;
    collapse: string;
    expand: string;
    upcoming: (p: { count: number }) => string;
    radioBadge: string;
  };
  remixExport: {
    buttonLabel: string;
    hint: string;
    rendering: string;
    saving: string;
    saved: (p: { name: string }) => string;
    folderLabel: string;
    folderDefaultHint: string;
    folderChange: string;
    folderPlaceholder: string;
    folderSave: string;
    folderCancel: string;
    errorPrefix: string;
    serverError: (p: { status: number }) => string;
    serverUnreachable: string;
    noSource: string;
    fetchFailed: string;
    saveIncomplete: (p: { bytes: string; total: string }) => string;
    convertFailed: (p: { format: string }) => string;
    nothingToSave: string;
    saveInterrupted: string;
    serverFinishedEarly: string;
    unsupportedAudio: string;
    wavTooLarge: string;
    exportFailed: string;
    saveFailed: string;
    fileTooLarge: string;
    uploadNotFound: string;
  };
  eq: {
    buttonLabel: string;
    title: string;
    description: string;
    reset: string;
    flat: string;
    presetFlat: string;
    presetBassBoost: string;
    presetVocal: string;
    presetPastelGhost: string;
    presetTreble: string;
    presetsLabel: string;
    activeBands: (p: { count: number }) => string;
    bandLabel: (p: { frequency: string }) => string;
    valueDb: (p: { value: string }) => string;
  };
  externalSearch: {
    loading: string;
    youtubeLink: string;
    instagramLink: string;
    loadingMore: string;
    noMoreResults: string;
    youtubeQuota: (p: { hours: number }) => string;
    backupKeyNotice: string;
    errorPrefix: string;
    previewNotice: string;
    pwaNotice: string;
    playTrack: (p: { title: string }) => string;
    codecTitle: (p: { codec: string; ext: string; rate: string }) => string;
    badgeSpotify: string;
    badgeYoutube: string;
    badgePodcast: string;
    youtubeLink: string;
    dismissError: string;
    downloadQuality: string;
    audioOnly: string;
    videoQuality: (p: { height: string }) => string;
    defaultQualityTag: string;
  };
  download: {
    action: string;
    downloading: string;
    queued: string;
    downloadingPlay: string;
    matching: string;
    done: string;
    failedPrefix: string;
    youtubeBlockHint: string;
    opusUnavailableQuestion: string;
    opusFailedAacQuestion: string;
    useAac: string;
    added: (p: { title: string }) => string;
    allAction: string;
    allForPlaylist: (p: { name: string }) => string;
    bulkQualityTitle: string;
    bulkQualityNote: string;
    bulkProgressLabel: string;
    bulkProgress: (p: { completed: number; total: number }) => string;
    bulkProgressFailed: (p: { failed: number }) => string;
    bulkCurrent: (p: { title: string }) => string;
    bulkDone: (p: { count: number }) => string;
    bulkDoneWithErrors: (p: { count: number; failed: number }) => string;
    bulkStopped: (p: { completed: number; total: number }) => string;
    bulkPausing: string;
    bulkResume: string;
    bulkResumeHint: string;
    bulkCancelled: (p: { completed: number }) => string;
    bulkStop: string;
    bulkStopHint: string;
    bulkCancel: string;
    bulkCancelHint: string;
    bulkCancelTitle: string;
    bulkCancelMessage: string;
    bulkCancelConfirm: string;
    bulkCancelKeep: string;
    nothingPending: string;
    iosConnecting: string;
    iosPlayNeedsComputer: string;
    pwaResolving: string;
    pwaResolveFailed: string;
  };
  youtubeKey: {
    title: string;
    intro: string;
    howToShow: string;
    howToHide: string;
    steps: string[];
    apiKeyLabel: string;
    apiKeyPlaceholder: string;
    verifyAndSave: string;
    verifying: string;
    verifiedSaved: string;
    savedBadge: string;
    removeSaved: string;
    verifyTitle: string;
    stepFormat: string;
    stepKey: string;
    statusPending: string;
    statusRunning: string;
    statusOk: string;
    statusFail: string;
    verifyRequestFailed: (p: { status: number }) => string;
    invalidKey: string;
    keyFailed: string;
  };
  youtubeLink: {
    invalidLink: string;
    fetchError: string;
    inputLabel: string;
    placeholder: string;
    search: string;
    searching: string;
    hint: string;
    close: string;
    closePlayer: string;
  };
  youtubePlaylistImport: {
    title: string;
    intro: string;
    urlLabel: string;
    import: string;
    importing: string;
    imported: (p: { count: number; skipped: number }) => string;
    privateHint: string;
    updateNote: string;
  };
  accessGate: {
    title: string;
    passwordLabel: string;
    open: string;
    checking: string;
    wrong: string;
  };
  wrapped: {
    entryBadge: (p: { year: number }) => string;
    entryTitle: string;
    entryAria: (p: { year: number }) => string;
    storyAria: string;
    slideAria: (p: { index: number }) => string;
    close: string;
    previous: string;
    next: string;
    mute: string;
    unmute: string;
    saveStory: string;
    saving: string;
    saveError: string;
    emptyTitle: (p: { year: number }) => string;
    emptyBody: string;
    introEyebrow: (p: { year: number }) => string;
    introKicker: string;
    minutes: string;
    tracksLabel: string;
    artistsLabel: string;
    ageTitle: string;
    ageUnit: string;
    ageContext: (p: { age: number | null; delta: number | null }) => string;
    topArtistTitle: string;
    foilLabel: (p: { year: number }) => string;
    shareLabel: string;
    playsLabel: string;
    minutesLabel: string;
    personaTitle: string;
    personaAge: string;
    personaStatus: string;
    personaPlace: string;
    top3Title: string;
    top3Artist: string;
    top3Song: string;
    top3Album: string;
    top3ArtistTag: string;
    top3SongTag: string;
    top3AlbumTag: string;
    playsCount: (p: { count: number }) => string;
    minutesCount: (p: { count: number }) => string;
    daysCount: (p: { count: number }) => string;
    summaryTitle: (p: { year: number }) => string;
    summaryArtists: string;
    summarySongs: string;
    summaryMinutes: string;
    summaryGenre: string;
    audioTwinTitle: string;
    audioTwinKicker: string;
    audioTwinShared: string;
    audioTwinCity: (p: { city: string; country: string }) => string;
    audioTwinHours: (p: { start: string; end: string }) => string;
    audioTwinYourPeak: (p: { hour: string }) => string;
    audioTwinGift: string;
    audioTwinPlay: string;
    audioTwinSource: string;

    footer: (p: { year: number }) => string;
    mixedGenre: string;
    status: {
      married: string;
      devoted: string;
      wanderer: string;
    };
    places: {
      afterHours: string;
      firstLight: string;
      daylight: string;
      evening: string;
    };
    metaNoticeTitle: string;
    metaNoticeBody: string;
    metaNoticeDismiss: string;
  };
  updates: {
    title: string;
    description: string;
    currentVersion: string;
    check: string;
    checking: string;
    upToDate: string;
    availableTitle: (p: { version: string }) => string;
    notesLabel: string;
    dateLabel: string;
    install: string;
    installing: string;
    downloadProgress: (p: { percent: number }) => string;
    progressLabel: string;
    installDone: string;
    unsupportedTitle: string;
    unsupportedDescription: string;
    openReleases: string;
    checkFailed: string;
    installFailed: string;
    noticeTitle: string;
    noticeBody: (p: { version: string }) => string;
    noticeOpen: string;
    noticeDismiss: string;
    close: string;
    manual: string;
    opening: string;
    manualInstall: string;
    browserOpened: string;
    permissionRequired: string;
  };
  track: {
    /** Fallback shown for a search result that carries no title. */
    unknownTitle: string;
    /** Fallback shown for a search result that carries no artist. */
    unknownArtist: string;
  };
  weeklyPicks: {
    title: string;
    because: (p: { artists: string[] }) => string;
    refreshes: string;
    playAll: string;
    loading: string;
    fewListens: string;
    none: string;
    failed: (p: { reason: string }) => string;
    retry: string;
  };
}

const TR: Messages = {
  locale: {
    label: "Dil",
    turkish: "Türkçe",
    english: "İngilizce",
    azerbaijani: "Azerbaycan Türkçesi",
  },
  nav: {
    home: "Ana Sayfa",
    search: "Ara",
    library: "Kitaplığım",
    podcasts: "Videolar",
    liked: "Beğendiklerim",
    settings: "Ayarlar",
    mobileShort: {
      home: "Ana Sayfa",
      search: "Ara",
      library: "Kitaplığım",
      podcasts: "Video",
      liked: "Beğeniler",
      settings: "Ayarlar",
    },
    mainNavLabel: "Ana gezinti",
    mobileNavLabel: "Mobil gezinti",
    listsHeading: "Listelerim",
    noLists: "Henüz liste yok. Kitaplıktan oluştur.",
  },
  home: {
    greeting: {
      morning: "Günaydın",
      afternoon: "İyi günler",
      evening: "İyi akşamlar",
      night: "İyi geceler",
      neutral: "Hoş geldin",
    },
    featured: "En çok dinlediklerin",
    allTracks: "Tüm parçalar",
    allEmpty: "Parça yok.",
    filterPlaceholder: "Bu listede ara…",
    filterEmpty: "Aramayla eşleşen parça yok.",
    playTrack: (p) => `${p.title} parçasını çal`,
    coverAlt: (p) => `${p.album} kapağı`,
    openPlaylist: (p) => `${p.name} listesini aç`,
    playlistBadge: "Liste",
    playlistCoverAlt: (p) => `${p.name} liste kapağı`,
  },
  search: {
    title: "Ara",
    discover: "Keşfet",
    recentsTitle: "Son aradıkların",
    inputLabel: "Parça ya da sanatçı ara",
    placeholder: "Parça ya da sanatçı yaz…",
    clearSearch: "Aramayı temizle",
    clear: "Temizle",
    suggestionsLabel: "Arama önerileri",
    recentSearchesLabel: "Geçmiş aramalar",
    localSource: "Yerel",
    podcastSource: "Videolar",
    musicSource: "Müzik",
    modeLabel: "Arama türü",
    promptTitle: "Ne dinlemek istersin?",
    resultsCount: (p) => `${p.count} sonuç`,
    hint: "Sevdiğin parçayı ya da sanatçıyı yaz, listeden seçip dinle.",
    noResults: (p) => `“${p.query}” için sonuç yok. Başka bir parça ya da sanatçı dene.`,
    invalidResponse: "Arama sunucusundan geçersiz yanıt alındı. Tekrar dene.",
    failed: "Arama başarısız oldu.",
    unknownError: "Bilinmeyen hata.",
  },
  discover: {
    fewListens: "Keşfet senin dinlediklerinden çıkar; birkaç şarkı daha dinle.",
    empty: "Şimdilik gösterilecek bir şey yok.",
    failed: (p) => (p.reason?.trim() ? `Keşfet yüklenemedi (${p.reason.trim()}).` : "Keşfet yüklenemedi."),
    partial: (p) => (p.reason?.trim() ? `Bazı öneriler alınamadı (${p.reason.trim()}).` : "Bazı öneriler alınamadı."),
    retry: "Tekrar dene",
    retryMore: "Tekrar dene",
  },
  podcasts: {
    title: "Videolar",
    subtitle: (p) => `${p.count} video • beğendiklerin bu cihazda saklanır`,
    likedTab: "Beğendiklerim",
    allTab: "Tüm videolar",
    empty: "Henüz indirilmiş video yok. Ara bölümünde Videolar'ı seçip indir.",
    likedEmpty: "Henüz beğendiğin video yok. Kalp simgesine dokunarak ekle.",
  },
  library: {
    title: "Kitaplığım",
    description:
      "Kendi ses ve video dosyalarını bu cihaza ekle.",
    chooseFile: "Dosya seç",
    multiHint: "Ses veya video; birden fazla dosya seçebilirsin.",
    deviceTitle: (p) => `Cihazımdaki dosyalar (${p.count})`,
    deviceEmpty: "Henüz dosya yok. Yukarıdan seç, liste burada görünsün.",
    noFiles: "Henüz dosya yok.",
    manageLabel: "Yerel dosya yönetimi",
    sessionRow: (p) => `${p.name} • yerel kayıt`,
    removeFile: (p) => `${p.title} dosyasını kaldır`,
    remove: "Kaldır",
    saveErrorUnreadable: "Kütüphane dosyası okunamadı; değişiklikler yerelde saklı, sonra yeniden denenecek.",
    saveErrorTooLarge: "Kütüphane kaydı sunucu boyut sınırını aştı; değişiklikler yerelde saklı, sonra yeniden denenecek.",
    saveErrorCoverDropped: "Kapak görseli sunucu sınırını aştığı için kaydedilmedi.",
  },
  files: {
    untitled: "Adsız kayıt",
    saveFailed: (p) => `Kaydedilemeyen dosyalar: ${p.names}. Tekrar dene.`,
    removeFailed: (p) => `${p.title} silinemedi. Beğeni ve listeler korundu.`,
    localArtist: "Yerel dosya",
    localAlbum: "Cihazımdan",
    added: (p) => `${p.count} ses dosyası eklendi. Liste “Kitaplığım” bölümünde.`,
    unsupported: (p) =>
      `Desteklenmeyen dosya: ${p.names}. Yalnızca ses veya video dosyası seç.`,
  },
  liked: {
    title: "Beğendiklerim",
    subtitle: (p) => `${p.count} parça • beğeniler bu cihazda saklanır`,
    empty: "Henüz beğendiğin parça yok. Kalp simgesine dokunarak ekle.",
  },
  settings: {
    title: "Ayarlar",
    languageTitle: "Dil",
    codecTitle: "Ses formatı",
    codecDescription:
      "Dinleme ve şarkı indirmeleri seçtiğin ses kodeğini (Opus veya AAC) kullanır. Videolar ise seçili kaliteye göre indirilir (masaüstünde Opus/WebM veya MP4/AAC, mobilde donanım uyumlu MP4 H.264 + AAC).",
    opusLabel: "Opus + WebM",
    opusDescription:
      "Şarkılar ve desteklenen masaüstü videoları için aynı dosya boyutunda genellikle daha yüksek ses kalitesi sunar.",
    opusBadge: "Daha yüksek kalite",
    aacLabel: "AAC + MP4",
    aacDescription:
      "Apple cihazları için en geniş uyumluluk.",
    aacBadge: "En geniş uyumluluk",
    codecSelected: "Seçili",
    videoQualityTitle: "Varsayılan video indirme kalitesi",
    codecChangeTitle: (p) => `Ses formatı ${p.codec} olarak değişsin mi?`,
    codecChangeMessage:
      "Yeni seçim bundan sonraki dinleme ve indirmelerde hemen kullanılır. Mevcut indirilmiş şarkıları da yeniden indirebilirsin.",
    manualUploadDialogNote:
      "Elle yüklediğin şarkılar hiçbir durumda değiştirilmez.",
    codecCancel: "Vazgeç",
    futureOnly: "Yalnızca bundan sonra",
    migrateExisting: "Mevcut şarkıları da dönüştür",
    migrationStarting: "Başlatılıyor…",
    migrationTitle: "Şarkılar dönüştürülüyor",
    migrationProgress: (p) => `${p.completed} / ${p.total} şarkı tamamlandı`,
    migrationCurrent: (p) => `Şu an: ${p.title}`,
    manualUploadNote: (p) =>
      p.count > 0
        ? `${p.count} elle yüklenen şarkıya dokunulmayacak.`
        : "Elle yüklenen şarkılar bu işleme dahil edilmez.",
    failedTracks: (p) => `${p.count} şarkı dönüştürülemedi`,
    retryFailed: "Başarısızları tekrar dene",
    retrying: "Tekrar deneniyor…",
    dismissFailed: "Bunları geç",
    dismissSummary: "Özeti kapat",
    migrationCompleted: "Dönüştürme tamamlandı.",
    connectionsTitle: "Servis bağlantıları",
    connectionsDescription:
      "Kayıtlı YouTube API anahtarın. Anahtar yalnız bu tarayıcıda durur. Kaldırırsan YouTube araması çalışmaz ve anahtarı yeniden girmen gerekir; Google hesabındaki anahtar silinmez.",
    youtubeLabel: "YouTube",
    statusConnected: "Bağlı",
    statusNotConnected: "Bağlı değil",
    removeKeys: "Kaldır",
    removeConfirmTitle: (p) => `${p.service} anahtarı kaldırılsın mı?`,
    removeConfirmMessage:
      "Anahtar bu tarayıcıdan silinecek ve arama çalışmayı bırakacak. Geri almak için anahtarı yeniden girmen gerekir.",
    removeConfirm: "Evet, kaldır",
    removeCancel: "Vazgeç",
    devicesTitle: "Cihazlar",
    devicesDescription: "Eşleştirdiğin Turkify cihazları. Bir cihazın müziklerini ve ayarlarını “Aktar” ile bu cihaza çekebilirsin.",
    devicesEmpty: "Henüz başka cihaz eklenmedi.",
    devicesThisDevice: "Şu an buradasın",
    devicesOnline: "Açık",
    devicesOffline: "Kapalı",
    devicesChecking: "Bakılıyor",
    devicesRemove: "Kaldır",
    devicesAdd: "Cihaz ekle",
    devicesNamePlaceholder: "Salon PC",
    devicesUrlPlaceholder: "192.168.1.29:3400",
    devicesInvalidUrl: "Geçerli bir adres yaz, örneğin 192.168.1.29:3400",
    devicesOfflineHint: "Kapalı bir cihaza geçilemez.",
    devicesTransfer: "Şarkıları aktar",
    devicesTransferring: "Aktarılıyor",
    devicesTransferNoKey: "Aktarmak için cihazı eşleşme adresiyle ekle.",
    devicesTransferProgress: ({ copied, total }) => `${copied}/${total} şarkı alındı`,
    devicesTransferDone: ({ copied }) => `${copied} şarkı bu cihaza alındı.`,
    devicesTransferFailed: ({ count }) => `${count} şarkı alınamadı.`,
    devicesTransferSettingsPulled: ({ history }) => `API ayarları ve ${history} dinleme geçmişi kaydı alındı.`,
    devicesTransferSettingsMissing: "API ayarları ve dinleme geçmişi gelmedi; diğer cihaz henüz paylaşmamış. O cihazda Turkify'ı açıp tekrar dene.",
    devicesTransferSettingsFailed: ({ error }) => `API ayarları ve dinleme geçmişi alınamadı: ${error}`,
    devicesTransferCancel: "Durdur",
    devicesTransferCleartextTitle: "Aktarım şifresiz geçecek",
    devicesTransferCleartextWarning:
      "Bu aktarım şifrelenmemiş (http) bir bağlantıdan geçecek. Ev Wi-Fi'ında bu sorun değil; kafe gibi ortak bir ağdaysan Tailscale kullan, yoksa aynı ağdakiler eşleşme anahtarını görebilir. Yine de başlatılsın mı?",
    devicesUrlHint: "Diğer bilgisayarın yazdığı eşleşme adresini yapıştır.",
    shareServerTitle: "Bu telefondan veri ver",
    shareServerDescription: "Açtığında bu telefon, aynı Wi-Fi'daki başka bir Turkify cihazının müziklerini, beğenilerini ve çalma listelerini çekebileceği bir kaynak olur. YouTube anahtarın, ses ayarların ve dinleme geçmişin de gider; karşı cihaz yalnız kendinde boş olanları doldurur.",
    shareServerOn: "Paylaşım açık",
    shareServerOff: "Paylaşım kapalı",
    shareServerStarting: "Açılıyor",
    shareServerEnable: "Paylaşımı aç",
    shareServerDisable: "Paylaşımı kapat",
    shareServerAddressLabel: "Diğer cihaza yazılacak adres",
    shareServerCopy: "Kopyala",
    shareServerCopied: "Kopyalandı",
    shareServerOfflineHint: "Wi-Fi'ya bağlan; mobil veride paylaşım açılmaz.",
    shareServerHint: "Bu adresi diğer cihazın “Cihaz ekle” alanına yapıştır. Adres eşleşme anahtarını taşır, sadece güvendiğin cihazla paylaş.",
    shareServerBatteryHint: "Aktarım sürerken bu telefonu kilitleyebilirsin; paylaşım bildirimi açık kaldığı sürece devam eder.",
    shareServerFailed: "Paylaşım açılamadı.",
    shareServerSettingsFailed: ({ error }) => `Anahtar ve ayarlar paylaşılamadı: ${error}`,
    pwaImportTitle: "Bilgisayardan içe aktar",
    pwaImportDescription:
      "Şarkıları, kapakları, beğenileri, listeleri ve API anahtarlarını bilgisayardaki Turkify'dan bu telefona al.",
    pwaImportSteps:
      "Bilgisayarda Ayarlar → Cihazlar → iPhone'a aktar ile dosyayı indir, AirDrop ya da iCloud Drive ile telefona gönder ve Dosyalar'a kaydet. Sonra buradan o dosyayı seç.",
    pwaImportButton: "Aktarım dosyasını seç",
    pwaImportWorking: ({ done, total }) => (total > 0 ? `${done}/${total} şarkı aktarılıyor…` : "Dosya okunuyor…"),
    pwaImportDone: ({ added, updated, covers }) =>
      `${added} yeni şarkı eklendi, ${updated} şarkı güncellendi, ${covers} kapak alındı.`,
    pwaImportLibrary: ({ likes, playlists }) => `${likes} beğeni ve ${playlists} liste birleştirildi.`,
    pwaImportSettings: "API anahtarları ve ayarlar alındı; bu telefonda boş olanlar dolduruldu.",
    pwaImportSkipped: ({ count }) => `${count} şarkı dosyada bulunamadığı için atlandı.`,
    pwaImportLibraryFailed: "Beğeniler ve listeler kaydedilemedi; tarayıcı depolama alanı dolu olabilir.",
    pwaImportInvalid: "Bu dosya bir Turkify aktarım dosyası değil ya da bozuk.",
    pwaImportFailed: ({ error }) =>
      `İçe aktarma durdu: ${error}. Aynı dosyayı yeniden seçersen kaldığı yerden devam eder.`,
    shareServerBackgroundNote: "Müziklerin bu bilgisayardaki Turkify sunucusundan gelir. Pencere görmezsin; her şey arka planda çalışır.",
    shareServerStoppedNote: "Müzik çalma durur ve uygulama açılmaz. Tekrar açmak için Turkify kısayolunu çalıştırman gerekir.",
    serverCancel: "Vazgeç",
  },
  playlistView: {
    fallbackTitle: "Liste",
    notFound: "Liste bulunamadı. Kitaplıktan bir liste seç.",
    trackCount: (p) => `${p.count} parça`,
    empty: "Bu liste boş. Parça satırlarındaki + düğmesiyle ekle.",
    backToLibrary: "Kitaplığa dön",
    playPlaylist: (p) => `${p.name} listesini çal`,
    pausePlaylist: (p) => `${p.name} listesini duraklat`,
    coverAlt: (p) => `${p.name} liste kapağı`,
    searchPlaceholder: "Listede şarkı ara…",
  },
  player: {
    regionLabel: "Çalar",
    dismissError: "Hata bildirimini kapat",
    resolving: "Kaynak hazırlanıyor…",
    emptyHint: "Çalmak için bir parça seç",
    prevTrack: "Önceki parça",
    noPrevTrack: "Önceki parça yok",
    noTrack: "Çalınacak parça yok",
    play: "Çal",
    pause: "Duraklat",
    selectFirst: "Önce bir parça seç",
    nextTrack: "Sonraki parça",
    noNextTrack: "Sonraki parça yok",
    repeatOff: "Döngü kapalı; liste döngüsünü aç",
    repeatContext: "Liste döngüsü açık; bu parçayı döngüye al",
    repeatOne: "Bu parça döngüde; döngüyü kapat",
    shuffleOff: "Karıştırma kapalı; listeyi karıştır",
    shuffleOn: "Liste karışık çalıyor; akıllı karıştırmayı aç",
    smartShuffle: "Akıllı karıştırma açık; kapat",
    smartBadge: "Öneri",
    trackMenu: "Parça seçenekleri",
    showVideo: "Videoyu göster",
    hideVideo: "Videoyu gizle",
    seekLabel: "Parça konumu",
    mute: "Sessize al",
    unmute: "Sesi aç",
    volumeLabel: "Ses düzeyi",
  },
  nowPlaying: {
    openLabel: "Tam ekran oynatıcıyı aç",
    closeLabel: "Oynatıcıyı kapat",
    playlistKicker: "Çalma listesinden çalınıyor",
    searchKicker: "Aramadan çalınıyor",
    genericKicker: "Şu an çalınıyor",
    outputLabel: "Çıkış cihazı",
  },
  videoDock: {
    regionLabel: "Video",
    expand: "Büyüt",
    collapse: "Küçült",
    play: "Oynat",
    pause: "Duraklat",
    forward: "10 saniye ileri",
    backward: "10 saniye geri",
    fullscreen: "Tam ekran",
    exitFullscreen: "Tam ekrandan çık",
    pip: "Küçük pencere",
    exitPip: "Küçük pencereden çık",
  },
  trackList: {
    listLabel: "Parça listesi",
    coverAlt: (p) => `${p.album} kapağı`,
    badgeSpotify: "Spotify",
    badgeYoutube: "YouTube",
    badgePodcast: "Video",
    playTrack: (p) => `${p.title} parçasını çal`,
    unlikeTrack: (p) => `${p.title} beğenisini kaldır`,
    likeTrack: (p) => `${p.title} parçasını beğen`,
    unlikeTitle: "Beğeniyi kaldır",
    likeTitle: "Beğen",
    removeFromList: (p) => `${p.title} parçasını listeden çıkar`,
    removeFromListTitle: "Listeden çıkar",
    removeFromLibrary: (p) => `${p.title} parçasını kitaplıktan kaldır`,
    removeFromLibraryTitle: "Kitaplıktan kaldır",
    removeConfirmTitle: (p) => `"${p.title}" silinsin mi?`,
    removeConfirmMessage: "Parça kütüphaneden kaldırılır; indirilen ses dosyası da diskten silinir. Bu işlem geri alınamaz.",
    removeConfirmAction: "Sil",
    removeConfirmCancel: "Vazgeç",
    addToList: (p) => `${p.title} parçasını listeye ekle`,
    addToListTitle: "Listeye ekle",
    createFirst: "Önce Kitaplıktan bir liste oluştur.",
    whichList: "Hangi listeye eklensin?",
    chooseList: "Liste seç…",
    closePicker: "Kapat",
  },
  playlistPanel: {
    newPlaylist: "Yeni liste oluştur",
    menuTitle: "Yeni liste oluştur",
    coverLabel: "Liste görseli",
    coverChoose: "Görsel seç",
    coverTooLarge:
      "Görsel 2 MB'dan büyük olduğu için liste kapaksız oluşturuldu.",
    nameLabel: "Liste adı",
    namePlaceholder: "Örn. Sabah koşusu",
    cancel: "İptal",
    create: "Oluştur",
    listTitle: (p) => `Listelerim (${p.count})`,
    emptyLists: "Henüz liste oluşturmadın. Yukarıdaki formu kullan.",
    trackCount: (p) => `${p.count} parça`,
    confirmDelete: "Silinsin mi?",
    confirmYes: "Evet",
    confirmCancel: "Vazgeç",
    deleteList: (p) => `${p.name} listesini sil`,
    deleteListTitle: "Listeyi sil",
    addSongs: "Şarkı ekle",
    addSongsSearch: "Şarkı ara…",
    addSongsAdd: (p) => `Ekle (${p.count})`,
    addSongsEmpty: "Bu aramayla eşleşen şarkı yok.",
    showMore: (p) => `Daha fazla göster (${p.count})`,
    addedBulk: (p) => `"${p.name}" listesine ${p.count} parça eklendi.`,
    editList: "Listeyi düzenle",
    editMenuTitle: "Listeyi düzenle",
    save: "Kaydet",
    removeCover: "Görseli kaldır",
    updated: (p) => `"${p.name}" güncellendi.`,
  },
  playerErrors: {
    corruptFile:
      "Bu ses dosyası çalınamadı. Dosya bozuk ya da desteklenmeyen biçimde olabilir.",
    streamFailed: "Bu parça şu an akışla çalınamadı. Birazdan tekrar dene.",
    noAudio: "Bu kayıt için çalınabilir ses bulunamadı.",
    missingSource:
      "Bu dosya için ses kaynağı bulunamadı. Dosyayı yeniden seç.",
    blocked: "Tarayıcı çalmayı engelledi. Tekrar dene.",
    startFailed: "Çalma başlatılamadı. Tekrar dene.",
  },
  playlists: {
    emptyName: "Liste adı boş olamaz.",
    duplicateName: "Bu adda bir liste zaten var.",
    created: (p) => `"${p.name}" oluşturuldu.`,
    notFound: "Liste bulunamadı.",
    alreadyInList: "Bu parça zaten listede.",
    addedToList: (p) => `"${p.name}" listesine eklendi.`,
    removedFromList: (p) => `"${p.name}" listesinden çıkarıldı.`,
  },
  remix: {
    buttonLabel: "Remix ayarları",
    title: "Remix",
    presetNormal: "Normal",
    presetSlowed: "Slowed + Reverb",
    presetSpedUp: "Sped Up",
    speedLabel: "Hız",
    reverbLabel: "Reverb",
    bassLabel: "Bas güçlendirme",
    reset: "Sıfırla",
    saveTrackDefault: "Varsayılan yap",
    trackDefaultSaved: "Bu şarkı için kaydedildi.",
    trackDefaultFailed: "Ayar kaydedilemedi. Tekrar dene.",
    levelerLabel: "Ses yüksekliğini düzeltme",
    levelerHint: "Şarkılar arasında ve şarkı içinde sesin bir anda çok yükselmesini ya da alçalmasını önler.",
    levelerUnavailable: "Bu cihaz ses yüksekliğini düzeltmeyi çalıştıramıyor.",
    speedValue: (p) => `${p.value}x`,
    percentValue: (p) => `%${p.value}`,
  },
  queuePanel: {
    title: "Sıra",
    collapse: "Sırayı daralt",
    expand: "Sırayı genişlet",
    upcoming: (p) => (p.count === 0 ? "Sıranın son şarkısı" : `${p.count} şarkı sırada`),
  },
  remixExport: {
    buttonLabel: "Remix'i indir",
    hint: "Şu anki ayarlarla WAV olarak kaydedilir.",
    rendering: "Hazırlanıyor...",
    saving: "Kaydediliyor...",
    saved: (p) => `Kaydedildi: ${p.name}`,
    folderLabel: "İnecek klasör",
    folderDefaultHint: "varsayılan",
    folderChange: "Değiştir",
    folderPlaceholder: "/Users/you/Downloads",
    folderSave: "Kaydet",
    folderCancel: "Vazgeç",
    errorPrefix: "Hata:",
    serverError: (p) => `Sunucu ${p.status} döndü.`,
    serverUnreachable: "Sunucuya ulaşılamadı.",
    noSource: "Bu parçanın ses kaynağı yok.",
    fetchFailed: "Ses dosyası alınamadı.",
    saveIncomplete: (p) => `Dosya eksik yazıldı (${p.bytes}/${p.total} bayt), tekrar dene.`,
    convertFailed: (p) => `${p.format} oluşturulamadı, tekrar dene.`,
    nothingToSave: "Kaydedilecek ses üretilemedi.",
    saveInterrupted: "Dosya tamamlanamadı, tekrar dene.",
    serverFinishedEarly: "Sunucu erken bitirdi, tekrar dene.",
  },
  eq: {
    buttonLabel: "Ekolayzer ayarları",
    title: "Ekolayzer",
    description:
      "Aşağı çektiğin bandı zayıflatır, yukarı çektiğin bandı güçlendirir. Ayar cihazda saklanır ve tüm şarkılara uygulanır.",
    reset: "Düzle",
    flat: "Düz",
    presetFlat: "Düz",
    presetBassBoost: "Bass Boost",
    presetVocal: "Vokal",
    presetPastelGhost: "Pastel Ghost",
    presetTreble: "Tiz",
    presetsLabel: "Hazır profiller",
    activeBands: (p) => `${p.count} bant`,
    bandLabel: (p) => `${p.frequency} Hz bandı`,
    valueDb: (p) => `${p.value} dB`,
  },
  externalSearch: {
    loading: "Aranıyor...",
    loadingMore: "Daha fazla yükleniyor...",
    noMoreResults: "Başka sonuç yok.",
    youtubeQuota: (p) => `YouTube günlük arama kotası doldu. ${p.hours} saat sonra tekrar deneyin.`,
    backupKeyNotice: "Anahtarsız YouTube yolu çalışmadı; kayıtlı yedek anahtar kullanıldı.",
    errorPrefix: "Arama hatası:",
    previewNotice: "Satıra tıklayınca parça hemen çalar; indirmeyi beklemen gerekmez. İndir düğmesi parçayı kütüphanene kaydeder.",
    pwaNotice: "Satıra dokununca parça görünür YouTube oynatıcısında açılır. PWA katalogdan şarkı indirmez.",
    playTrack: (p) => `${p.title} parçasını çal`,
    codecTitle: (p) => `Ses kodeği: ${p.codec} • kap: ${p.ext} • örnekleme: ${p.rate}`,
    badgeSpotify: "Spotify",
    badgeYoutube: "YouTube",
    badgePodcast: "Video",
    youtubeLink: "YouTube Link",
    dismissError: "Kapat",
    downloadQuality: "Kalite seç",
    audioOnly: "Sadece ses",
    videoQuality: (p) => `${p.height}p video`,
    defaultQualityTag: "Varsayılan",
  },
  download: {
    action: "İndir",
    downloading: "İndiriliyor...",
    queued: "Kuyrukta",
    downloadingPlay: "Şimdi indiriliyor, inince çalmaya başlayacak.",
    matching: "Eşleşiyor…",
    done: "İndirildi",
    failedPrefix: "İndirme hatası:",
    youtubeBlockHint: "YouTube sizi bot sandı. Modeminizi kapatıp 1-2 dakika bekleyin, sonra yeniden açın. Mobil veriye bağlıysanız 1-2 dakika uçak moduna alıp geri açın.",
    opusUnavailableQuestion: "Opus yok. Bu parça AAC olarak indirilsin mi?",
    opusFailedAacQuestion: "Opus ile indirilemedi. AAC ile tekrar denensin mi?",
    useAac: "AAC kullan",
    added: (p) => `"${p.title}" indirildi ve Kitaplığına eklendi.`,
    allAction: "Tümünü indir",
    allForPlaylist: (p) => `Tüm listeyi indir: ${p.name}`,
    bulkQualityTitle: "Video kalitesi",
    bulkQualityNote: "Tüm listeye uygulanacak",
    bulkProgressLabel: "Liste indiriliyor",
    bulkProgress: (p) => `${p.completed} / ${p.total}`,
    bulkProgressFailed: (p) => `${p.failed} hata`,
    bulkCurrent: (p) => `Şimdi indiriliyor: ${p.title}`,
    bulkDone: (p) => `${p.count} parça indirildi.`,
    bulkDoneWithErrors: (p) => `${p.count} parça indirildi, ${p.failed} parça başarısız oldu.`,
    bulkStopped: (p) => `İndirme duraklatıldı: ${p.completed} / ${p.total} parça indi.`,
    bulkPausing: "İndirme duraklatılıyor…",
    bulkResume: "Devam et",
    bulkResumeHint: "Kalan parçaları indirmeye devam et",
    bulkCancelled: (p) => `İptal edildi: ${p.completed} parça indi, yarım kalan silindi.`,
    bulkStop: "Durdur",
    bulkStopHint: "O an inen biter, sıradakiler başlamaz",
    bulkCancel: "İndirmeyi iptal et",
    bulkCancelHint: "O an inen dahil kuyruğu iptal et",
    bulkCancelTitle: "İndirme iptal edilsin mi?",
    bulkCancelMessage: "Tamamlanan parçalar kalır. O an inen parça durur, yarım dosyası silinir, kuyruk iptal olur.",
    bulkCancelConfirm: "Evet, iptal et",
    bulkCancelKeep: "Vazgeç",
    nothingPending: "Listedeki tüm Spotify parçaları zaten indirilmiş.",
    iosConnecting: "Bilgisayardan çalınıyor…",
    iosPlayNeedsComputer: "Çalmak için bilgisayar açık, LAN modda ve aynı ağda olmalı; ya da bu şarkıyı bilgisayardan telefona aktar.",
    pwaResolving: "YouTube eşleşmesi açılıyor…",
    pwaResolveFailed: "Bu parça için oynatılabilir YouTube eşleşmesi bulunamadı.",
  },
  youtubeKey: {
    title: "YouTube yedek anahtarı",
    intro: "Uygulama anahtarsız çalışır, bu anahtar yalnızca anahtarsız yol bir gün çalışmazsa devreye giren yedektir. Anahtar sadece cihazınızda saklanır, başka bir yere kaydedilmez.",
    howToShow: "Nasıl alınır?",
    howToHide: "Yönergeyi gizle",
    steps: [
      "console.cloud.google.com adresine git ve yeni bir proje oluştur.",
      "APIs & Services > Library yolunu aç.",
      "“YouTube Data API v3” araması yap ve Enable ile etkinleştir.",
      "APIs & Services > Credentials bölümünden Create credentials > API key seç.",
      "Açılan pencerede bir isim yaz (örnek: Turkify). “Authenticate API calls through a service account” kutusunu İŞARETLEME; o seçenek Vertex/Gemini içindir, YouTube'da anahtarı bozar.",
      "API restrictions bölümünde YouTube Data API v3 seçili kalsın. Application restrictions bölümünde None seç: çağrıyı tarayıcı değil kendi sunucun yapıyor, Websites seçersen referrer olmadığı için 403 alırsın.",
      "Create düğmesine bas, çıkan anahtarı kopyala, aşağıdaki kutuya yapıştır ve Doğrula ve kaydet.",
    ],
    apiKeyLabel: "API anahtarı",
    apiKeyPlaceholder: "YouTube API anahtarı",
    verifyAndSave: "Doğrula ve kaydet",
    verifying: "Doğrulanıyor…",
    verifiedSaved: "Anahtar YouTube tarafından doğrulandı ve bu tarayıcıya kaydedildi.",
    savedBadge: "Yedek anahtar kayıtlı.",
    removeSaved: "Kaldır",
    verifyTitle: "Doğrulama",
    stepFormat: "Biçim kontrolü",
    stepKey: "Google anahtarı kabul ediyor mu",
    statusPending: "bekliyor",
    statusRunning: "sürüyor",
    statusOk: "başarılı",
    statusFail: "başarısız",
    verifyRequestFailed: (p) => `Doğrulama isteği başarısız oldu (${p.status}).`,
    invalidKey: "API anahtarı hatalı görünüyor. “AIza” ile başlayan 39 karakter olmalı, Credentials sayfasından kopyala.",
    keyFailed: "Bu anahtar YouTube tarafından kabul edilmedi. Kopyalarken boşluk kalmadığını kontrol edip yeniden dene.",
  },
  youtubeLink: {
    invalidLink: "Geçerli bir YouTube bağlantısı yapıştır.",
    fetchError: "YouTube bağlantısı okunamadı.",
    inputLabel: "YouTube bağlantısı",
    placeholder: "YouTube bağlantısını yapıştır",
    search: "Bul",
    searching: "Bulunuyor…",
    hint: "YouTube, YouTube Music veya youtu.be bağlantısı.",
    close: "Kapat",
    closePlayer: "YouTube oynatıcıyı kapat",
  },
  youtubePlaylistImport: {
    title: "YouTube’dan playlist aktar",
    intro:
      "Herkese açık YouTube / YouTube Music playlist bağlantısını yapıştır, liste adı, kapağı ve tüm şarkılar Turkify’a kaydedilir. Giriş yapman gerekmez, ses dosyaları otomatik indirilmez, sonra satırdan indirirsin.",
    urlLabel: "Playlist bağlantısı (herkese açık olmalı)",
    import: "Playlisti aktar",
    importing: "Aktarılıyor…",
    imported: (p) => `${p.count} parça aktarıldı.` + (p.skipped > 0 ? ` ${p.skipped} kayıt atlandı.` : ""),
    privateHint: "Gizli liste aktarılamaz. YouTube’da listeyi herkese açık yapıp bağlantıyı öyle yapıştır.",
    updateNote: "Aynı YouTube listesini tekrar aktarırsan kopya oluşmaz, mevcut liste güncellenir.",
  },
  accessGate: {
    title: "Turkify’ı aç",
    passwordLabel: "Şifre",
    open: "Aç",
    checking: "Kontrol ediliyor…",
    wrong: "Şifre yanlış",
  },
  wrapped: {
    entryBadge: (p) => `${p.year} WRAPPED`,
    entryTitle: "Yıllık özetin hazır",
    entryAria: (p) => `${p.year} Wrapped yıllık özetini aç`,
    storyAria: "Turkify Wrapped yıllık özeti",
    slideAria: (p) => `${p.index}. kart`,
    close: "Wrapped’ı kapat",
    previous: "Önceki kart",
    next: "Sonraki kart",
    mute: "Sesi kapat",
    unmute: "Sesi aç",
    saveStory: "Hikaye Olarak Kaydet",
    saving: "Hazırlanıyor…",
    saveError: "Görsel oluşturulamadı. Tekrar dene.",
    emptyTitle: (p) => `${p.year} özetin için birkaç şarkı dinle`,
    emptyBody: "Wrapped, bu cihazda dinlediğin şarkılardan oluşur. İlk şarkını açtığında burası dolmaya başlar.",
    introEyebrow: (p) => `TURKIFY WRAPPED ${p.year}`,
    introKicker: "BU YILIN SESİ",
    minutes: "dakika",
    tracksLabel: "farklı şarkı",
    artistsLabel: "sanatçı",
    ageTitle: "Dinleme Yaşın",
    ageUnit: "yaş",
    ageContext: (p) => p.age === null
      ? "Dinleme yaşını hesaplamak için yeterli çıkış yılı bilgisi yok."
      : p.delta === null
      ? `Ortalama çıkış yılı kütüphaneni ${p.age} yaşında bir dinleyici gibi gösteriyor.`
      : p.delta === 0
        ? `Geçen yılla aynı yaştasın; zevkin ${p.age} yaşında sabitlenmiş.`
        : p.delta > 0
          ? `Geçen yıla göre ${p.delta} yaş daha eskiye uzandın.`
          : `Geçen yıla göre ${Math.abs(p.delta)} yaş daha yeniye açıldın.`,
    topArtistTitle: "1 Numaralı Sanatçın",
    foilLabel: (p) => `${p.year} WRAPPED · 1ST TOP ARTIST`,
    shareLabel: "dinleme payı",
    playsLabel: "çalma",
    minutesLabel: "dakika",
    personaTitle: "Müzik Kimliğin",
    personaAge: "Dinleme Yaşı",
    personaStatus: "Müzik Durumu",
    personaPlace: "Dinleme Mekanı",
    top3Title: "Zirvedeki 3’lü",
    top3Artist: "En Çok Dinlenen Sanatçı",
    top3Song: "En Çok Dinlenen Şarkı",
    top3Album: "En Çok Dinlenen Albüm",
    top3ArtistTag: "Sanatçı",
    top3SongTag: "Şarkı",
    top3AlbumTag: "Albüm",
    playsCount: (p) => `${p.count} kez çalındı`,
    minutesCount: (p) => `${p.count} dakika`,
    daysCount: (p) => `≈ ${p.count} gün`,
    summaryTitle: (p) => `${p.year} Özetin`,
    summaryArtists: "En Çok Dinlenen Sanatçılar",
    summarySongs: "En Çok Dinlenen Şarkılar",
    summaryMinutes: "Dinlenen Dakika",
    summaryGenre: "En Çok Dinlenen Tür",
    audioTwinTitle: "Müzik İkizin",
    audioTwinKicker: "GERÇEK DİNLEYİCİLER · SUNUCUSUZ",
    audioTwinShared: "Ortak sanatçılar",
    audioTwinCity: (p) => `Müzik zevkinizin kesiştiği yer: ${p.city}, ${p.country}`,
    audioTwinHours: (p) => `En çok ${p.start} – ${p.end} arası dinliyor`,
    audioTwinYourPeak: (p) => `Senin zirve saatin: ${p.hour}`,
    audioTwinGift: "İkizinden hediye şarkı",
    audioTwinPlay: "Önizle",
    audioTwinSource: "MusicBrainz · ListenBrainz · Spotify gerçek verileri",

    footer: (p) => `TURKIFY WRAPPED ${p.year}`,
    mixedGenre: "Karma / Mix",
    status: {
      married: "Evli",
      devoted: "Sadık",
      wanderer: "Gezgin",
    },
    places: {
      afterHours: "Gece yarısından sonra, şehrin ışıkları sönerken.",
      firstLight: "Gün doğarken, henüz kimse uyanmamışken.",
      daylight: "Günün ortasında, kulaklıkların açıkken.",
      evening: "Akşamüstü, günün yavaşladığı saatlerde.",
    },
  },
  updates: {
    title: "Güncellemeler",
    description:
      "Yeni sürüm burada görünür. Güncelleme yalnız uygulama dosyalarını değiştirir; müzikler, listeler ve ayarlar olduğu gibi kalır.",
    currentVersion: "Mevcut sürüm",
    check: "Güncellemeyi kontrol et",
    checking: "Kontrol ediliyor…",
    upToDate: "Sürümün güncel. Keyfine bak.",
    availableTitle: (p) => `Yeni sürüm hazır: ${p.version}`,
    notesLabel: "Sürüm notu",
    dateLabel: "Yayın tarihi",
    install: "Güncelle",
    installing: "Kuruluyor…",
    downloadProgress: (p) => `İndiriliyor… %${p.percent}`,
    progressLabel: "Güncelleme ilerlemesi",
    installDone: "Kurulum başladı. Uygulama birazdan yeniden açılacak.",
    unsupportedTitle: "Bu platformda uygulama içi güncelleme yok.",
    unsupportedDescription:
      "Yeni sürümü Releases sayfasından indirip kurabilirsin. Müziklerin ve ayarların korunur.",
    openReleases: "Releases sayfasını aç",
    checkFailed: "Güncelleme denetlenemedi:",
    installFailed: "Güncelleme kurulamadı:",
    noticeTitle: "Güncelleme var",
    noticeBody: (p) => `Turkify ${p.version} çıktı.`,
    noticeOpen: "Güncellemeye git",
    noticeDismiss: "Bildirimi kapat",
    close: "Kapat",
    manual: "APK veya IPA dosyasını resmî Releases sayfasından indirip kurabilirsin.",
    opening: "Açılıyor…",
    manualInstall: "APK’yı tarayıcıdan indirip kurarak güncelleyebilirsin.",
    browserOpened: "İndirme sayfası tarayıcında açıldı. APK’yı indirip kurarak güncelle.",
    permissionRequired: "Güncellemeyi kurmak için uygulama yükleme izni gerekiyor.",
  },
  track: {
    unknownTitle: "Bilinmeyen Şarkı",
    unknownArtist: "Bilinmeyen Sanatçı",
  },
  weeklyPicks: {
    title: "Haftanın önerileri",
    because: (p) => `${joinNames(p.artists, " ve ")} dinlediğin için`,
    refreshes: "Her pazartesi yenilenir.",
    playAll: "Hepsini çal",
    loading: "Bu haftanın önerileri hazırlanıyor…",
    fewListens: "Birkaç şarkı daha dinle, önerilerin burada çıksın.",
    none: "Bu hafta önerilecek yeni şarkı bulunamadı.",
    failed: (p) => `Öneriler alınamadı: ${p.reason}`,
    retry: "Tekrar dene",
  },
};

const EN: Messages = {
  locale: {
    label: "Language",
    turkish: "Turkish",
    english: "English",
    azerbaijani: "Azerbaijani",
  },
  nav: {
    home: "Home",
    search: "Search",
    library: "Your Library",
    podcasts: "Videos",
    liked: "Liked",
    settings: "Settings",
    mobileShort: {
      home: "Home",
      search: "Search",
      library: "Library",
      podcasts: "Video",
      liked: "Liked",
      settings: "Settings",
    },
    mainNavLabel: "Main navigation",
    mobileNavLabel: "Mobile navigation",
    listsHeading: "Playlists",
    noLists: "No playlists yet. Create one from your library.",
  },
  home: {
    greeting: {
      morning: "Good morning",
      afternoon: "Good afternoon",
      evening: "Good evening",
      night: "Good night",
      neutral: "Welcome",
    },
    featured: "Most played",
    allTracks: "All songs",
    allEmpty: "No songs.",
    filterPlaceholder: "Search in this list…",
    filterEmpty: "No songs match your search.",
    playTrack: (p) => `Play ${p.title}`,
    coverAlt: (p) => `${p.album} cover`,
    openPlaylist: (p) => `Open ${p.name} playlist`,
    playlistBadge: "Playlist",
    playlistCoverAlt: (p) => `${p.name} playlist cover`,
  },
  search: {
    title: "Search",
    discover: "Discover",
    recentsTitle: "Your recent searches",
    inputLabel: "Search songs or artists",
    placeholder: "Search songs or artists…",
    clearSearch: "Clear search",
    clear: "Clear",
    suggestionsLabel: "Suggestions",
    recentSearchesLabel: "Recent searches",
    localSource: "Local",
    podcastSource: "Videos",
    musicSource: "Music",
    modeLabel: "Search type",
    promptTitle: "What do you want to listen to?",
    resultsCount: (p) => (p.count === 1 ? "1 result" : `${p.count} results`),
    hint: "Type a song or artist you love, then pick from the list to play.",
    noResults: (p) => `No results for “${p.query}”. Try another song or artist.`,
    invalidResponse: "Got an invalid response from the search server. Try again.",
    failed: "Search failed.",
    unknownError: "Unknown error.",
  },
  discover: {
    fewListens: "Discover is built from what you play; listen to a few more songs.",
    empty: "Nothing to show yet.",
    failed: (p) => (p.reason?.trim() ? `Discover could not load (${p.reason.trim()}).` : "Discover could not load."),
    partial: (p) => (p.reason?.trim() ? `Some picks could not load (${p.reason.trim()}).` : "Some picks could not load."),
    retry: "Try again",
    retryMore: "Try again",
  },
  podcasts: {
    title: "Videos",
    subtitle: (p) => (p.count === 1 ? "1 video • likes are stored on this device" : `${p.count} videos • likes are stored on this device`),
    likedTab: "Liked",
    allTab: "All videos",
    empty: "No downloaded videos yet. Pick Videos in Search and download one.",
    likedEmpty: "No liked videos yet. Tap the heart icon to add some.",
  },
  library: {
    title: "Your Library",
    description:
      "Add your own audio and video files to this device.",
    chooseFile: "Choose files",
    multiHint: "Audio or video; you can select multiple files.",
    deviceTitle: (p) => `Files on this device (${p.count})`,
    deviceEmpty: "No files yet. Pick some above and they will show up here.",
    noFiles: "No files yet.",
    manageLabel: "Local file management",
    sessionRow: (p) => `${p.name} • local recording`,
    removeFile: (p) => `Remove ${p.title} file`,
    remove: "Remove",
    saveErrorUnreadable: "The library file could not be read; changes are kept locally and will be retried.",
    saveErrorTooLarge: "The library save exceeded the server size limit; changes are kept locally and will be retried.",
    saveErrorCoverDropped: "The cover image was not saved because it exceeded the server limit.",
  },
  files: {
    untitled: "Untitled recording",
    saveFailed: (p) => `Files could not be saved: ${p.names}. Try again.`,
    removeFailed: (p) => `${p.title} could not be deleted. Likes and playlists were preserved.`,
    localArtist: "Local file",
    localAlbum: "From this device",
    added: (p) =>
      p.count === 1
        ? "1 audio file added. Find it under “Your Library”."
        : `${p.count} audio files added. Find them under “Your Library”.`,
    unsupported: (p) =>
      `Unsupported file: ${p.names}. Please choose audio or video files only.`,
  },
  liked: {
    title: "Liked",
    subtitle: (p) =>
      p.count === 1
        ? "1 song • likes are stored on this device"
        : `${p.count} songs • likes are stored on this device`,
    empty: "No liked songs yet. Tap the heart icon to add some.",
  },
  settings: {
    title: "Settings",
    languageTitle: "Language",
    codecTitle: "Audio format",
    codecDescription:
      "Playback and song downloads use the audio codec (Opus or AAC) you select here. Videos download at the quality chosen below (Opus/WebM or MP4/AAC on desktop, hardware-compatible MP4 H.264 + AAC on mobile).",
    opusLabel: "Opus + WebM",
    opusDescription:
      "Usually provides higher audio quality at the same file size for songs and supported desktop videos.",
    opusBadge: "Higher quality",
    aacLabel: "AAC + MP4",
    aacDescription:
      "Broadest compatibility for Apple devices.",
    aacBadge: "Broadest compatibility",
    codecSelected: "Selected",
    videoQualityTitle: "Default video download quality",
    codecChangeTitle: (p) => `Switch the audio format to ${p.codec}?`,
    codecChangeMessage:
      "The new choice is used immediately for playback and future downloads. You can also download existing songs again in the new format.",
    manualUploadDialogNote:
      "Songs you uploaded manually are never changed.",
    codecCancel: "Cancel",
    futureOnly: "Future downloads only",
    migrateExisting: "Convert existing songs too",
    migrationStarting: "Starting…",
    migrationTitle: "Converting songs",
    migrationProgress: (p) => `${p.completed} of ${p.total} songs completed`,
    migrationCurrent: (p) => `Now: ${p.title}`,
    manualUploadNote: (p) =>
      p.count > 0
        ? `${p.count} manually uploaded songs will remain unchanged.`
        : "Manually uploaded songs are excluded from this process.",
    failedTracks: (p) =>
      p.count === 1 ? "1 song could not be converted" : `${p.count} songs could not be converted`,
    retryFailed: "Retry failed songs",
    retrying: "Retrying…",
    dismissFailed: "Skip these",
    dismissSummary: "Dismiss summary",
    migrationCompleted: "Conversion completed.",
    connectionsTitle: "Service connections",
    connectionsDescription:
      "Your saved YouTube API key. It lives only in this browser. Removing it stops YouTube search and you will have to enter the key again; nothing is deleted from your Google account.",
    youtubeLabel: "YouTube",
    statusConnected: "Connected",
    statusNotConnected: "Not connected",
    removeKeys: "Remove",
    removeConfirmTitle: (p) => `Remove the ${p.service} key?`,
    removeConfirmMessage:
      "The key will be deleted from this browser and search will stop working. To undo this you will have to enter the key again.",
    removeConfirm: "Yes, remove",
    removeCancel: "Cancel",
    devicesTitle: "Devices",
    devicesDescription: "Your paired Turkify devices. Use “Transfer” to pull a device's music and settings to this one.",
    devicesEmpty: "No other device added yet.",
    devicesThisDevice: "You are here",
    devicesOnline: "Online",
    devicesOffline: "Offline",
    devicesChecking: "Checking",
    devicesRemove: "Remove",
    devicesAdd: "Add device",
    devicesNamePlaceholder: "Living room PC",
    devicesUrlPlaceholder: "192.168.1.29:3400",
    devicesInvalidUrl: "Enter a valid address, for example 192.168.1.29:3400",
    devicesOfflineHint: "An offline device cannot be opened.",
    devicesTransfer: "Copy the music here",
    devicesTransferring: "Copying",
    devicesTransferNoKey: "Add the device with its pairing URL to copy music.",
    devicesTransferProgress: ({ copied, total }) => `${copied}/${total} tracks copied`,
    devicesTransferDone: ({ copied }) => `${copied} tracks are now on this device.`,
    devicesTransferFailed: ({ count }) => `${count} tracks could not be copied.`,
    devicesTransferSettingsPulled: ({ history }) => `API settings and ${history} listening-history entries were copied.`,
    devicesTransferSettingsMissing: "API settings and listening history did not come over; the other device has not shared them yet. Open Turkify on that device and try again.",
    devicesTransferSettingsFailed: ({ error }) => `API settings and listening history could not be copied: ${error}`,
    devicesTransferCancel: "Stop",
    devicesTransferCleartextTitle: "Transfer will be unencrypted",
    devicesTransferCleartextWarning:
      "This transfer will travel over an unencrypted (http) connection. That is fine on your home Wi-Fi; on a shared network like a café use Tailscale, otherwise others on the same network could see the pairing key. Start anyway?",
    devicesUrlHint: "Paste the pairing URL the other computer printed.",
    shareServerTitle: "Give from this phone",
    shareServerDescription: "Turn this on and the phone becomes a source: another Turkify device on the same Wi-Fi can pull its music, likes and playlists. Your YouTube key, audio settings and listening history go along; the other device only fills in what it is missing.",
    shareServerOn: "Sharing is on",
    shareServerOff: "Sharing is off",
    shareServerStarting: "Starting",
    shareServerEnable: "Start sharing",
    shareServerDisable: "Stop sharing",
    shareServerAddressLabel: "Address for the other device",
    shareServerCopy: "Copy",
    shareServerCopied: "Copied",
    shareServerOfflineHint: "Join a Wi-Fi network; sharing does not start on mobile data.",
    shareServerHint: "Paste this into the other device's “Add device” field. It carries the pairing key, so share it only with a device you trust.",
    shareServerBatteryHint: "You can lock this phone while the transfer runs; it continues as long as the sharing notification is up.",
    shareServerFailed: "Sharing could not be started.",
    shareServerSettingsFailed: ({ error }) => `Your key and settings could not be shared: ${error}`,
    pwaImportTitle: "Import from computer",
    pwaImportDescription:
      "Bring songs, covers, likes, playlists and API keys from Turkify on your computer to this phone.",
    pwaImportSteps:
      "On the computer, use Settings → Devices → Send to iPhone to download the file, send it to the phone with AirDrop or iCloud Drive and save it in Files. Then pick that file here.",
    pwaImportButton: "Choose transfer file",
    pwaImportWorking: ({ done, total }) => (total > 0 ? `Importing ${done}/${total} songs…` : "Reading file…"),
    pwaImportDone: ({ added, updated, covers }) =>
      `${added} new songs added, ${updated} songs updated, ${covers} covers imported.`,
    pwaImportLibrary: ({ likes, playlists }) => `${likes} likes and ${playlists} playlists merged.`,
    pwaImportSettings: "API keys and settings imported; blanks on this phone were filled in.",
    pwaImportSkipped: ({ count }) => `${count} songs were missing from the file and were skipped.`,
    pwaImportLibraryFailed: "Likes and playlists could not be saved; browser storage may be full.",
    pwaImportInvalid: "This is not a Turkify transfer file, or it is damaged.",
    pwaImportFailed: ({ error }) =>
      `Import stopped: ${error}. Choose the same file again to continue where it left off.`,
    shareServerBackgroundNote: "Your music comes from the Turkify server on this computer. You never see a window; everything runs in the background.",
    shareServerStoppedNote: "Playback stops and the app will not open. To start again, run the Turkify shortcut.",
    serverCancel: "Cancel",
  },
  playlistView: {
    fallbackTitle: "Playlist",
    notFound: "Playlist not found. Pick a playlist from your library.",
    trackCount: (p) => (p.count === 1 ? "1 song" : `${p.count} songs`),
    empty: "This playlist is empty. Add songs with the + button on a track row.",
    backToLibrary: "Back to library",
    playPlaylist: (p) => `Play ${p.name} playlist`,
    pausePlaylist: (p) => `Pause ${p.name} playlist`,
    coverAlt: (p) => `${p.name} playlist cover`,
    searchPlaceholder: "Search this playlist…",
  },
  player: {
    regionLabel: "Player",
    dismissError: "Dismiss error notification",
    resolving: "Preparing source…",
    emptyHint: "Pick a song to play",
    prevTrack: "Previous track",
    noPrevTrack: "No previous track",
    noTrack: "No track to play",
    play: "Play",
    pause: "Pause",
    selectFirst: "Pick a song first",
    nextTrack: "Next track",
    noNextTrack: "No next track",
    repeatOff: "Repeat is off; turn on playlist repeat",
    repeatContext: "Playlist repeat is on; repeat this track",
    repeatOne: "This track is repeating; turn repeat off",
    shuffleOff: "Shuffle is off; shuffle the playlist",
    shuffleOn: "Shuffling the playlist; turn on Smart Shuffle",
    smartShuffle: "Smart Shuffle is on; turn it off",
    smartBadge: "Suggested",
    trackMenu: "Song options",
    showVideo: "Show video",
    hideVideo: "Hide video",
    seekLabel: "Track position",
    mute: "Mute",
    unmute: "Unmute",
    volumeLabel: "Volume",
  },
  nowPlaying: {
    openLabel: "Open the full-screen player",
    closeLabel: "Close the player",
    playlistKicker: "Playing from playlist",
    searchKicker: "Playing from search",
    genericKicker: "Now playing",
    outputLabel: "Audio output",
  },
  videoDock: {
    regionLabel: "Video",
    expand: "Enlarge",
    collapse: "Shrink",
    play: "Play",
    pause: "Pause",
    forward: "Forward 10 seconds",
    backward: "Back 10 seconds",
    fullscreen: "Fullscreen",
    exitFullscreen: "Exit fullscreen",
    pip: "Picture-in-picture",
    exitPip: "Exit picture-in-picture",
  },
  trackList: {
    listLabel: "Track list",
    coverAlt: (p) => `${p.album} cover`,
    badgeSpotify: "Spotify",
    badgeYoutube: "YouTube",
    badgePodcast: "Video",
    playTrack: (p) => `Play ${p.title}`,
    unlikeTrack: (p) => `Remove ${p.title} from likes`,
    likeTrack: (p) => `Like ${p.title}`,
    unlikeTitle: "Unlike",
    likeTitle: "Like",
    removeFromList: (p) => `Remove ${p.title} from playlist`,
    removeFromListTitle: "Remove from playlist",
    removeFromLibrary: (p) => `Remove ${p.title} from library`,
    removeFromLibraryTitle: "Remove from library",
    removeConfirmTitle: (p) => `Delete "${p.title}"?`,
    removeConfirmMessage: "The song is removed from your library and the downloaded audio file is deleted from disk. This cannot be undone.",
    removeConfirmAction: "Delete",
    removeConfirmCancel: "Cancel",
    addToList: (p) => `Add ${p.title} to a playlist`,
    addToListTitle: "Add to playlist",
    createFirst: "Create a playlist from Your Library first.",
    whichList: "Which playlist should it go to?",
    chooseList: "Choose a playlist…",
    closePicker: "Close",
  },
  playlistPanel: {
    newPlaylist: "Create a new playlist",
    menuTitle: "Create a new playlist",
    coverLabel: "Playlist cover",
    coverChoose: "Choose image",
    coverTooLarge:
      "Image is larger than 2 MB, so the playlist was created without a cover.",
    nameLabel: "Playlist name",
    namePlaceholder: "E.g. Morning run",
    cancel: "Cancel",
    create: "Create",
    listTitle: (p) => `Playlists (${p.count})`,
    emptyLists: "You have not created any playlists yet. Use the form above.",
    trackCount: (p) => (p.count === 1 ? "1 song" : `${p.count} songs`),
    confirmDelete: "Delete it?",
    confirmYes: "Yes",
    confirmCancel: "Cancel",
    deleteList: (p) => `Delete ${p.name} playlist`,
    deleteListTitle: "Delete playlist",
    addSongs: "Add songs",
    addSongsSearch: "Search songs…",
    addSongsAdd: (p) => `Add (${p.count})`,
    addSongsEmpty: "No songs match this search.",
    showMore: (p) => `Show more (${p.count})`,
    addedBulk: (p) => `${p.count} songs added to "${p.name}".`,
    editList: "Edit playlist",
    editMenuTitle: "Edit playlist",
    save: "Save",
    removeCover: "Remove image",
    updated: (p) => `"${p.name}" updated.`,
  },
  playerErrors: {
    corruptFile:
      "This audio file could not be played. It may be damaged or in an unsupported format.",
    streamFailed: "This song could not be streamed right now. Try again in a moment.",
    noAudio: "No playable audio found for this recording.",
    missingSource:
      "Audio source missing for this file. Please pick the file again.",
    blocked: "The browser blocked playback. Try again.",
    startFailed: "Playback could not start. Try again.",
  },
  playlists: {
    emptyName: "Playlist name cannot be empty.",
    duplicateName: "A playlist with this name already exists.",
    created: (p) => `"${p.name}" created.`,
    notFound: "Playlist not found.",
    alreadyInList: "This song is already in the playlist.",
    addedToList: (p) => `Added to "${p.name}".`,
    removedFromList: (p) => `Removed from "${p.name}".`,
  },
  remix: {
    buttonLabel: "Remix settings",
    title: "Remix",
    presetNormal: "Normal",
    presetSlowed: "Slowed + Reverb",
    presetSpedUp: "Sped Up",
    speedLabel: "Speed",
    reverbLabel: "Reverb",
    bassLabel: "Bass boost",
    reset: "Reset",
    saveTrackDefault: "Set as default",
    trackDefaultSaved: "Saved for this song.",
    trackDefaultFailed: "Could not save. Try again.",
    levelerLabel: "Volume leveling",
    levelerHint: "Keeps songs, and loud or quiet parts within a song, from suddenly getting much louder or quieter.",
    levelerUnavailable: "This device cannot run volume leveling.",
    speedValue: (p) => `${p.value}x`,
    percentValue: (p) => `${p.value}%`,
  },
  queuePanel: {
    title: "Queue",
    collapse: "Collapse queue",
    expand: "Expand queue",
    upcoming: (p) => (p.count === 0 ? "Last song in the queue" : p.count === 1 ? "1 song up next" : `${p.count} songs up next`),
  },
  remixExport: {
    buttonLabel: "Download remix",
    hint: "Saved as WAV with the current settings.",
    rendering: "Preparing...",
    saving: "Saving...",
    saved: (p) => `Saved: ${p.name}`,
    folderLabel: "Download folder",
    folderDefaultHint: "default",
    folderChange: "Change",
    folderPlaceholder: "/Users/you/Downloads",
    folderSave: "Save",
    folderCancel: "Cancel",
    errorPrefix: "Error:",
    serverError: (p) => `Server returned ${p.status}.`,
    serverUnreachable: "Could not reach the server.",
    noSource: "This track has no audio source.",
    fetchFailed: "Could not fetch the audio file.",
    saveIncomplete: (p) => `The file was written short (${p.bytes}/${p.total} bytes), try again.`,
    convertFailed: (p) => `${p.format} could not be created, try again.`,
    nothingToSave: "No audio was produced to save.",
    saveInterrupted: "The file could not be completed, try again.",
    serverFinishedEarly: "The server finished early, try again.",
  },
  eq: {
    buttonLabel: "Equalizer settings",
    title: "Equalizer",
    description:
      "Pulling a band down cuts it, pushing it up boosts it. The setting is stored on this device and applies to every song.",
    reset: "Flatten",
    flat: "Flat",
    presetFlat: "Flat",
    presetBassBoost: "Bass Boost",
    presetVocal: "Vocal",
    presetPastelGhost: "Pastel Ghost",
    presetTreble: "Treble",
    presetsLabel: "Presets",
    activeBands: (p) => (p.count === 1 ? "1 band" : `${p.count} bands`),
    bandLabel: (p) => `${p.frequency} Hz band`,
    valueDb: (p) => `${p.value} dB`,
  },
  externalSearch: {
    loading: "Searching...",
    loadingMore: "Loading more...",
    noMoreResults: "No more results.",
    youtubeQuota: (p) => `YouTube daily search quota exceeded. Try again in ${p.hours} hours.`,
    backupKeyNotice: "The keyless YouTube road failed; the saved backup key was used.",
    errorPrefix: "Search error:",
    previewNotice: "Click a row to play it right away, no need to wait for a download. The Download button saves it to your library.",
    pwaNotice: "Tap a row to open it in the visible YouTube player. The PWA does not download catalog tracks.",
    playTrack: (p) => `Play ${p.title}`,
    codecTitle: (p) => `Audio codec: ${p.codec} • container: ${p.ext} • sample rate: ${p.rate}`,
    badgeSpotify: "Spotify",
    badgeYoutube: "YouTube",
    badgePodcast: "Video",
    youtubeLink: "YouTube Link",
    dismissError: "Dismiss",
    downloadQuality: "Choose quality",
    audioOnly: "Audio only",
    videoQuality: (p) => `${p.height}p video`,
    defaultQualityTag: "Default",
  },
  download: {
    action: "Download",
    downloading: "Downloading...",
    queued: "Queued",
    downloadingPlay: "Downloading now, it starts playing when it lands.",
    matching: "Matching…",
    done: "Downloaded",
    failedPrefix: "Download error:",
    youtubeBlockHint: "YouTube thinks you are a bot. Turn your modem off, wait 1-2 minutes, then turn it back on. On mobile data, switch on airplane mode for 1-2 minutes, then switch it off.",
    opusUnavailableQuestion: "Opus is unavailable. Download this track as AAC?",
    opusFailedAacQuestion: "The Opus download failed. Retry this track as AAC?",
    useAac: "Use AAC",
    added: (p) => `"${p.title}" downloaded and added to your library.`,
    allAction: "Download all",
    allForPlaylist: (p) => `Download entire playlist: ${p.name}`,
    bulkQualityTitle: "Video quality",
    bulkQualityNote: "Applies to the whole list",
    bulkProgressLabel: "Playlist download in progress",
    bulkProgress: (p) => `${p.completed} / ${p.total}`,
    bulkProgressFailed: (p) => `${p.failed} failed`,
    bulkCurrent: (p) => `Downloading now: ${p.title}`,
    bulkDone: (p) => `${p.count} tracks downloaded.`,
    bulkDoneWithErrors: (p) => `${p.count} tracks downloaded, ${p.failed} failed.`,
    bulkStopped: (p) => `Download paused: ${p.completed} / ${p.total} tracks downloaded.`,
    bulkPausing: "Pausing download…",
    bulkResume: "Resume",
    bulkResumeHint: "Continue downloading the remaining tracks",
    bulkCancelled: (p) => `Cancelled: ${p.completed} tracks downloaded, the partial file was deleted.`,
    bulkStop: "Stop",
    bulkStopHint: "The current track finishes, the rest of the queue stops",
    bulkCancel: "Cancel the download",
    bulkCancelHint: "Cancel the queue including the current track",
    bulkCancelTitle: "Cancel the download?",
    bulkCancelMessage: "Finished tracks stay. The current track stops, its partial file is deleted, the queue is cancelled.",
    bulkCancelConfirm: "Yes, cancel it",
    bulkCancelKeep: "Keep going",
    nothingPending: "All Spotify tracks in this playlist are already downloaded.",
    iosConnecting: "Playing from the computer…",
    iosPlayNeedsComputer: "To play this track the computer must be on, in LAN mode and on the same network; or transfer it from the computer to this phone.",
    pwaResolving: "Opening the YouTube match…",
    pwaResolveFailed: "No playable YouTube match was found for this track.",
  },
  youtubeKey: {
    title: "YouTube backup key",
    intro: "The app works without a key; this key is only the backup, used if the keyless road ever stops working. The key is stored only on your device and never saved anywhere else.",
    howToShow: "How do I get one?",
    howToHide: "Hide the steps",
    steps: [
      "Go to console.cloud.google.com and create a new project.",
      "Open the APIs & Services > Library page.",
      "Search for “YouTube Data API v3” and enable it with Enable.",
      "Choose Create credentials > API key from APIs & Services > Credentials.",
      "In the dialog, give it a name (for example: Turkify). Do NOT tick “Authenticate API calls through a service account”; that option is for Vertex/Gemini and breaks the key for YouTube.",
      "Under API restrictions keep YouTube Data API v3 selected. Under Application restrictions pick None: the call is made by your own server, not the browser, so Websites would fail with 403 for a missing referrer.",
      "Press Create, copy the generated key, paste it into the box below and press Verify and save.",
    ],
    apiKeyLabel: "API key",
    apiKeyPlaceholder: "YouTube API key",
    verifyAndSave: "Verify and save",
    verifying: "Verifying…",
    verifiedSaved: "Key verified by YouTube and saved in this browser.",
    savedBadge: "Backup key is saved.",
    removeSaved: "Remove",
    verifyTitle: "Verification",
    stepFormat: "Format check",
    stepKey: "Does Google accept the key",
    statusPending: "pending",
    statusRunning: "running",
    statusOk: "passed",
    statusFail: "failed",
    verifyRequestFailed: (p) => `Verification request failed (${p.status}).`,
    invalidKey: "The API key looks wrong. It must be 39 characters starting with “AIza”; copy it from the Credentials page.",
    keyFailed: "YouTube rejected this key. Check for extra spaces and try again.",
  },
  youtubeLink: {
    invalidLink: "Paste a valid YouTube link.",
    fetchError: "The YouTube link could not be read.",
    inputLabel: "YouTube link",
    placeholder: "Paste a YouTube link",
    search: "Find",
    searching: "Finding…",
    hint: "A YouTube, YouTube Music or youtu.be link.",
    close: "Close",
    closePlayer: "Close the YouTube player",
  },
  youtubePlaylistImport: {
    title: "Import playlists from YouTube",
    intro:
      "Paste a public YouTube / YouTube Music playlist link, the name, cover and all tracks are saved to Turkify. No login needed, audio files are not downloaded automatically, download them per row later.",
    urlLabel: "Playlist link (must be public)",
    import: "Import playlist",
    importing: "Importing…",
    imported: (p) => `${p.count} tracks imported.` + (p.skipped > 0 ? ` ${p.skipped} entries skipped.` : ""),
    privateHint: "Private lists cannot be imported. Make the list public on YouTube, then paste the link.",
    updateNote: "Re-importing the same YouTube list updates it instead of duplicating.",
  },
  accessGate: {
    title: "Open Turkify",
    passwordLabel: "Password",
    open: "Open",
    checking: "Checking…",
    wrong: "Wrong password",
  },
  wrapped: {
    entryBadge: (p) => `${p.year} WRAPPED`,
    entryTitle: "Your year in sound is ready",
    entryAria: (p) => `Open your ${p.year} Wrapped`,
    storyAria: "Turkify Wrapped year in review",
    slideAria: (p) => `Card ${p.index}`,
    close: "Close Wrapped",
    previous: "Previous card",
    next: "Next card",
    mute: "Mute sound",
    unmute: "Unmute sound",
    saveStory: "Save as Story",
    saving: "Preparing…",
    saveError: "Could not create the image. Try again.",
    emptyTitle: (p) => `Play a few songs for your ${p.year} recap`,
    emptyBody: "Wrapped is built from the music played on this device. Start your first song and this space fills itself.",
    introEyebrow: (p) => `TURKIFY WRAPPED ${p.year}`,
    introKicker: "THE SOUND OF YOUR YEAR",
    minutes: "minutes",
    tracksLabel: "different songs",
    artistsLabel: "artists",
    ageTitle: "Your Listening Age",
    ageUnit: "years old",
    ageContext: (p) => p.age === null
      ? "There is not enough release-year data to estimate a listening age."
      : p.delta === null
      ? `Your average release year makes the library sound ${p.age} years old.`
      : p.delta === 0
        ? `Same age as last year; your taste is anchored at ${p.age}.`
        : p.delta > 0
          ? `You reached ${p.delta} years further back than last year.`
          : `You opened ${Math.abs(p.delta)} years newer than last year.`,
    topArtistTitle: "Your No. 1 Artist",
    foilLabel: (p) => `${p.year} WRAPPED · 1ST TOP ARTIST`,
    shareLabel: "listening share",
    playsLabel: "plays",
    minutesLabel: "minutes",
    personaTitle: "Your Music Identity",
    personaAge: "Listening Age",
    personaStatus: "Sound Status",
    personaPlace: "Listening Place",
    top3Title: "Your Top 3",
    top3Artist: "Top Artist",
    top3Song: "Top Song",
    top3Album: "Top Album",
    top3ArtistTag: "Artist",
    top3SongTag: "Song",
    top3AlbumTag: "Album",
    playsCount: (p) => `${p.count} ${p.count === 1 ? "play" : "plays"}`,
    minutesCount: (p) => `${p.count} ${p.count === 1 ? "minute" : "minutes"}`,
    daysCount: (p) => `≈ ${p.count} ${p.count === 1 ? "day" : "days"}`,
    summaryTitle: (p) => `Your ${p.year} Recap`,
    summaryArtists: "Top Artists",
    summarySongs: "Top Songs",
    summaryMinutes: "Minutes Listened",
    summaryGenre: "Top Genre",
    audioTwinTitle: "Your Audio Twin",
    audioTwinKicker: "REAL LISTENERS · NO SERVER",
    audioTwinShared: "Shared artists",
    audioTwinCity: (p) => `Where your tastes overlap: ${p.city}, ${p.country}`,
    audioTwinHours: (p) => `They mostly listen between ${p.start} – ${p.end}`,
    audioTwinYourPeak: (p) => `Your peak hour: ${p.hour}`,
    audioTwinGift: "A gift from your twin",
    audioTwinPlay: "Preview",
    audioTwinSource: "Real MusicBrainz · ListenBrainz · Spotify data",

    footer: (p) => `TURKIFY WRAPPED ${p.year}`,
    mixedGenre: "Mixed / Mix",
    status: {
      married: "Married",
      devoted: "Devoted",
      wanderer: "Wanderer",
    },
    places: {
      afterHours: "After midnight, when the city lights go quiet.",
      firstLight: "At first light, before anyone else wakes.",
      daylight: "In the middle of the day, headphones on.",
      evening: "In the slowing hours of the evening.",
    },
  },
  updates: {
    title: "Updates",
    description:
      "New versions show up here. An update changes only the app files; your music, playlists and settings stay as they are.",
    currentVersion: "Current version",
    check: "Check for update",
    checking: "Checking…",
    upToDate: "You're on the latest. Enjoy the music.",
    availableTitle: (p) => `New version ready: ${p.version}`,
    notesLabel: "Release notes",
    dateLabel: "Released",
    install: "Update",
    installing: "Installing…",
    downloadProgress: (p) => `Downloading… ${p.percent}%`,
    progressLabel: "Update progress",
    installDone: "Installation started. The app will reopen in a moment.",
    unsupportedTitle: "In-app updates aren't available on this platform.",
    unsupportedDescription:
      "Download the new version from the Releases page and install it. Your music and settings are kept.",
    openReleases: "Open the Releases page",
    checkFailed: "Could not check for updates:",
    installFailed: "Could not install the update:",
    noticeTitle: "Update available",
    noticeBody: (p) => `Turkify ${p.version} is out.`,
    noticeOpen: "Go to update",
    noticeDismiss: "Dismiss notification",
    close: "Close",
    manual: "Open the official Releases page and install the APK or IPA.",
    opening: "Opening…",
    manualInstall: "Download and install the APK from your browser to update.",
    browserOpened: "The download page opened in your browser. Download and install the APK to update.",
    permissionRequired: "Install permission is required to update Turkify.",
  },
  track: {
    unknownTitle: "Unknown song",
    unknownArtist: "Unknown artist",
  },
  weeklyPicks: {
    title: "Weekly picks",
    because: (p) => `Because you listened to ${joinNames(p.artists, p.artists.length > 2 ? ", and " : " and ")}`,
    refreshes: "Refreshes every Monday.",
    playAll: "Play all",
    loading: "Getting this week's picks…",
    fewListens: "Listen to a few more songs and your picks will show up here.",
    none: "No new songs to suggest this week.",
    failed: (p) => `Couldn't get your picks: ${p.reason}`,
    retry: "Try again",
  },
};

const AZ: Messages = {
  locale: {
    label: "Dil",
    turkish: "Türkcə",
    english: "İngiliscə",
    azerbaijani: "Azərbaycanca",
  },
  nav: {
    home: "Ana səhifə",
    search: "Axtar",
    library: "Kitabxanam",
    podcasts: "Videolar",
    liked: "Bəyəndiklərim",
    settings: "Parametrlər",
    mobileShort: {
      home: "Ana səhifə",
      search: "Axtar",
      library: "Kitabxanam",
      podcasts: "Video",
      liked: "Bəyənilənlər",
      settings: "Parametrlər",
    },
    mainNavLabel: "Əsas naviqasiya",
    mobileNavLabel: "Mobil naviqasiya",
    listsHeading: "Pleylistlərim",
    noLists: "Hələ pleylist yoxdur. Kitabxanada yaradın.",
  },
  home: {
    greeting: {
      morning: "Sabahınız xeyir",
      afternoon: "Günortanız xeyir",
      evening: "Axşamınız xeyir",
      night: "Gecəniz xeyir",
      neutral: "Xoş gəlmisiniz",
    },
    featured: "Ən çox dinlədikləriniz",
    allTracks: "Bütün mahnılar",
    allEmpty: "Mahnı yoxdur.",
    filterPlaceholder: "Bu siyahıda axtar…",
    filterEmpty: "Axtarışa uyğun mahnı yoxdur.",
    playTrack: (p) => `${p.title} mahnısını oxut`,
    coverAlt: (p) => `${p.album} albomunun üz qabığı`,
    openPlaylist: (p) => `${p.name} pleylistini aç`,
    playlistBadge: "Pleylist",
    playlistCoverAlt: (p) => `${p.name} pleylistinin üz qabığı`,
  },
  search: {
    title: "Axtar",
    discover: "Kəşf et",
    recentsTitle: "Son axtardıqların",
    inputLabel: "Mahnı və ya ifaçı axtarın",
    placeholder: "Mahnı və ya ifaçı yazın…",
    clearSearch: "Axtarışı təmizlə",
    clear: "Təmizlə",
    suggestionsLabel: "Axtarış təklifləri",
    recentSearchesLabel: "Son axtarışlar",
    localSource: "Yerli",
    podcastSource: "Videolar",
    musicSource: "Musiqi",
    modeLabel: "Axtarış növü",
    promptTitle: "Nə dinləmək istəyirsiniz?",
    resultsCount: (p) => `${p.count} nəticə`,
    hint: "Sevdiyiniz mahnını və ya ifaçını yazın, siyahıdan seçib dinləyin.",
    noResults: (p) => `“${p.query}” üçün nəticə yoxdur. Başqa mahnı və ya ifaçı sınayın.`,
    invalidResponse: "Axtarış serverindən yanlış cavab alındı. Yenidən sınayın.",
    failed: "Axtarış uğursuz oldu.",
    unknownError: "Naməlum xəta.",
  },
  discover: {
    fewListens: "Kəşf et dinlədiklərinizdən yaranır; bir neçə mahnı da dinləyin.",
    empty: "Hələ göstəriləcək bir şey yoxdur.",
    failed: (p) => (p.reason?.trim() ? `Kəşf et yüklənmədi (${p.reason.trim()}).` : "Kəşf et yüklənmədi."),
    partial: (p) => (p.reason?.trim() ? `Bəzi təkliflər yüklənmədi (${p.reason.trim()}).` : "Bəzi təkliflər yüklənmədi."),
    retry: "Yenidən cəhd et",
    retryMore: "Yenidən cəhd et",
  },
  podcasts: {
    title: "Videolar",
    subtitle: (p) => `${p.count} video • bəyənmələr bu cihazda saxlanılır`,
    likedTab: "Bəyəndiklərim",
    allTab: "Bütün videolar",
    empty: "Hələ endirilmiş video yoxdur. Axtarışda Videolar seçib endirin.",
    likedEmpty: "Hələ bəyəndiyiniz video yoxdur. Ürək işarəsinə toxunaraq əlavə edin.",
  },
  library: {
    title: "Kitabxanam",
    description:
      "Öz audio və video fayllarınızı bu cihaza əlavə edin.",
    chooseFile: "Fayl seçin",
    multiHint: "Audio və ya video; birdən çox fayl seçə bilərsiniz.",
    deviceTitle: (p) => `Cihazımdakı fayllar (${p.count})`,
    deviceEmpty: "Hələ fayl yoxdur. Yuxarıdan seçin, siyahı burada görünsün.",
    noFiles: "Hələ fayl yoxdur.",
    manageLabel: "Yerli faylların idarəsi",
    sessionRow: (p) => `${p.name} • yerli qeyd`,
    removeFile: (p) => `${p.title} faylını sil`,
    remove: "Sil",
    saveErrorUnreadable: "Kitabxana faylı oxuna bilmədi; dəyişikliklər yerdə saxlanıldı, sonra yenidən cəhd ediləcək.",
    saveErrorTooLarge: "Kitabxana qeydi server ölçü həddini aşdı; dəyişikliklər yerdə saxlanıldı, sonra yenidən cəhd ediləcək.",
    saveErrorCoverDropped: "Üz qabığı şəkli server həddini aşdığı üçün yadda saxlanılmadı.",
  },
  files: {
    untitled: "Adsız qeyd",
    localArtist: "Yerli fayl",
    localAlbum: "Cihazımdan",
    added: (p) => `${p.count} audio fayl əlavə olundu. Siyahı “Kitabxanam” bölməsindədir.`,
    saveFailed: (p) => `Saxlanılmayan fayllar: ${p.names}. Yenidən sınayın.`,
    removeFailed: (p) => `${p.title} silinmədi. Bəyənmələr və pleylistlər qorundu.`,
    unsupported: (p) => `Dəstəklənməyən fayl: ${p.names}. Yalnız audio və ya video fayl seçin.`,
  },
  liked: {
    title: "Bəyəndiklərim",
    subtitle: (p) => `${p.count} mahnı • bəyənmələr bu cihazda saxlanılır`,
    empty: "Hələ bəyəndiyiniz mahnı yoxdur. Ürək işarəsinə toxunaraq əlavə edin.",
  },
  settings: {
    title: "Parametrlər",
    languageTitle: "Dil",
    codecTitle: "Səs formatı",
    codecDescription: "Dinləmə və mahnı endirmələri burada seçdiyiniz audio kodekdən (Opus və ya AAC) istifadə edir. Videolar aşağıda seçilmiş keyfiyyətdə endirilir (masaüstündə Opus/WebM və ya MP4/AAC, mobildə avadanlıq uyğunluqlu MP4 H.264 + AAC).",
    opusLabel: "Opus + WebM",
    opusDescription: "Mahnılar və dəstəklənən masaüstü videoları üçün eyni fayl ölçüsündə adətən daha yüksək səs keyfiyyəti verir.",
    opusBadge: "Daha yüksək keyfiyyət",
    aacLabel: "AAC + MP4",
    aacDescription: "Apple cihazları üçün ən geniş uyğunluq.",
    aacBadge: "Ən geniş uyğunluq",
    codecSelected: "Seçilib",
    videoQualityTitle: "Susmaya görə video endirmə keyfiyyəti",
    codecChangeTitle: (p) => `Audio format ${p.codec} olaraq dəyişdirilsin?`,
    codecChangeMessage:
      "Yeni seçim dinləmə və gələcək endirmələr üçün dərhal tətbiq olunur. Mövcud mahnıları da yeni formatda yenidən endirə bilərsiniz.",
    manualUploadDialogNote: "Əl ilə yüklədiyiniz mahnılar heç vaxt dəyişdirilmir.",
    codecCancel: "Ləğv et",
    futureOnly: "Yalnız bundan sonrakılar",
    migrateExisting: "Mövcud mahnıları da çevir",
    migrationStarting: "Başladılır…",
    migrationTitle: "Mahnılar çevrilir",
    migrationProgress: (p) => `${p.completed} / ${p.total} mahnı tamamlandı`,
    migrationCurrent: (p) => `Hazırda: ${p.title}`,
    manualUploadNote: (p) =>
      p.count > 0
        ? `Əl ilə yüklənmiş ${p.count} mahnı dəyişdirilməyəcək.`
        : "Əl ilə yüklənmiş mahnılar bu prosesə daxil edilmir.",
    failedTracks: (p) => `${p.count} mahnını çevirmək mümkün olmadı`,
    retryFailed: "Uğursuz mahnıları yenidən sına",
    retrying: "Yenidən sınanır…",
    dismissFailed: "Bunları keç",
    dismissSummary: "Xülasəni bağla",
    migrationCompleted: "Çevirmə tamamlandı.",
    connectionsTitle: "Xidmət bağlantıları",
    connectionsDescription:
      "Saxlanmış YouTube API açarınız. Açar yalnız bu brauzerdə saxlanılır. Açarı silsəniz, YouTube axtarışı işləməyəcək və onu yenidən daxil etməli olacaqsınız; Google hesabınızdakı açar silinmir.",
    youtubeLabel: "YouTube",
    statusConnected: "Qoşulub",
    statusNotConnected: "Qoşulmayıb",
    removeKeys: "Sil",
    removeConfirmTitle: (p) => `${p.service} açarı silinsin?`,
    removeConfirmMessage:
      "Açar bu brauzerdən silinəcək və axtarış dayanacaq. Geri qaytarmaq üçün açarı yenidən daxil etməlisiniz.",
    removeConfirm: "Bəli, sil",
    removeCancel: "Ləğv et",
    devicesTitle: "Cihazlar",
    devicesDescription: "Cütləşdirdiyin Turkify cihazları. “Köçür” ilə bir cihazın musiqisini və ayarlarını bu cihaza çəkə bilərsən.",
    devicesEmpty: "Hələ başqa cihaz əlavə edilməyib.",
    devicesThisDevice: "Buradasınız",
    devicesOnline: "Açıq",
    devicesOffline: "Bağlı",
    devicesChecking: "Yoxlanılır",
    devicesRemove: "Sil",
    devicesAdd: "Cihaz əlavə et",
    devicesNamePlaceholder: "Salon PC",
    devicesUrlPlaceholder: "192.168.1.29:3400",
    devicesInvalidUrl: "Düzgün ünvan yazın, məsələn 192.168.1.29:3400",
    devicesOfflineHint: "Bağlı cihaza keçmək olmaz.",
    devicesTransfer: "Musiqini bura köçür",
    devicesTransferring: "Köçürülür",
    devicesTransferNoKey: "Köçürmək üçün cihazı qoşulma ünvanı ilə əlavə edin.",
    devicesTransferProgress: ({ copied, total }) => `${copied}/${total} mahnı köçürüldü`,
    devicesTransferDone: ({ copied }) => `${copied} mahnı bu cihazdadır.`,
    devicesTransferFailed: ({ count }) => `${count} mahnı köçürülə bilmədi.`,
    devicesTransferSettingsPulled: ({ history }) => `API ayarları və ${history} dinləmə tarixçəsi qeydi köçürüldü.`,
    devicesTransferSettingsMissing: "API ayarları və dinləmə tarixçəsi gəlmədi; digər cihaz hələ paylaşmayıb. O cihazda Turkify-ı açıb yenidən sınayın.",
    devicesTransferSettingsFailed: ({ error }) => `API ayarları və dinləmə tarixçəsi köçürülə bilmədi: ${error}`,
    devicesTransferCancel: "Dayandır",
    devicesTransferCleartextTitle: "Köçürmə şifrəsiz keçəcək",
    devicesTransferCleartextWarning:
      "Bu köçürmə şifrlənməmiş (http) bağlantıdan keçəcək. Ev Wi-Fi-da bu problemsizdir; kafe kimi ümumi şəbəkədə Tailscale işlədin, əks halda eyni şəbəkədəkilər qoşulma açarını görə bilər. Yenə də başladılırsın?",
    devicesUrlHint: "Digər kompyuterin yazdığı qoşulma ünvanını yapışdırın.",
    shareServerTitle: "Bu telefondan ver",
    shareServerDescription: "Açdığında bu telefon mənbəyə çevrilir: eyni Wi-Fi-dakı başqa bir Turkify cihazı onun musiqisini, bəyəndiklərini və pleylistlərini çəkə bilər. YouTube açarın, səs ayarların və dinləmə tarixçən də gedir; digər cihaz yalnız özündə boş olanları doldurur.",
    shareServerOn: "Paylaşım açıqdır",
    shareServerOff: "Paylaşım bağlıdır",
    shareServerStarting: "Açılır",
    shareServerEnable: "Paylaşımı aç",
    shareServerDisable: "Paylaşımı bağla",
    shareServerAddressLabel: "Digər cihaza yazılacaq ünvan",
    shareServerCopy: "Kopyala",
    shareServerCopied: "Kopyalandı",
    shareServerOfflineHint: "Wi-Fi-a qoşul; mobil internetdə paylaşım açılmır.",
    shareServerHint: "Bu ünvanı digər cihazın “Cihaz əlavə et” sahəsinə yapışdır. Ünvan qoşulma açarını daşıyır, yalnız etibar etdiyin cihazla paylaş.",
    shareServerBatteryHint: "Köçürmə gedərkən telefonu kilidləyə bilərsən; paylaşım bildirişi açıq qaldıqca davam edir.",
    shareServerFailed: "Paylaşım açıla bilmədi.",
    shareServerSettingsFailed: ({ error }) => `Açar və ayarlar paylaşıla bilmədi: ${error}`,
    pwaImportTitle: "Kompyuterdən idxal et",
    pwaImportDescription:
      "Mahnıları, qapaqları, bəyənmələri, siyahıları və API açarlarını kompyuterdəki Turkify-dan bu telefona köçürün.",
    pwaImportSteps:
      "Kompyuterdə Ayarlar → Cihazlar → iPhone-a köçür ilə faylı endirin, AirDrop və ya iCloud Drive ilə telefona göndərib Fayllar-da saxlayın. Sonra həmin faylı burada seçin.",
    pwaImportButton: "Köçürmə faylını seç",
    pwaImportWorking: ({ done, total }) => (total > 0 ? `${done}/${total} mahnı köçürülür…` : "Fayl oxunur…"),
    pwaImportDone: ({ added, updated, covers }) =>
      `${added} yeni mahnı əlavə edildi, ${updated} mahnı yeniləndi, ${covers} qapaq alındı.`,
    pwaImportLibrary: ({ likes, playlists }) => `${likes} bəyənmə və ${playlists} siyahı birləşdirildi.`,
    pwaImportSettings: "API açarları və ayarlar alındı; bu telefonda boş olanlar dolduruldu.",
    pwaImportSkipped: ({ count }) => `${count} mahnı faylda tapılmadığı üçün ötürüldü.`,
    pwaImportLibraryFailed: "Bəyənmələr və siyahılar saxlanıla bilmədi; brauzer yaddaşı dolu ola bilər.",
    pwaImportInvalid: "Bu fayl Turkify köçürmə faylı deyil və ya zədələnib.",
    pwaImportFailed: ({ error }) =>
      `İdxal dayandı: ${error}. Eyni faylı yenidən seçsəniz, qaldığı yerdən davam edəcək.`,
    shareServerBackgroundNote: "Mahnılarınız bu kompüterdəki Turkify serverindən gəlir. Heç bir pəncərə görmürsünüz; hər şey arxada işləyir.",
    shareServerStoppedNote: "Musiqi dayanır və tətbiq açılmır. Yenidən başlatmaq üçün Turkify qısayolunu işlədin.",
    serverCancel: "Ləğv et",
  },
  playlistView: {
    fallbackTitle: "Pleylist",
    notFound: "Pleylist tapılmadı. Kitabxanadan bir pleylist seçin.",
    trackCount: (p) => `${p.count} mahnı`,
    empty: "Bu pleylist boşdur. Mahnı sətrindəki + düyməsi ilə əlavə edin.",
    backToLibrary: "Kitabxanaya qayıt",
    playPlaylist: (p) => `${p.name} pleylistini oxut`,
    pausePlaylist: (p) => `${p.name} pleylistinə fasilə ver`,
    coverAlt: (p) => `${p.name} pleylistinin üz qabığı`,
    searchPlaceholder: "Pleylistdə mahnı axtarın…",
  },
  player: {
    regionLabel: "Pleyer",
    dismissError: "Xəta bildirişini bağla",
    resolving: "Mənbə hazırlanır…",
    emptyHint: "Oxutmaq üçün mahnı seçin",
    prevTrack: "Əvvəlki mahnı",
    noPrevTrack: "Əvvəlki mahnı yoxdur",
    noTrack: "Oxudulacaq mahnı yoxdur",
    play: "Oxut",
    pause: "Fasilə ver",
    selectFirst: "Əvvəlcə mahnı seçin",
    nextTrack: "Növbəti mahnı",
    noNextTrack: "Növbəti mahnı yoxdur",
    repeatOff: "Təkrarlama söndürülüb; pleylist təkrarını aktivləşdir",
    repeatContext: "Pleylist təkrarı aktivdir; bu mahnını təkrarla",
    repeatOne: "Bu mahnı təkrarlanır; təkrarlamanı söndür",
    shuffleOff: "Qarışıq oxutma söndürülüb; pleylisti qarışdır",
    shuffleOn: "Pleylist qarışıq oxudulur; ağıllı qarışdırmanı aktivləşdir",
    smartShuffle: "Ağıllı qarışdırma aktivdir; söndür",
    smartBadge: "Tövsiyə",
    trackMenu: "Mahnı seçimləri",
    showVideo: "Videonu göstər",
    hideVideo: "Videonu gizlət",
    seekLabel: "Mahnıdakı mövqe",
    mute: "Səsi söndür",
    unmute: "Səsi aç",
    volumeLabel: "Səs səviyyəsi",
  },
  nowPlaying: {
    openLabel: "Tam ekran pleyeri aç",
    closeLabel: "Pleyeri bağla",
    playlistKicker: "Pleylistdən oxunur",
    searchKicker: "Axtarışdan oxunur",
    genericKicker: "İndi oxunur",
    outputLabel: "Çıxış cihazı",
  },
  videoDock: {
    regionLabel: "Video",
    expand: "Böyüt",
    collapse: "Kiçilt",
    play: "Oxut",
    pause: "Fasilə ver",
    forward: "10 saniyə irəli",
    backward: "10 saniyə geri",
    fullscreen: "Tam ekran",
    exitFullscreen: "Tam ekrandan çıx",
    pip: "Kiçik pəncərə",
    exitPip: "Kiçik pəncərədən çıx",
  },
  trackList: {
    listLabel: "Mahnı siyahısı",
    coverAlt: (p) => `${p.album} albomunun üz qabığı`,
    badgeSpotify: "Spotify",
    badgeYoutube: "YouTube",
    badgePodcast: "Video",
    playTrack: (p) => `${p.title} mahnısını oxut`,
    unlikeTrack: (p) => `${p.title} mahnısını bəyənilənlərdən çıxar`,
    likeTrack: (p) => `${p.title} mahnısını bəyən`,
    unlikeTitle: "Bəyənməni ləğv et",
    likeTitle: "Bəyən",
    removeFromList: (p) => `${p.title} mahnısını pleylistdən çıxar`,
    removeFromListTitle: "Pleylistdən çıxar",
    removeFromLibrary: (p) => `${p.title} mahnısını kitabxanadan sil`,
    removeFromLibraryTitle: "Kitabxanadan sil",
    removeConfirmTitle: (p) => `"${p.title}" silinsin?`,
    removeConfirmMessage: "Mahnı kitabxanadan çıxarılır; endirilmiş səs faylı da diskdən silinir. Bu əməliyyat geri qaytarılmır.",
    removeConfirmAction: "Sil",
    removeConfirmCancel: "Ləğv et",
    addToList: (p) => `${p.title} mahnısını pleylistə əlavə et`,
    addToListTitle: "Pleylistə əlavə et",
    createFirst: "Əvvəlcə Kitabxanada pleylist yaradın.",
    whichList: "Hansı pleylistə əlavə edilsin?",
    chooseList: "Pleylist seçin…",
    closePicker: "Bağla",
  },
  playlistPanel: {
    newPlaylist: "Yeni pleylist yarat",
    menuTitle: "Yeni pleylist yarat",
    coverLabel: "Pleylist üz qabığı",
    coverChoose: "Şəkil seç",
    coverTooLarge: "Şəkil 2 MB-dan böyük olduğu üçün pleylist üz qabığı olmadan yaradıldı.",
    nameLabel: "Pleylistin adı",
    namePlaceholder: "Məsələn, Səhər qaçışı",
    cancel: "Ləğv et",
    create: "Yarat",
    listTitle: (p) => `Pleylistlərim (${p.count})`,
    emptyLists: "Hələ pleylist yaratmamısınız. Yuxarıdakı formadan istifadə edin.",
    trackCount: (p) => `${p.count} mahnı`,
    confirmDelete: "Silinsin?",
    confirmYes: "Bəli",
    confirmCancel: "Ləğv et",
    deleteList: (p) => `${p.name} pleylistini sil`,
    deleteListTitle: "Pleylisti sil",
    addSongs: "Mahnı əlavə et",
    addSongsSearch: "Mahnı axtarın…",
    addSongsAdd: (p) => `Əlavə et (${p.count})`,
    addSongsEmpty: "Bu axtarışa uyğun mahnı yoxdur.",
    showMore: (p) => `Daha çox göstər (${p.count})`,
    addedBulk: (p) => `“${p.name}” pleylistinə ${p.count} mahnı əlavə olundu.`,
    editList: "Pleylisti redaktə et",
    editMenuTitle: "Pleylisti redaktə et",
    save: "Yadda saxla",
    removeCover: "Şəkli sil",
    updated: (p) => `“${p.name}” yeniləndi.`,
  },
  playerErrors: {
    corruptFile: "Bu audio faylı oxutmaq mümkün olmadı. Fayl zədələnmiş və ya dəstəklənməyən formatda ola bilər.",
    streamFailed: "Bu mahnını hazırda axınla oxutmaq mümkün olmadı. Bir az sonra yenidən sınayın.",
    noAudio: "Bu qeyd üçün oxudula bilən audio tapılmadı.",
    missingSource: "Bu fayl üçün audio mənbə tapılmadı. Faylı yenidən seçin.",
    blocked: "Brauzer oxutmanı blokladı. Yenidən sınayın.",
    startFailed: "Oxutmanı başlatmaq mümkün olmadı. Yenidən sınayın.",
  },
  playlists: {
    emptyName: "Pleylistin adı boş ola bilməz.",
    duplicateName: "Bu adda pleylist artıq mövcuddur.",
    created: (p) => `“${p.name}” yaradıldı.`,
    notFound: "Pleylist tapılmadı.",
    alreadyInList: "Bu mahnı artıq pleylistdədir.",
    addedToList: (p) => `“${p.name}” pleylistinə əlavə olundu.`,
    removedFromList: (p) => `“${p.name}” pleylistindən çıxarıldı.`,
  },
  remix: {
    buttonLabel: "Remiks parametrləri",
    title: "Remiks",
    presetNormal: "Normal",
    presetSlowed: "Slowed + Reverb",
    presetSpedUp: "Sped Up",
    speedLabel: "Sürət",
    reverbLabel: "Reverb",
    bassLabel: "Bas gücləndirməsi",
    reset: "Sıfırla",
    saveTrackDefault: "Standart et",
    trackDefaultSaved: "Bu mahnı üçün saxlanıldı.",
    trackDefaultFailed: "Parametri saxlamaq mümkün olmadı. Yenidən sınayın.",
    levelerLabel: "Səs səviyyəsini düzəltmə",
    levelerHint: "Mahnılar arasında və mahnı daxilində səsin birdən çox yüksəlməsinin və ya azalmasının qarşısını alır.",
    levelerUnavailable: "Bu cihaz səs səviyyəsini düzəltməni işlədə bilmir.",
    speedValue: (p) => `${p.value}x`,
    percentValue: (p) => `%${p.value}`,
  },
  queuePanel: {
    title: "Növbə",
    collapse: "Növbəni yığ",
    expand: "Növbəni aç",
    upcoming: (p) => (p.count === 0 ? "Növbənin son mahnısı" : `${p.count} mahnı növbədə`),
  },
  remixExport: {
    buttonLabel: "Remiksi endir",
    hint: "Cari parametrlərlə WAV formatında saxlanılır.",
    rendering: "Hazırlanır...",
    saving: "Saxlanılır...",
    saved: (p) => `Saxlanıldı: ${p.name}`,
    folderLabel: "Endirmə qovluğu",
    folderDefaultHint: "standart",
    folderChange: "Dəyişdir",
    folderPlaceholder: "/Users/you/Downloads",
    folderSave: "Yadda saxla",
    folderCancel: "Ləğv et",
    errorPrefix: "Xəta:",
    serverError: (p) => `Server ${p.status} qaytardı.`,
    serverUnreachable: "Serverə çatmaq olmur.",
    noSource: "Bu mahnının audio mənbəyi yoxdur.",
    fetchFailed: "Audio faylı almaq mümkün olmadı.",
    saveIncomplete: (p) => `Fayl natamam yazıldı (${p.bytes}/${p.total} bayt), yenidən sınayın.`,
    convertFailed: (p) => `${p.format} yaradıla bilmədi, yenidən sınayın.`,
    nothingToSave: "Saxlanacaq audio yaradılmadı.",
    saveInterrupted: "Fayl tamamlana bilmədi, yenidən sınayın.",
    serverFinishedEarly: "Server tez bitirdi, yenidən sınayın.",
  },
  eq: {
    buttonLabel: "Ekvalayzer parametrləri",
    title: "Ekvalayzer",
    description:
      "Zolağı aşağı çəkmək həmin tezliyi zəiflədir, yuxarı çəkmək isə gücləndirir. Parametr cihazda saxlanılır və bütün mahnılara tətbiq olunur.",
    reset: "Sıfırla",
    flat: "Düz",
    presetFlat: "Düz",
    presetBassBoost: "Bass Boost",
    presetVocal: "Vokal",
    presetPastelGhost: "Pastel Ghost",
    presetTreble: "Yüksək tezliklər",
    presetsLabel: "Hazır profillər",
    activeBands: (p) => `${p.count} zolaq`,
    bandLabel: (p) => `${p.frequency} Hz zolağı`,
    valueDb: (p) => `${p.value} dB`,
  },
  externalSearch: {
    loading: "Axtarılır...",
    loadingMore: "Daha çox nəticə yüklənir...",
    noMoreResults: "Başqa nəticə yoxdur.",
    youtubeQuota: (p) => `YouTube-un gündəlik axtarış limiti bitib. ${p.hours} saat sonra yenidən sınayın.`,
    backupKeyNotice: "Açarsız YouTube yolu işləmədi; saxlanılan ehtiyat açar istifadə edildi.",
    errorPrefix: "Axtarış xətası:",
    previewNotice: "Sətrə kliklədikdə mahnı dərhal oxudulur; endirməni gözləməyə ehtiyac yoxdur. Endir düyməsi mahnını kitabxananızda saxlayır.",
    pwaNotice: "Sətrə toxunduqda mahnı görünən YouTube pleyerində açılır. PWA kataloq mahnılarını endirmir.",
    playTrack: (p) => `${p.title} mahnısını oxut`,
    codecTitle: (p) => `Audio kodek: ${p.codec} • konteyner: ${p.ext} • diskretləşdirmə tezliyi: ${p.rate}`,
    badgeSpotify: "Spotify",
    badgeYoutube: "YouTube",
    badgePodcast: "Video",
    youtubeLink: "YouTube Link",
    dismissError: "Bağla",
    downloadQuality: "Keyfiyyət seç",
    audioOnly: "Yalnız səs",
    videoQuality: (p) => `${p.height}p video`,
    defaultQualityTag: "Standart",
  },
  download: {
    action: "Endir",
    downloading: "Endirilir...",
    queued: "Növbədə",
    downloadingPlay: "İndi endirilir, düşəndə çalmağa başlayacaq.",
    matching: "Uyğun nəticə tapılır…",
    done: "Endirildi",
    failedPrefix: "Endirmə xətası:",
    youtubeBlockHint: "YouTube sizi bot hesab etdi. Modeminizi söndürün, 1-2 dəqiqə gözləyin, sonra yenidən yandırın. Mobil internetə qoşulmusunuzsa, 1-2 dəqiqəlik təyyarə rejimini açıb sonra bağlayın.",
    opusUnavailableQuestion: "Opus mövcud deyil. Bu mahnı AAC formatında endirilsin?",
    opusFailedAacQuestion: "Opus formatında endirmək alınmadı. Mahnı AAC formatında yenidən endirilsin?",
    useAac: "AAC istifadə et",
    added: (p) => `“${p.title}” endirildi və Kitabxananıza əlavə olundu.`,
    allAction: "Hamısını endir",
    allForPlaylist: (p) => `Bütün pleylisti endir: ${p.name}`,
    bulkQualityTitle: "Video keyfiyyəti",
    bulkQualityNote: "Bütün siyahıya tətbiq olunacaq",
    bulkProgressLabel: "Pleylist endirilir",
    bulkProgress: (p) => `${p.completed} / ${p.total}`,
    bulkProgressFailed: (p) => `${p.failed} uğursuz`,
    bulkCurrent: (p) => `Hazırda endirilir: ${p.title}`,
    bulkDone: (p) => `${p.count} mahnı endirildi.`,
    bulkDoneWithErrors: (p) => `${p.count} mahnı endirildi, ${p.failed} mahnını endirmək mümkün olmadı.`,
    bulkStopped: (p) => `Endirməyə fasilə verildi: ${p.completed} / ${p.total} mahnı endirilib.`,
    bulkPausing: "Endirməyə fasilə verilir…",
    bulkResume: "Davam et",
    bulkResumeHint: "Qalan mahnıları endirməyə davam et",
    bulkCancelled: (p) => `Ləğv edildi: ${p.completed} mahnı endirildi, yarımçıq fayl silindi.`,
    bulkStop: "Dayandır",
    bulkStopHint: "Cari mahnı tamamlanır, növbədəkilər başlamır",
    bulkCancel: "Endirməni ləğv et",
    bulkCancelHint: "Cari mahnı daxil olmaqla növbəni ləğv et",
    bulkCancelTitle: "Endirmə ləğv edilsin?",
    bulkCancelMessage: "Tamamlanan mahnılar qalır. Cari mahnı dayandırılır, yarımçıq fayl silinir və növbə ləğv olunur.",
    bulkCancelConfirm: "Bəli, ləğv et",
    bulkCancelKeep: "Davam et",
    nothingPending: "Bu pleylistdəki bütün Spotify mahnıları artıq endirilib.",
    iosConnecting: "Kompüterdən çalınır…",
    iosPlayNeedsComputer: "Çalmaq üçün kompüter açık, LAN rejimində və eyni şəbəkədə olmalıdır; yoxsa bu mahnını kompüterdən telefona köçür.",
    pwaResolving: "YouTube uyğunluğu açılır…",
    pwaResolveFailed: "Bu mahnı üçün oxudula bilən YouTube uyğunluğu tapılmadı.",
  },
  youtubeKey: {
    title: "YouTube ehtiyat açarı",
    intro: "Tətbiq açarsız işləyir; bu açar yalnız açarsız yol bir gün işləməzsə istifadə olunan ehtiyatdır. Açar yalnız cihazınızda saxlanılır və başqa yerə yazılmır.",
    howToShow: "Necə alınır?",
    howToHide: "Təlimatı gizlət",
    steps: [
      "console.cloud.google.com ünvanına keçin və yeni layihə yaradın.",
      "APIs & Services > Library səhifəsini açın.",
      "“YouTube Data API v3” axtarın və Enable düyməsi ilə aktivləşdirin.",
      "APIs & Services > Credentials bölməsində Create credentials > API key seçin.",
      "Açılan pəncərədə ad yazın (məsələn, Turkify). “Authenticate API calls through a service account” xanasını İŞARƏLƏMƏYİN; bu seçim Vertex/Gemini üçündür və YouTube açarının işləməsinə mane olur.",
      "API restrictions bölməsində YouTube Data API v3 seçilmiş qalsın. Application restrictions bölməsində None seçin: sorğunu brauzer deyil, öz serveriniz göndərir; Websites seçilsə, referrer olmadığı üçün 403 xətası yaranar.",
      "Create düyməsini basın, yaradılmış açarı kopyalayın, aşağıdakı xanaya yapışdırın və Yoxla və yadda saxla düyməsini basın.",
    ],
    apiKeyLabel: "API açarı",
    apiKeyPlaceholder: "YouTube API açarı",
    verifyAndSave: "Yoxla və yadda saxla",
    verifying: "Yoxlanılır…",
    verifiedSaved: "Açar YouTube tərəfindən yoxlanıldı və bu brauzerdə saxlanıldı.",
    savedBadge: "Ehtiyat açar saxlanıldı.",
    removeSaved: "Sil",
    verifyTitle: "Yoxlama",
    stepFormat: "Format yoxlaması",
    stepKey: "Google açarı qəbul edirmi",
    statusPending: "gözləyir",
    statusRunning: "davam edir",
    statusOk: "uğurlu",
    statusFail: "uğursuz",
    verifyRequestFailed: (p) => `Yoxlama sorğusu uğursuz oldu (${p.status}).`,
    invalidKey: "API açarı səhv görünür. “AIza” ilə başlayan 39 simvoldan ibarət olmalıdır; Credentials səhifəsindən kopyalayın.",
    keyFailed: "YouTube bu açarı qəbul etmədi. Artıq boşluqları yoxlayıb yenidən sınayın.",
  },
  youtubeLink: {
    invalidLink: "Etibarlı YouTube keçidi yapışdırın.",
    fetchError: "YouTube keçidini oxumaq mümkün olmadı.",
    inputLabel: "YouTube keçidi",
    placeholder: "YouTube keçidini yapışdırın",
    search: "Tap",
    searching: "Axtarılır…",
    hint: "YouTube, YouTube Music və ya youtu.be keçidi.",
    close: "Bağla",
    closePlayer: "YouTube pleyerini bağla",
  },
  youtubePlaylistImport: {
    title: "YouTube-dan pleylist idxal et",
    intro:
      "Hamı üçün açıq YouTube və ya YouTube Music pleylist keçidini yapışdırın; pleylistin adı, üz qabığı və bütün mahnıları Turkify-da saxlanılacaq. Hesaba daxil olmaq lazım deyil. Audio fayllar avtomatik endirilmir, onları daha sonra ayrı-ayrılıqda endirə bilərsiniz.",
    urlLabel: "Pleylist keçidi (hamı üçün açıq olmalıdır)",
    import: "Pleylisti idxal et",
    importing: "İdxal olunur…",
    imported: (p) => `${p.count} mahnı idxal olundu.` + (p.skipped > 0 ? ` ${p.skipped} qeyd ötürüldü.` : ""),
    privateHint: "Məxfi pleylisti idxal etmək mümkün deyil. YouTube-da pleylisti hamı üçün açıq edin və keçidi yenidən yapışdırın.",
    updateNote: "Eyni YouTube pleylistini yenidən idxal etdikdə surət yaradılmır, mövcud pleylist yenilənir.",
  },
  accessGate: {
    title: "Turkify-ı aç",
    passwordLabel: "Şifrə",
    open: "Aç",
    checking: "Yoxlanılır…",
    wrong: "Şifrə yanlışdır",
  },
  wrapped: {
    entryBadge: (p) => `${p.year} WRAPPED`,
    entryTitle: "İllik xülasən hazırdır",
    entryAria: (p) => `${p.year} Wrapped illik xülasəsini aç`,
    storyAria: "Turkify Wrapped illik xülasəsi",
    slideAria: (p) => `${p.index}-ci kart`,
    close: "Wrapped-ı bağla",
    previous: "Əvvəlki kart",
    next: "Növbəti kart",
    mute: "Səsi bağla",
    unmute: "Səsi aç",
    saveStory: "Hekayə kimi saxla",
    saving: "Hazırlanır…",
    saveError: "Şəkil yaradıla bilmədi. Yenidən cəhd et.",
    emptyTitle: (p) => `${p.year} xülasən üçün bir neçə mahnı dinlə`,
    emptyBody: "Wrapped bu cihazda dinlədiyin mahnılardan yaranır. İlk mahnını açanda burası dolmağa başlayar.",
    introEyebrow: (p) => `TURKIFY WRAPPED ${p.year}`,
    introKicker: "İLİN SƏSİ",
    minutes: "dəqiqə",
    tracksLabel: "fərqli mahnı",
    artistsLabel: "ifaçı",
    ageTitle: "Dinləmə Yaşın",
    ageUnit: "yaşında",
    ageContext: (p) => p.age === null
      ? "Dinləmə yaşını hesablamaq üçün kifayət qədər buraxılış ili məlumatı yoxdur."
      : p.delta === null
      ? `Orta buraxılış ili kitabxananı ${p.age} yaşında bir dinləyici kimi göstərir.`
      : p.delta === 0
        ? `Keçən illə eyni yaşdasan; zövqün ${p.age} yaşında sabitlənib.`
        : p.delta > 0
          ? `Keçən ilə nisbətən ${p.delta} yaş daha köhnəyə uzandın.`
          : `Keçən ilə nisbətən ${Math.abs(p.delta)} yaş daha yeniyə açıldın.`,
    topArtistTitle: "1 Nömrəli İfaçın",
    foilLabel: (p) => `${p.year} WRAPPED · 1ST TOP ARTIST`,
    shareLabel: "dinləmə payı",
    playsLabel: "çalma",
    minutesLabel: "dəqiqə",
    personaTitle: "Musiqi Kimliyin",
    personaAge: "Dinləmə Yaşı",
    personaStatus: "Musiqi Vəziyyəti",
    personaPlace: "Dinləmə Məkanı",
    top3Title: "Zirvədəki 3-lük",
    top3Artist: "Ən Çox Dinlənən İfaçı",
    top3Song: "Ən Çox Dinlənən Mahnı",
    top3Album: "Ən Çox Dinlənən Albom",
    top3ArtistTag: "İfaçı",
    top3SongTag: "Mahnı",
    top3AlbumTag: "Albom",
    playsCount: (p) => `${p.count} dəfə çalındı`,
    minutesCount: (p) => `${p.count} dəqiqə`,
    daysCount: (p) => `≈ ${p.count} gün`,
    summaryTitle: (p) => `${p.year} Xülasən`,
    summaryArtists: "Ən Çox Dinlənən İfaçılar",
    summarySongs: "Ən Çox Dinlənən Mahnılar",
    summaryMinutes: "Dinlənən Dəqiqə",
    summaryGenre: "Ən Çox Dinlənən Janr",
    audioTwinTitle: "Musiqi İkizin",
    audioTwinKicker: "REAL DİNLƏYİCİLƏR · SERVERSİZ",
    audioTwinShared: "Ortaq ifaçılar",
    audioTwinCity: (p) => `Musiqi zövqünüzün kəsişdiyi yer: ${p.city}, ${p.country}`,
    audioTwinHours: (p) => `Ən çox ${p.start} – ${p.end} arası dinləyir`,
    audioTwinYourPeak: (p) => `Sənin zirvə saatın: ${p.hour}`,
    audioTwinGift: "İkizindən hədiyyə mahnı",
    audioTwinPlay: "Önizlə",
    audioTwinSource: "MusicBrainz · ListenBrainz · Spotify real məlumatları",

    footer: (p) => `TURKIFY WRAPPED ${p.year}`,
    mixedGenre: "Qarışıq / Mix",
    status: {
      married: "Evli",
      devoted: "Sadiq",
      wanderer: "Səyyah",
    },
    places: {
      afterHours: "Gecə yarısından sonra, şəhərin işıqları sönərkən.",
      firstLight: "Gün doğarkən, hələ heç kim oyanmamışken.",
      daylight: "Günün ortasında, qulaqlıqlar açıqken.",
      evening: "Axşamüstü, günün yavaşladığı saatlarda.",
    },
  },
  updates: {
    title: "Yeniləmələr",
    description:
      "Yeni versiya burada görünür. Yeniləmə yalnız tətbiq fayllarını dəyişir; musiqilər, siyahılar və parametrlər olduğu kimi qalır.",
    currentVersion: "Cari versiya",
    check: "Yeniləməni yoxla",
    checking: "Yoxlanılır…",
    upToDate: "Versiyanız günceldir. Musiqinin dadını çıxarın.",
    availableTitle: (p) => `Yeni versiya hazırdır: ${p.version}`,
    notesLabel: "Versiya qeydləri",
    dateLabel: "Buraxılıb",
    install: "Yenilə",
    installing: "Quraşdırılır…",
    downloadProgress: (p) => `Endirilir… %${p.percent}`,
    progressLabel: "Yeniləmə gedişatı",
    installDone: "Quraşdırma başladı. Tətbiq bir azdan yenidən açılacaq.",
    unsupportedTitle: "Bu platformada tətbiq daxili yeniləmə yoxdur.",
    unsupportedDescription:
      "Yeni versiyanı Releases səhifəsindən endirib quraşdıra bilərsən. Musiqilərin və parametrlərin qorunur.",
    openReleases: "Releases səhifəsini aç",
    checkFailed: "Yeniləmə yoxlanıla bilmədi:",
    installFailed: "Yeniləmə quraşdırıla bilmədi:",
    noticeTitle: "Yeniləmə var",
    noticeBody: (p) => `Turkify ${p.version} çıxdı.`,
    noticeOpen: "Yeniləməyə get",
    noticeDismiss: "Bildirişi bağla",
    close: "Bağla",
    manual: "Rəsmi Releases səhifəsini açıb APK və ya IPA faylını quraşdır.",
    opening: "Açılır…",
    manualInstall: "APK-nı brauzerdən endirib quraşdıraraq yenilə.",
    browserOpened: "Yükləmə səhifəsi brauzerdə açıldı. APK-nı endirib quraşdıraraq yenilə.",
    permissionRequired: "Yeniləməni quraşdırmaq üçün tətbiq yükləmə icazəsi lazımdır.",
  },
  track: {
    unknownTitle: "Naməlum mahnı",
    unknownArtist: "Naməlum ifaçı",
  },
  weeklyPicks: {
    title: "Həftənin təklifləri",
    because: (p) => `${joinNames(p.artists, " və ")} dinlədiyin üçün`,
    refreshes: "Hər bazar ertəsi yenilənir.",
    playAll: "Hamısını oxut",
    loading: "Bu həftənin təklifləri hazırlanır…",
    fewListens: "Bir neçə mahnı da dinlə, təkliflərin burada görünsün.",
    none: "Bu həftə təklif ediləcək yeni mahnı tapılmadı.",
    failed: (p) => `Təkliflər alınmadı: ${p.reason}`,
    retry: "Yenidən cəhd et",
  },
};

function joinNames(names: string[], last: string): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")}${last}${names[names.length - 1]}`;
}

export const MESSAGES: Record<Locale, Messages> = { tr: TR, en: EN, az: AZ };

export type GreetingPeriod = "morning" | "afternoon" | "evening" | "night";

/** Picks the greeting period from the device local time (single source of truth). */
export function getGreetingPeriod(hour: number): GreetingPeriod {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18) return "evening";
  return "night";
}

/** Returns that language's greeting for the given hour. */
export function getTimeBasedGreeting(messages: Messages, hour: number): string {
  return messages.home.greeting[getGreetingPeriod(hour)];
}

const __turkifyI18nExtra: any = {"tr": {"settings": {"codecStorageError": "Ses formatı kaydedilemedi. Tarayıcı depolaması dolu veya engelli.", "devicesSaveFailed": "Cihaz kaydedilemedi. Sunucudaki liste değişmedi.", "devicesSaveFailedWithReason": ({ reason }) => `Cihaz kaydedilemedi: ${reason}`, "devicesLoadFailed": "Cihaz listesi okunamadı.", "wrappedMetaTitle": "iTunes zenginleştirmesi", "wrappedMetaDescription": "Wrapped için sanatçı ve şarkı adları Apple iTunes aramasına gönderilebilir.", "wrappedMetaToggle": "iTunes zenginleştirmesini kullan", "wrappedMetaOn": "Açık", "wrappedMetaOff": "Kapalı", "dataDeleteTitle": "Tehlikeli bölge", "dataDeleteDescription": "Bu cihazdaki Turkify verileri ve eşleşmeler kalıcı olarak silinir.", "dataDeleteOpen": "Verileri sil", "dataDeleteDialogTitle": "Veriler silinsin mi?", "dataDeleteConfirmTitle": "Son onay", "dataDeleteOrangeMessage": "Beğeniler, listeler, indirilenler ve ayarlar bu cihazdan silinecek.", "dataDeleteRedMessage": "Bu işlem geri alınamaz. Silmeyi onaylıyor musun?", "dataDeleteCancel": "Vazgeç", "dataDeleteContinue": "Devam et", "dataDeleteConfirm": "Onayla", "dataDeleteDeleting": "Siliniyor…", "dataDeleteFailed": ({ error }) => `Veriler silinemedi: ${error}`, "manualUploadNote": (p) => (p.count > 0
        ? `${p.count} elle yüklenen şarkı değişmeden kalacak.`
        : 'Elle yüklenen şarkılar bu işlemin dışında kalır.'), "devicesTransferProgress": ({ copied, total }) => `${copied}/${total} şarkı alındı`, "devicesTransferDone": ({ copied }) => `${copied} şarkı bu cihaza alındı.`, "devicesTransferFailed": ({ count }) => `${count} şarkı alınamadı.`, "transferExportSummary": ({ tracks, covers, size }) => `${tracks} şarkı, ${covers} kapak · yaklaşık ${size}`, "transferExportSkipped": ({ count }) => `${count} şarkı 200 MB'tan büyük olduğu için eklenmeyecek.`}, "wrapped": {"metaNoticeTitle": "iTunes zenginleştirmesi açık", "metaNoticeBody": "Wrapped’i zenginleştirmek için sanatçı ve şarkı adları iTunes’a gönderilebilir. Bunu Ayarlar’dan kapatabilirsin.", "metaNoticeDismiss": "Anladım"}, "remixExport": {"unsupportedAudio": "Bu tarayıcı ses işlemeyi desteklemiyor.", "wavTooLarge": "Remix süresi 4GB WAV boyut limitini aşıyor.", "exportFailed": "Dışa aktarma başarısız oldu.", "saveFailed": "Dosya kaydedilemedi.", "fileTooLarge": "Dosya çok büyük.", "uploadNotFound": "Yüklenecek dosya bulunamadı."}, "updates": {"title": "Güncellemeler", "description": "Turkify’ın yeni sürümünü denetle.", "currentVersion": "Geçerli sürüm", "check": "Güncellemeleri denetle", "checking": "Denetleniyor…", "upToDate": "Güncelsin", "availableTitle": ({ version }) => `Turkify ${version} hazır`, "notesLabel": "Sürüm notları", "dateLabel": "Yayın tarihi", "install": "İndir ve kur", "installing": "İndiriliyor…", "downloadProgress": ({ percent }) => `%${percent}`, "progressLabel": "İndirme durumu", "installDone": "Güncelleme kuruldu", "unsupportedTitle": "Bu sürümde güncelleme yok", "unsupportedDescription": "Bu derleme güncellemeleri desteklemiyor.", "openReleases": "Releases sayfasını aç", "checkFailed": "Güncelleme denetlenemedi:", "installFailed": "Güncelleme kurulamadı:", "noticeTitle": "Yeni sürüm var", "noticeBody": ({ version }) => `Turkify ${version} çıktı.`, "noticeOpen": "Güncellemeye git", "noticeDismiss": "Bildirimi kapat", "close": "Kapat", "manual": "IPA iOS’ta otomatik kurulamaz. Resmî Releases sayfasını açıp SideStore/AltStore veya imzalı IPA ile kur.", "opening": "Açılıyor…"}}, "en": {"settings": {"codecStorageError": "Could not save the audio format. Browser storage is full or blocked.", "devicesSaveFailed": "The device could not be saved. The list on the server is unchanged.", "devicesSaveFailedWithReason": ({ reason }) => `The device could not be saved: ${reason}`, "devicesLoadFailed": "The device list could not be read.", "wrappedMetaTitle": "iTunes enrichment", "wrappedMetaDescription": "Artist and song names may be sent to Apple iTunes to enrich Wrapped.", "wrappedMetaToggle": "Use iTunes enrichment", "wrappedMetaOn": "On", "wrappedMetaOff": "Off", "dataDeleteTitle": "Danger zone", "dataDeleteDescription": "Permanently delete Turkify data and pairings from this device.", "dataDeleteOpen": "Delete data", "dataDeleteDialogTitle": "Delete your data?", "dataDeleteConfirmTitle": "Final confirmation", "dataDeleteOrangeMessage": "Likes, playlists, downloads and settings will be removed from this device.", "dataDeleteRedMessage": "This cannot be undone. Do you confirm?", "dataDeleteCancel": "Cancel", "dataDeleteContinue": "Continue", "dataDeleteConfirm": "Confirm", "dataDeleteDeleting": "Deleting…", "dataDeleteFailed": ({ error }) => `Could not delete data: ${error}`, "manualUploadNote": (p) => (p.count > 0
        ? `${countText('en', p.count, 'manually uploaded song', 'manually uploaded songs')} will remain unchanged.`
        : 'Manually uploaded songs are excluded from this process.'), "devicesTransferProgress": ({ copied, total }) => `${copied}/${total} ${total === 1 ? 'track' : 'tracks'} copied`, "devicesTransferDone": ({ copied }) => `${countText('en', copied, 'track is', 'tracks are')} now on this device.`, "devicesTransferFailed": ({ count }) => `${countText('en', count, 'track', 'tracks')} could not be copied.`, "transferExportSummary": ({ tracks, covers, size }) => `${countText('en', tracks, 'song', 'songs')}, ${countText('en', covers, 'cover', 'covers')} · about ${size}`, "transferExportSkipped": ({ count }) => `${countText('en', count, 'song is', 'songs are')} larger than 200 MB and will be left out.`}, "wrapped": {"metaNoticeTitle": "iTunes enrichment is on", "metaNoticeBody": "Artist and song names may be sent to iTunes to enrich Wrapped. You can turn this off in Settings.", "metaNoticeDismiss": "Got it", "ageContext": (p) => (p.age === null
        ? 'There is not enough release-year data to estimate a listening age.'
        : p.delta === null
          ? `Your average release year makes the library sound ${p.age} years old.`
          : p.delta === 0
            ? `Same age as last year; your taste is anchored at ${p.age}.`
            : p.delta > 0
              ? `You reached ${countText('en', p.delta, 'year', 'years')} further back than last year.`
              : `You opened ${countText('en', Math.abs(p.delta), 'year', 'years')} newer than last year.`)}, "remixExport": {"unsupportedAudio": "This browser does not support audio processing.", "wavTooLarge": "The remix exceeds the 4GB WAV size limit.", "exportFailed": "Export failed.", "saveFailed": "The file could not be saved.", "fileTooLarge": "The file is too large.", "uploadNotFound": "The upload was not found."}, "externalSearch": {"youtubeQuota": (p) => `YouTube daily search quota exceeded. Try again in ${countText('en', p.hours, 'hour', 'hours')}.`}, "playlistPanel": {"addedBulk": (p) => `${countText('en', p.count, 'song', 'songs')} added to "${p.name}".`}, "download": {"bulkDone": (p) => `${countText('en', p.count, 'track', 'tracks')} downloaded.`, "bulkDoneWithErrors": (p) => `${countText('en', p.count, 'track', 'tracks')} downloaded, ${countText('en', p.failed, 'track', 'tracks')} failed.`, "bulkStopped": (p) => `Download paused: ${p.completed} / ${p.total} ${p.total === 1 ? 'track' : 'tracks'} downloaded.`, "bulkCancelled": (p) => `Cancelled: ${countText('en', p.completed, 'track', 'tracks')} downloaded, the partial file was deleted.`, "rateWarning": (p) => `In the last hour, ${countText('en', p.count, 'track was', 'tracks were')} downloaded. Downloading more than 800 tracks per hour may trigger an IP ban from YouTube.`}, "updates": {"title": "Updates", "description": "Check for a new version of Turkify.", "currentVersion": "Current version", "check": "Check for updates", "checking": "Checking…", "upToDate": "You are up to date", "availableTitle": ({ version }) => `Turkify ${version} is ready`, "notesLabel": "Release notes", "dateLabel": "Release date", "install": "Download and install", "installing": "Downloading…", "downloadProgress": ({ percent }) => `${percent}%`, "progressLabel": "Download progress", "installDone": "Update installed", "unsupportedTitle": "Updates are not available in this build", "unsupportedDescription": "This build does not support in-app updates.", "openReleases": "Open the Releases page", "checkFailed": "Could not check for updates:", "installFailed": "Could not install the update:", "noticeTitle": "A new version is available", "noticeBody": ({ version }) => `Turkify ${version} is out.`, "noticeOpen": "Go to update", "noticeDismiss": "Dismiss", "close": "Close", "manual": "An IPA cannot be installed automatically on iOS. Open the official Releases page and install with SideStore/AltStore or a signed IPA.", "opening": "Opening…"}}, "az": {"settings": {"codecStorageError": "Səs formatı saxlanıla bilmədi. Brauzer yaddaşı doludur və ya bağlıdır.", "devicesSaveFailed": "Cihaz saxlanıla bilmədi. Serverdəki siyahı dəyişmədi.", "devicesSaveFailedWithReason": ({ reason }) => `Cihaz saxlanıla bilmədi: ${reason}`, "devicesLoadFailed": "Cihaz siyahısı oxunmadı.", "wrappedMetaTitle": "iTunes zənginləşdirməsi", "wrappedMetaDescription": "Wrapped üçün sənətçi və mahnı adları Apple iTunes axtarışına göndərilə bilər.", "wrappedMetaToggle": "iTunes zənginləşdirməsini istifadə et", "wrappedMetaOn": "Açıq", "wrappedMetaOff": "Bağlı", "dataDeleteTitle": "Təhlükəli zona", "dataDeleteDescription": "Bu cihazdakı Turkify məlumatları və qoşulmalar həmişəlik silinir.", "dataDeleteOpen": "Məlumatları sil", "dataDeleteDialogTitle": "Məlumatlar silinsin?", "dataDeleteConfirmTitle": "Son təsdiq", "dataDeleteOrangeMessage": "Bəyənilənlər, siyahılar, endirmələr və ayarlar bu cihazdan silinəcək.", "dataDeleteRedMessage": "Bu əməliyyat geri qaytarıla bilməz. Silməyi təsdiqləyirsən?", "dataDeleteCancel": "İmtina", "dataDeleteContinue": "Davam et", "dataDeleteConfirm": "Təsdiqlə", "dataDeleteDeleting": "Silinir…", "dataDeleteFailed": ({ error }) => `Məlumatlar silinə bilmədi: ${error}`}, "wrapped": {"metaNoticeTitle": "iTunes zənginləşdirməsi açıqdır", "metaNoticeBody": "Wrapped-i zənginləşdirmək üçün sənətçi və mahnı adları iTunes-a göndərilə bilər. Bunu Ayarlardan söndürə bilərsən.", "metaNoticeDismiss": "Başa düşdüm", "slideAria": (p) => `${formatAzOrdinal(p.index)} kart`}, "remixExport": {"unsupportedAudio": "Bu brauzer səs emalını dəstəkləmir.", "wavTooLarge": "Remiks 4GB WAV ölçü limitini aşır.", "exportFailed": "İxrac alınmadı.", "saveFailed": "Fayl saxlanıla bilmədi.", "fileTooLarge": "Fayl çox böyükdür.", "uploadNotFound": "Yüklənəcək fayl tapılmadı."}, "updates": {"title": "Yeniləmələr", "description": "Turkify-ın yeni versiyasını yoxla.", "currentVersion": "Cari versiya", "check": "Yeniləmələri yoxla", "checking": "Yoxlanılır…", "upToDate": "Güncelsən", "availableTitle": ({ version }) => `Turkify ${version} hazırdır`, "notesLabel": "Versiya qeydləri", "dateLabel": "Yayımlanma tarixi", "install": "Endir və quraşdır", "installing": "Endirilir…", "downloadProgress": ({ percent }) => `%${percent}`, "progressLabel": "Endirmə irəliləyişi", "installDone": "Yeniləmə quraşdırıldı", "unsupportedTitle": "Bu versiyada yeniləmə yoxdur", "unsupportedDescription": "Bu quraşdırma yeniləmələri dəstəkləmir.", "openReleases": "Releases səhifəsini aç", "checkFailed": "Yeniləmə yoxlanıla bilmədi:", "installFailed": "Yeniləmə quraşdırıla bilmədi:", "noticeTitle": "Yeni versiya var", "noticeBody": ({ version }) => `Turkify ${version} çıxdı.`, "noticeOpen": "Yeniləməyə keç", "noticeDismiss": "Bildirişi bağla", "close": "Bağla", "manual": "IPA iOS-da avtomatik quraşdırıla bilməz. Rəsmi Releases səhifəsini açıb SideStore/AltStore və ya imzalı IPA ilə quraşdır.", "opening": "Açılır…"}}};
for (const locale of ["tr", "en", "az"] as const) {
  const extra = __turkifyI18nExtra[locale];
  Object.assign(MESSAGES[locale].settings, extra.settings);
  Object.assign(MESSAGES[locale].wrapped, extra.wrapped);
  Object.assign(MESSAGES[locale].remixExport, extra.remixExport);
  Object.assign(MESSAGES[locale].updates, extra.updates);
  if (extra.externalSearch) Object.assign(MESSAGES[locale].externalSearch, extra.externalSearch);
  if (extra.playlistPanel) Object.assign(MESSAGES[locale].playlistPanel, extra.playlistPanel);
  if (extra.download) Object.assign(MESSAGES[locale].download, extra.download);
}

const __turkifyRadioI18n: any = {
  tr: {
    player: {
      smartListOnly: "Önerilen şarkılar bu bağlamda çalışmaz",
      smartRepeatOne: "Tek şarkı tekrarı açıkken önerilen şarkılar çalmaz",
      smartFetchFailed: "Önerilen şarkılar alınamadı",
      smartOn: "Akıllı radyo açık",
      smartOff: "Akıllı radyo kapalı",
      radioGeneral: "Benzer şarkılar bitti; kitaplıktan devam ediliyor",
    },
    queuePanel: { radioBadge: "Radyo" },
  },
  en: {
    player: {
      smartListOnly: "Suggestions do not work in this context",
      smartRepeatOne: "Suggestions don't play while repeat-one is on",
      smartFetchFailed: "Couldn't load suggestions",
      smartOn: "Smart radio on",
      smartOff: "Smart radio off",
      radioGeneral: "Similar songs ended; continuing from your library",
    },
    queuePanel: { radioBadge: "Radio" },
  },
  az: {
    player: {
      smartListOnly: "Tövsiyələr bu kontekstdə işləmir",
      smartRepeatOne: "Tək mahnı təkrarı aktiv olanda tövsiyələr oxunmur",
      smartFetchFailed: "Tövsiyələr yüklənmədi",
      smartOn: "Ağıllı radio açıqdır",
      smartOff: "Ağıllı radio bağlıdır",
      radioGeneral: "Oxşar mahnılar bitdi; kitabxanadan davam edilir",
    },
    queuePanel: { radioBadge: "Radio" },
  },
};
for (const locale of ["tr", "en", "az"]) {
  Object.assign(MESSAGES[locale].player, __turkifyRadioI18n[locale].player);
  Object.assign(MESSAGES[locale].queuePanel, __turkifyRadioI18n[locale].queuePanel);
}

const __turkifyV161I18n: any = {
  tr: { externalSearch: { youtubeLink: "YouTube Link", instagramLink: "Instagram Link" }, youtubeLink: { sourceLabel: "YouTube Link", inputLabel: "YouTube Link" } },
  en: { externalSearch: { youtubeLink: "YouTube Link", instagramLink: "Instagram Link" }, youtubeLink: { sourceLabel: "YouTube Link", inputLabel: "YouTube Link" } },
  az: { externalSearch: { youtubeLink: "YouTube Link", instagramLink: "Instagram Link" }, youtubeLink: { sourceLabel: "YouTube Link", inputLabel: "YouTube Link" } },
};
for (const locale of ["tr", "en", "az"]) {
  Object.assign(MESSAGES[locale].externalSearch, __turkifyV161I18n[locale].externalSearch);
  if (MESSAGES[locale].youtubeLink) {
    Object.assign(MESSAGES[locale].youtubeLink, __turkifyV161I18n[locale].youtubeLink);
  }
}

/** Accepts only the three supported locales; anything else is null. */
export function parseLocale(value: string | null): Locale | null {
  return value === "tr" || value === "en" || value === "az" ? value : null;
}

/** English uses a singular noun for exactly one; TR/AZ keep one form. */
export function countText(locale: Locale, count: number, one: string, other: string): string {
  return `${count} ${locale === "en" && Math.abs(count) === 1 ? one : other}`;
}

/** Azerbaijani ordinal suffix by the final sound: 1-ci, 3-cü, 6-cı, 9-cu. */
export function formatAzOrdinal(index: number): string {
  const n = Math.abs(Math.trunc(index));
  const last = n % 10;
  const exact: Record<number, string> = {
    1: "ci", 2: "ci", 3: "cü", 4: "cü", 5: "ci", 6: "cı", 7: "ci", 8: "ci", 9: "cu", 10: "cu",
    20: "ci", 30: "cu", 40: "cı", 50: "ci", 60: "cı", 70: "ci", 80: "ci", 90: "cı",
  };
  if (n > 0 && n % 100 === 0) return `${n}-cü`;
  const suffix = n < 100 && n % 10 === 0 ? (exact[n] ?? "ci") : (exact[last] ?? "ci");
  return `${n}-${suffix}`;
}
