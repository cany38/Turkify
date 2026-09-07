/**
 * Turkify i18n çekirdeği: harici kutuphane yok, elle cozum.
 *
 * Sozlesme (2. dilim dahil herkes uyar):
 * - `Messages` tek dogruluk kaynagidir; duz metinler `string`,
 *   parametreli metinler fonksiyondur.
 * - `MESSAGES` `Record<Locale, Messages>` tipindedir: bir dile anahtar
 *   eklenip digerine eklenmemesi derleme hatasi verir. `Partial`, `any`,
 *   index signature veya opsiyonel alan kullanma.
 * - Turkce metinler bit bazinda sabittir (QA regression bu metinlere gore
 *   secici kullanir); Turkce tarafta tek karakter bile degistirme.
 * - 2. dilim kendi anahtarlarini (player, track-list, playlist-panel,
 *   hook mesajlari) ayni `Messages` arayuzune yeni alan gruplari olarak
 *   ekler; mevcut gruplara dokunmaz.
 */

export type Locale = "tr" | "en";

export const DEFAULT_LOCALE: Locale = "tr";

export const LOCALE_STORAGE_KEY = "turkify:locale:v1";

/** `toLocaleLowerCase` gibi yerel duyarli islemler icin BCP 47 etiketi. */
export function localeTag(locale: Locale): string {
  return locale === "tr" ? "tr-TR" : "en-US";
}

/** Gecersiz/bilinmeyen degerde `null` doner, sessizce bozuk deger dondurmez. */
export function readStoredLocale(): Locale | null {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return null;
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === "tr" || raw === "en") return raw;
    return null;
  } catch {
    // Bozuk kayit / erisim engeli uygulamayi cokertmesin; yok say.
    return null;
  }
}

export function writeStoredLocale(locale: Locale): boolean {
  try {
    if (typeof window === "undefined" || !("localStorage" in window)) return false;
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    return true;
  } catch {
    // Kota dolmasi / erisim engeli sessizce yok sayilir.
    return false;
  }
}

export interface Messages {
  locale: {
    /** Secici grup etiketi. */
    label: string;
    /** Dil adlari (secici `title`/`aria-label` icin). */
    turkish: string;
    english: string;
  };
  nav: {
    home: string;
    search: string;
    library: string;
    liked: string;
    settings: string;
    mobileShort: {
      home: string;
      search: string;
      library: string;
      liked: string;
      settings: string;
    };
    mainNavLabel: string;
    mobileNavLabel: string;
    listsHeading: string;
    noLists: string;
  };
  home: {
    eyebrow: string;
    greeting: {
      morning: string;
      afternoon: string;
      evening: string;
      neutral: string;
    };
    featured: string;
    allTracks: string;
    allEmpty: string;
    localTitle: string;
    localEmpty: string;
    playTrack: (p: { title: string }) => string;
    coverAlt: (p: { album: string }) => string;
  };
  search: {
    title: string;
    inputLabel: string;
    placeholder: string;
    clearSearch: string;
    clear: string;
    promptTitle: string;
    resultsCount: (p: { count: number }) => string;
    hint: string;
    noResults: (p: { query: string }) => string;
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
  };
  files: {
    untitled: string;
    localArtist: string;
    localAlbum: string;
    added: (p: { count: number }) => string;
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
    languageDescription: string;
  };
  playlistView: {
    fallbackTitle: string;
    notFound: string;
    trackCount: (p: { count: number }) => string;
    empty: string;
  };
  player: {
    regionLabel: string;
    dismissError: string;
    emptyHint: string;
    prevTrack: string;
    noPrevTrack: string;
    noTrack: string;
    play: string;
    pause: string;
    selectFirst: string;
    nextTrack: string;
    noNextTrack: string;
    seekLabel: string;
    mute: string;
    unmute: string;
    volumeLabel: string;
  };
  trackList: {
    listLabel: string;
    coverAlt: (p: { album: string }) => string;
    localBadge: string;
    playTrack: (p: { title: string }) => string;
    unlikeTrack: (p: { title: string }) => string;
    likeTrack: (p: { title: string }) => string;
    unlikeTitle: string;
    likeTitle: string;
    removeFromList: (p: { title: string }) => string;
    removeFromListTitle: string;
    addToList: (p: { title: string }) => string;
    addToListTitle: string;
    createFirst: string;
    whichList: string;
    chooseList: string;
  };
  playlistPanel: {
    createTitle: string;
    nameLabel: string;
    namePlaceholder: string;
    createButton: string;
    listTitle: (p: { count: number }) => string;
    emptyLists: string;
    trackCount: (p: { count: number }) => string;
    confirmDelete: string;
    confirmYes: string;
    confirmCancel: string;
    deleteList: (p: { name: string }) => string;
    deleteListTitle: string;
  };
  playerErrors: {
    corruptFile: string;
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
    addedToList: (p: { name: string }) => string;
  };
  remix: {
    buttonLabel: string;
    title: string;
    presetNormal: string;
    presetSlowed: string;
    presetNightcore: string;
    speedLabel: string;
    reverbLabel: string;
    bassLabel: string;
    reset: string;
    speedValue: (p: { value: string }) => string;
    percentValue: (p: { value: number }) => string;
  };
}

const TR: Messages = {
  locale: {
    label: "Dil",
    turkish: "Türkçe",
    english: "İngilizce",
  },
  nav: {
    home: "Ana Sayfa",
    search: "Ara",
    library: "Kitaplığım",
    liked: "Beğendiklerim",
    settings: "Ayarlar",
    mobileShort: {
      home: "Ana Sayfa",
      search: "Ara",
      library: "Kitaplığım",
      liked: "Beğeniler",
      settings: "Ayarlar",
    },
    mainNavLabel: "Ana gezinti",
    mobileNavLabel: "Mobil gezinti",
    listsHeading: "Listelerim",
    noLists: "Henüz liste yok. Kitaplıktan oluştur.",
  },
  home: {
    eyebrow: "Yerel kütüphane • kendi müzik dosyalarından oluşuyor",
    greeting: {
      morning: "Günaydın",
      afternoon: "İyi günler",
      evening: "İyi akşamlar",
      neutral: "Hoş geldin",
    },
    featured: "Öne çıkanlar",
    allTracks: "Tüm parçalar",
    allEmpty: "Parça yok.",
    localTitle: "Senin dosyaların",
    localEmpty: "Henüz dosya eklemedin.",
    playTrack: (p) => `${p.title} parçasını çal`,
    coverAlt: (p) => `${p.album} kapağı`,
  },
  search: {
    title: "Ara",
    inputLabel: "Parça ya da sanatçı ara",
    placeholder: "Parça ya da sanatçı yaz…",
    clearSearch: "Aramayı temizle",
    clear: "Temizle",
    promptTitle: "Ne dinlemek istersin?",
    resultsCount: (p) => `${p.count} sonuç`,
    hint: "Sevdiğin parçayı ya da sanatçıyı yaz, listeden seçip dinle.",
    noResults: (p) => `“${p.query}” için sonuç yok. Başka bir parça ya da sanatçı dene.`,
  },
  library: {
    title: "Kitaplığım",
    description:
      "Kendi ses dosyalarını bu cihaza ekle. Dosyalar dışarı gönderilmez; sayfayı yenileyince listeden kalkar, dinlemek için tekrar seçmen gerekir.",
    chooseFile: "Ses dosyası seç",
    multiHint: "Birden fazla dosya seçebilirsin.",
    deviceTitle: (p) => `Cihazımdaki dosyalar (${p.count})`,
    deviceEmpty: "Henüz dosya yok. Yukarıdan seç, liste burada görünsün.",
    noFiles: "Henüz dosya yok.",
    manageLabel: "Yerel dosya yönetimi",
    sessionRow: (p) => `${p.name} • oturumluk kayıt`,
    removeFile: (p) => `${p.title} dosyasını kaldır`,
    remove: "Kaldır",
  },
  files: {
    untitled: "Adsız kayıt",
    localArtist: "Yerel dosya",
    localAlbum: "Cihazımdan",
    added: (p) => `${p.count} ses dosyası eklendi. Liste “Kitaplığım” bölümünde.`,
    unsupported: (p) =>
      `Desteklenmeyen dosya: ${p.names}. Yalnızca ses dosyası seç.`,
  },
  liked: {
    title: "Beğendiklerim",
    subtitle: (p) => `${p.count} parça • beğeniler bu cihazda saklanır`,
    empty: "Henüz beğendiğin parça yok. Kalp simgesine dokunarak ekle.",
  },
  settings: {
    title: "Ayarlar",
    languageTitle: "Dil",
    languageDescription:
      "Uygulama dilini buradan seç. Seçimin bu cihazda saklanır.",
  },
  playlistView: {
    fallbackTitle: "Liste",
    notFound: "Liste bulunamadı. Kitaplıktan bir liste seç.",
    trackCount: (p) => `${p.count} parça`,
    empty: "Bu liste boş. Parça satırlarındaki + düğmesiyle ekle.",
  },
  player: {
    regionLabel: "Çalar",
    dismissError: "Hata bildirimini kapat",
    emptyHint: "Çalmak için bir parça seç",
    prevTrack: "Önceki parça",
    noPrevTrack: "Önceki parça yok",
    noTrack: "Çalınacak parça yok",
    play: "Çal",
    pause: "Duraklat",
    selectFirst: "Önce bir parça seç",
    nextTrack: "Sonraki parça",
    noNextTrack: "Sonraki parça yok",
    seekLabel: "Parça konumu",
    mute: "Sessize al",
    unmute: "Sesi aç",
    volumeLabel: "Ses düzeyi",
  },
  trackList: {
    listLabel: "Parça listesi",
    coverAlt: (p) => `${p.album} kapağı`,
    localBadge: "senin dosyan",
    playTrack: (p) => `${p.title} parçasını çal`,
    unlikeTrack: (p) => `${p.title} beğenisini kaldır`,
    likeTrack: (p) => `${p.title} parçasını beğen`,
    unlikeTitle: "Beğeniyi kaldır",
    likeTitle: "Beğen",
    removeFromList: (p) => `${p.title} parçasını listeden çıkar`,
    removeFromListTitle: "Listeden çıkar",
    addToList: (p) => `${p.title} parçasını listeye ekle`,
    addToListTitle: "Listeye ekle",
    createFirst: "Önce Kitaplıktan bir liste oluştur.",
    whichList: "Hangi listeye eklensin?",
    chooseList: "Liste seç…",
  },
  playlistPanel: {
    createTitle: "Yeni liste oluştur",
    nameLabel: "Liste adı",
    namePlaceholder: "Örn. Sabah koşusu",
    createButton: "Oluştur",
    listTitle: (p) => `Listelerim (${p.count})`,
    emptyLists: "Henüz liste oluşturmadın. Yukarıdaki formu kullan.",
    trackCount: (p) => `${p.count} parça`,
    confirmDelete: "Silinsin mi?",
    confirmYes: "Evet",
    confirmCancel: "Vazgeç",
    deleteList: (p) => `${p.name} listesini sil`,
    deleteListTitle: "Listeyi sil",
  },
  playerErrors: {
    corruptFile:
      "Bu ses dosyası çalınamadı. Dosya bozuk ya da desteklenmeyen biçimde olabilir.",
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
  },
  remix: {
    buttonLabel: "Remix ayarları",
    title: "Remix",
    presetNormal: "Normal",
    presetSlowed: "Slowed + Reverb",
    presetNightcore: "Nightcore",
    speedLabel: "Hız",
    reverbLabel: "Reverb",
    bassLabel: "Bass boost",
    reset: "Sıfırla",
    speedValue: (p) => `${p.value}x`,
    percentValue: (p) => `%${p.value}`,
  },
};

const EN: Messages = {
  locale: {
    label: "Language",
    turkish: "Turkish",
    english: "English",
  },
  nav: {
    home: "Home",
    search: "Search",
    library: "Your Library",
    liked: "Liked",
    settings: "Settings",
    mobileShort: {
      home: "Home",
      search: "Search",
      library: "Library",
      liked: "Liked",
      settings: "Settings",
    },
    mainNavLabel: "Main navigation",
    mobileNavLabel: "Mobile navigation",
    listsHeading: "Playlists",
    noLists: "No playlists yet. Create one from your library.",
  },
  home: {
    eyebrow: "Local library • built from your own music files",
    greeting: {
      morning: "Good morning",
      afternoon: "Good afternoon",
      evening: "Good evening",
      neutral: "Welcome",
    },
    featured: "Featured",
    allTracks: "All songs",
    allEmpty: "No songs.",
    localTitle: "Your files",
    localEmpty: "You have not added any files yet.",
    playTrack: (p) => `Play ${p.title}`,
    coverAlt: (p) => `${p.album} cover`,
  },
  search: {
    title: "Search",
    inputLabel: "Search songs or artists",
    placeholder: "Search songs or artists…",
    clearSearch: "Clear search",
    clear: "Clear",
    promptTitle: "What do you want to listen to?",
    resultsCount: (p) => (p.count === 1 ? "1 result" : `${p.count} results`),
    hint: "Type a song or artist you love, then pick from the list to play.",
    noResults: (p) => `No results for “${p.query}”. Try another song or artist.`,
  },
  library: {
    title: "Your Library",
    description:
      "Add your own audio files on this device. Files are never uploaded; they disappear from the list when you refresh, so you will need to pick them again to listen.",
    chooseFile: "Choose audio files",
    multiHint: "You can select multiple files.",
    deviceTitle: (p) => `Files on this device (${p.count})`,
    deviceEmpty: "No files yet. Pick some above and they will show up here.",
    noFiles: "No files yet.",
    manageLabel: "Local file management",
    sessionRow: (p) => `${p.name} • session only`,
    removeFile: (p) => `Remove ${p.title} file`,
    remove: "Remove",
  },
  files: {
    untitled: "Untitled recording",
    localArtist: "Local file",
    localAlbum: "From this device",
    added: (p) =>
      p.count === 1
        ? "1 audio file added. Find it under “Your Library”."
        : `${p.count} audio files added. Find them under “Your Library”.`,
    unsupported: (p) =>
      `Unsupported file: ${p.names}. Please choose audio files only.`,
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
    languageDescription:
      "Choose the app language here. Your choice is stored on this device.",
  },
  playlistView: {
    fallbackTitle: "Playlist",
    notFound: "Playlist not found. Pick a playlist from your library.",
    trackCount: (p) => (p.count === 1 ? "1 song" : `${p.count} songs`),
    empty: "This playlist is empty. Add songs with the + button on a track row.",
  },
  player: {
    regionLabel: "Player",
    dismissError: "Dismiss error notification",
    emptyHint: "Pick a song to play",
    prevTrack: "Previous track",
    noPrevTrack: "No previous track",
    noTrack: "No track to play",
    play: "Play",
    pause: "Pause",
    selectFirst: "Pick a song first",
    nextTrack: "Next track",
    noNextTrack: "No next track",
    seekLabel: "Track position",
    mute: "Mute",
    unmute: "Unmute",
    volumeLabel: "Volume",
  },
  trackList: {
    listLabel: "Track list",
    coverAlt: (p) => `${p.album} cover`,
    localBadge: "your file",
    playTrack: (p) => `Play ${p.title}`,
    unlikeTrack: (p) => `Remove ${p.title} from likes`,
    likeTrack: (p) => `Like ${p.title}`,
    unlikeTitle: "Unlike",
    likeTitle: "Like",
    removeFromList: (p) => `Remove ${p.title} from playlist`,
    removeFromListTitle: "Remove from playlist",
    addToList: (p) => `Add ${p.title} to a playlist`,
    addToListTitle: "Add to playlist",
    createFirst: "Create a playlist from Your Library first.",
    whichList: "Which playlist should it go to?",
    chooseList: "Choose a playlist…",
  },
  playlistPanel: {
    createTitle: "Create a new playlist",
    nameLabel: "Playlist name",
    namePlaceholder: "E.g. Morning run",
    createButton: "Create",
    listTitle: (p) => `Playlists (${p.count})`,
    emptyLists: "You have not created any playlists yet. Use the form above.",
    trackCount: (p) => (p.count === 1 ? "1 song" : `${p.count} songs`),
    confirmDelete: "Delete it?",
    confirmYes: "Yes",
    confirmCancel: "Cancel",
    deleteList: (p) => `Delete ${p.name} playlist`,
    deleteListTitle: "Delete playlist",
  },
  playerErrors: {
    corruptFile:
      "This audio file could not be played. It may be damaged or in an unsupported format.",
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
  },
  remix: {
    buttonLabel: "Remix settings",
    title: "Remix",
    presetNormal: "Normal",
    presetSlowed: "Slowed + Reverb",
    presetNightcore: "Nightcore",
    speedLabel: "Speed",
    reverbLabel: "Reverb",
    bassLabel: "Bass boost",
    reset: "Reset",
    speedValue: (p) => `${p.value}x`,
    percentValue: (p) => `${p.value}%`,
  },
};

export const MESSAGES: Record<Locale, Messages> = { tr: TR, en: EN };

export type GreetingPeriod = "morning" | "afternoon" | "evening";

/** Cihazin yerel saatine gore selamlama donemini secer (tek dogruluk kaynagi). */
export function getGreetingPeriod(hour: number): GreetingPeriod {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  return "evening";
}

/** Verilen saate gore o dilin karsiligini dondurur. */
export function getTimeBasedGreeting(messages: Messages, hour: number): string {
  return messages.home.greeting[getGreetingPeriod(hour)];
}
