# Turkify iPhone üçün PWA

Bu versiya App Store və IPA tələb etməyən **Safari PWA**-dır. Adi HTTPS saytı kimi açılır və iPhone-un Home Screen-inə əlavə olunur. Apple Developer hesabı, Sideloadly və yeddi gündən bir yenidən imzalama lazım deyil.

## PWA nə edə bilir?

- iPhone-dan Spotify və YouTube-da mahnı və ifaçı axtara bilir.
- YouTube nəticələrini rəsmi və görünən YouTube player-də oxudur.
- Spotify nəticəsini oxutmaq üçün uyğun YouTube `videoId`-sinə tapşırır.
- Windows-dan alınmış `.aac` və `.m4a` fayllarını qəbul edir.
- Mahnını iPhone-un browser yaddaşında saxlayır və internet olmadan oxudur.
- Like-ları, playlist-ləri, dili və dinləmə tarixçəsini cihazda saxlayır.
- Bir dəfə açıldıqdan sonra app shell-i offline aça bilir.

Spotify və YouTube-dan mahnı **download etmək yoxdur**. PWA-da bütün download düymələri gizlidir və köhnə səhifədən gələn `/api/download*` sorğuları da rədd edilir.

## Lazım olanlar

Yerli test üçün Node.js `>=20.9.0` və npm lazımdır. Real iPhone quraşdırması üçün PWA HTTPS ünvanında yayınlanmalıdır. `app/` qovluğunda `.env.example` faylının surətini `.env.local` adı ilə yaradıb server açarlarını əlavə et:

```text
YOUTUBE_API_KEY=
SPOTIFY_CLIENT_ID=
SPOTIFY_CLIENT_SECRET=
```

`YOUTUBE_API_KEY` YouTube axtarışı və Spotify nəticələrinin YouTube-a uyğunlaşdırılması üçün lazımdır. Spotify axtarışı da istəyirsənsə, digər iki dəyəri də əlavə et. Açarları `public/` qovluğuna yazma və `.env.local` faylını heç yerə göndərmə.

## Kompüterdə yerli işə salmaq

Windows PowerShell-də `app/` qovluğunda:

```text
npm install
Copy-Item .env.example .env.local
npm run dev
```

Sonra browser-də `http://127.0.0.1:3403/pwa` aç. Bu ünvanı real iPhone-da quraşdırmaq üçün telefonun kompüterə və eyni şəbəkəyə çıxışı olmalıdır; real istifadə üçün HTTPS deployment daha uyğundur.

## iPhone-a necə quraşdırılır?

1. iPhone-da Safari-ni aç.
2. Yayınlanmış HTTPS ünvanında `/pwa` səhifəsinə keç.
3. **Share** düyməsinə toxun.
4. **Add to Home Screen** seç.
5. iOS göstərirsə, **Open as Web App** seçimini aktiv et.
6. Yeni ikonla PWA-nı bir dəfə online aç ki, app shell cache-lənsin.

Burada App Store, IPA və Apple ID imzası yoxdur.

## Windows-dan mahnı iPhone-a necə keçirilir?

AirDrop lazım deyil və Windows ilə AirDrop işləmir. Aşağıdakı üsullardan birini istifadə et:

- Windows-da iCloud Drive-a yüklə, iPhone-da **Files → iCloud Drive** bölməsindən faylı saxla.
- LocalSend-i Windows və iPhone-da aç, eyni Wi-Fi-da `.aac` və ya `.m4a` faylını göndər, sonra **Save to Files** seç.
- OneDrive, Google Drive və ya Dropbox-a yüklə, iPhone-da Files tətbiqindən faylı offline saxla.
- Kiçik faylları email və ya Telegram ilə göndərib **Save to Files** et.

Sonra Turkify-də:

1. **Your Library** bölməsinə keç.
2. **Choose audio files** düyməsinə toxun.
3. Files tətbiqindən `.aac` və ya `.m4a` seç.
4. Fayl kitabxanada görünəndən sonra onu oxut.

Faylın byte-ları serverə upload edilmir; PWA onları iPhone-un öz IndexedDB yaddaşına yazır. Bir fayl üçün limit 200 MiB-dir.

## Telefon sönüb-yansa mahnılar silinər?

Normal vəziyyətdə xeyr. IndexedDB RAM deyil, qalıcı browser storage-dır. Telefonu söndürüb-yandırmaq, PWA-nı bağlamaq və səhifəni refresh etmək mahnını silmir. PWA həmçinin iOS-dan persistent storage istəyir.

Bu, backup demək deyil. Safari website data təmizlənərsə, PWA silinərsə və ya iOS ciddi storage pressure altında sayt məlumatını silərsə, fayllar gedə bilər. Əsas AAC fayllarını Windows-da ayrıca saxla.

## İş prinsipi

- `/pwa` ayrıca PWA runtime açır.
- Browser-local fetch adapter `/api/media/*` və `/api/library` sorğularını IndexedDB/localStorage-a yönəldir.
- Search sorğuları hosted Next.js serverinə HTTPS ilə gedir.
- YouTube nəticəsində birbaşa `videoId` istifadə olunur.
- Spotify nəticəsində server yalnız metadata ilə YouTube uyğunluğu axtarır; audio download edilmir.
- Service worker app shell və statik faylları cache-ləyir, `/api/*` cavablarını cache-ləmir.

## Hazırda olmayanlar

- Windows-dakı Turkify kitabxanasından PWA-ya avtomatik paired-device sync hələ yoxdur. İndiki yol Windows → Files → Turkify import-dur.
- Online YouTube playback foreground üçündür; lock screen və background playback zəmanəti yoxdur.
- İdxal edilmiş local AAC üçün lock screen/background davranışı real iPhone-da ayrıca yoxlanmalıdır.

## Test və status

Windows-da son yoxlama:

- Unit tests: 18/18 keçdi.
- Typecheck keçdi.
- Lint: 0 error, əvvəlki 21 warning qalır.
- Next.js production build keçdi.
- Chromium Playwright: M4A import, reload sonrası qalma, offline player, offline app shell və görünən YouTube player yoxlandı.

Bu nəticələr browser üçündür; real iPhone yoxlaması hələ edilməyib.

## Əsas fayllar

- `app/src/app/pwa/page.tsx` — PWA giriş səhifəsi.
- `app/src/lib/pwa-audio-store.ts` — IndexedDB-də audio storage.
- `app/src/lib/pwa-local-api.ts` — browser-local media/library API.
- `app/src/components/pwa-youtube-player.tsx` — görünən YouTube player.
- `app/src/app/api/pwa/resolve/route.ts` — Spotify metadata → YouTube video ID uyğunlaşdırması.
- `app/public/sw.js` — offline app shell service worker.

`app/ios/` içində əvvəlki Capacitor native shell də qalır. Bu optional yoldur; macOS-da compile və sideload tələb edir. Normal PWA quraşdırması üçün ona ehtiyac yoxdur.
