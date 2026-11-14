# Turkify iOS — Agent Handoff (2026-09-14, bağımsız PWA eklendi)

Bu dosya, iOS paketini inşa eden bir önceki agent'tan devir teslim özetidir.

## 2026-09-14 bilgisayardan PWA'ya dosyayla aktarım

Kullanıcı Mac, Windows, Windows Beta ve Linux'tan iPhone PWA'ya şarkı, kapak, beğeni, liste, API anahtarı, EQ ve geçmiş aktarımı istedi (bu iş için Mac paketine yazmayı açıkça istedi; Android kapsam dışı). HTTPS PWA, bilgisayarın http LAN adresine istek atamadığı için paired-device pull kullanılamıyor; aktarım tek bir tar dosyasıyla yapılıyor.

- Masaüstü: `src/lib/transfer-archive.ts` ve `src/components/transfer-export.tsx` dört pakette birebir aynı. Ayarlar → Cihazlar → "iPhone'a aktar". `/api/transfer-export` GET özet döner, POST (düz form post, tarayıcı diske akıtır) tar döner. win/mac/linux route host-only; Beta route korumasız (Beta'da LAN modu yok, Cihazlar bölümü `turkify-app.tsx` içinde yeni).
- Tar düzeni: önce `turkify-transfer.json` (format `turkify-transfer`, version 1: tracks + library + settings), sonra `media/NNNNN.ext` ve `covers/NNNNN.ext`. Gerçek dosya adları manifestte.
- PWA: `src/lib/pwa-transfer-import.ts` + `src/components/pwa-transfer-import.tsx` (PWA'da `DeviceSettings` yerine). IndexedDB kaydına `meta`/`cover` eklendi, şema sürümü değişmedi. `/api/media/list` bunları ve `coverObjectUrl` döner; `/api/device-keys` localStorage'daki bundle'ı döner ve mevcut adoption effect'i yalnız boşları doldurur.
- `turkify android/turkify ios` kopyasına dokunulmadı.
- Gerçek iPhone'da denenmedi: Dosyalar seçicisinin `.tar` kabulü ve büyük arşivde IndexedDB kotası ilk bakılacak yerler.

## 2026-09-14 bağımsız PWA güncellemesi

Kullanıcının güncel tercihi App Store/IPA ile uğraşmamak ve Safari'den kurulan bağımsız bir PWA kullanmak. `app/src/app/pwa/page.tsx` ile ayrı `/pwa` runtime'ı eklendi. Bu runtime:

- Hosted `/api/search` üzerinden telefondan bağımsız arama yapar.
- YouTube sonuçlarını görünür resmi embed ile çalar; Spotify sonucunu `/api/pwa/resolve` üzerinden yalnızca doğrulanmış 11 karakterlik YouTube `videoId`'sine eşler.
- Files/AirDrop ile alınan AAC/M4A ve diğer desteklenen sesleri `turkify_pwa_audio` IndexedDB'sinde saklar, reload/restart sonrası local HTML audio player ile offline oynatır.
- `navigator.storage.persist()` ister; buna rağmen Safari website data temizliği veya iOS storage eviction mutlak olarak engellenemez.
- Download UI'sını `runtime="pwa"` ile kapatır ve `/api/download*` isteklerine local 501 döner.
- `/api/library`, `/api/media/list|save|delete`, `/api/server` ve `/api/devices` sözleşmelerini browser-local fetch adapter ile karşılar.
- `public/sw.js` ile `/pwa` app shell/statik asset'leri cache'ler; `/api/*` kesinlikle cache'lenmez.

Otomatik paired-device transfer PWA'da **yok**. Mevcut protokol server-to-server + pairing cookie tasarımı olduğu için browser'a doğrudan taşınmadı. İlk sürümde başka cihazdan AAC alma yolu AirDrop/Files/import. Bu ayrı bir gelecek protocol task'ıdır.

Yeni doğrulama: `npm run test:unit` **18/18**, `npm run typecheck` geçti, `npm run lint` **0 error / 21 mevcut warning**, `npm run build` geçti. Chromium Playwright'ta gerçek M4A container fixture import edildi, reload sonrası offline player'a girdi, service-worker kontrollü offline navigation geçti, PWA'ya ait olmayan ayarlar gizli kaldı ve online sonuç görünür YouTube player'da açıldı (4/4 assertion). Windows PTY'de Playwright'ın webServer child handle'ı testler bittikten sonra açık kaldığı için wrapper Ctrl+C ile kapatıldı; assertion'lar test runner tarafından `ok` raporlandı. Gerçek iPhone testi hâlâ yapılmadı.

Kurulum ve cihaz checklist'i güncel `README.md` içindedir. PWA için HTTPS Next.js deployment ve server-side `YOUTUBE_API_KEY` gerekir.

## Durum

`turkify ios/` artık gerçek bir Capacitor iOS uygulama paketi (eskiden sadece "no code" README'si vardı). Android v23 UI'sı vendor edilmiş + iOS uyarlamaları yapılmıştı. Bu oturumun sonunda **Android v25-v35 tasarım paketi merge edildi** (full-screen now-playing, mini playbar + marquee, search-recents, pembe like rengi, mavi output device, liked-list trash confirm).

**Doğrulama durumu (dürüst):** `npm run test:unit` **9/9 geçti**, `npm run typecheck` **geçti**, `npm run lint` **0 error / 21 warning ile geçti**. Lint için generated `ios/App/App/public/**` çıktısı ignore edildi; kalan warning'ler mevcut `img`, hook dependency ve unused-field uyarılarıdır. `npm run mobile:build` geçti ve `dist-mobile` yenilendi. `cap sync ios` iki denemede de Node `uv_os_get_passwd ... ENOMEM` ile, Capacitor başlamadan, makinenin kaynak baskısı nedeniyle başarısız oldu; bu yüzden mevcut iOS `public` klasörü bu son local build ile sync edilmedi. CI workflow'u kendi macOS runner'ında `npm run mobile:sync` çalıştırır.

## Mimari kararlar (güncel — gömülü CPython 3.13 + yt-dlp ile bağımsız indirme)

- Capacitor 8.5.2 + SPM (CocoaPods yok). appId `com.cany38.turkify`.
- **iOS'ta bilgisayardan bağımsız indirme ve akış var** (`Python.xcframework` / Python 3.13 + `yt-dlp` + `TurkifyPython.swift` + `turkify_ios_bridge.py` + `turkify_downloader.py`):
  1. **Doğrudan İndirme & Akış (On-Device)**: Arama (`search_youtube`), akıştan çalma (`resolve_stream`), format sorgulama (`probe_format`), şarkı ve video (144p–1080p, Python tarafında fragmented MP4 birleştirme ile) indirme, Spotify/YouTube çalma listesi aktarma doğrudan telefondaki gömülü Python 3.13 yorumlayıcısı üzerinden çalışır (`CAN_DOWNLOAD = true`).
  2. **Transfer / LAN Yedeği**: Bilgisayardan dosya+kapak+like+playlist+geçmiş+ayarlar çekme ve LAN üzerinden akış hâlâ desteklenir; gömülü Python olmadığında yedek olarak devreye girer.
- **`turkifystream://` WKURLSchemeHandler** (`TurkifyStreamHandler.swift`): hem doğrudan çözümlenen YouTube akışlarını (gerekli HTTP başlıklarıyla) hem de bilgisayarın `/api/stream`'ini Range desteğiyle (`206 Partial Content`) vekillik ederek WKWebView'a akıtır.
- **CPython GIL ve Swift 5 / Xcode 16 uyumluluğu**:
  - `TurkifyPython.swift`, `project.pbxproj` (`PBXBuildFile`, `PBXFileReference`, `PBXGroup`, `PBXSourcesBuildPhase`) içine eklendi ve modül içi `PythonKit` ile bağlandı.
  - `Py_Initialize()` sonrasında `PyEval_SaveThread()` çağrılarak ana/başlatıcı thread'in GIL'i bırakması sağlandı; tüm Python çağrıları `PyGILState_Ensure()` / `PyGILState_Release()` (`withGIL`) ile sarıldı.
  - Python 3.13'te kaldırılan `_Py_ZeroStruct` sembolü `_Py_FalseStruct` (legacy fallback: `_Py_ZeroStruct`) olarak güncellendi; `PythonKit.swift` içindeki eski `@_fixed_layout` öznitelikleri temizlendi.
  - `TurkifyVerify.swift`, `TurkifyTransfer.swift` ve `TurkifyNowPlaying.swift` içindeki eşzamanlı `URLSession` ve `MediaPlayer` derleme engelleri giderildi.
- **Dosya formatları desktop/Android ile byte-uyumlu**: `Documents/Musics/` içinde audio + `.turkify-library.json` + `.turkify-meta.json` + `.turkify-shared-settings.json`; devices dosyası `Documents/.turkify-devices.json`. Transfer protokolü `TurkifyTransfer.java`'nın birebir port'u.
- **Cleartext policy Swift'te**: http sadece loopback / RFC1918 / 100.64.0.0/10 (Tailscale); hostname http'de reddedilir; public host https ister; redirect hiçbir yerde takip edilmez. Info.plist'te `NSAllowsArbitraryLoads` açık çünkü telefon keyfi LAN adresine bağlanır — gerçek kapı koddaki politika.
- **Arka plan ses**: `UIBackgroundModes: audio` + `/api/playback/state` POST'u `AVAudioSession`(.playback) aktive eder; `MPRemoteCommandCenter` komutları web'e `turkify-native-media-action` CustomEvent olarak gider (Android ile aynı kanal). Bu, cihazda test edilmemiş en riskli kalem.

## Dosya haritası

Swift (`turkify ios/app/ios/App/App/Turkify/`, 10 dosya ~2750 satır, **hiçbiri derlenmedi — Windows'ta Swift yok, ilk derleme CI'da**):
- `TurkifyPlugin.swift` — tek `request` metodu, tüm `/api/*` route'ları (`TurkifyPlugin.java` aynası; `/api/download` 501 döner)
- `TurkifyStorage.swift`, `TurkifyDeviceStore.swift` — storage + device store
- `TurkifyTransfer.swift` — pull engine + union merge + relabel mapping
- `TurkifySearchService.swift` / `TurkifyVerify.swift` — Spotify+YouTube arama, NDJSON YouTube key doğrulama
- `TurkifyStreamHandler.swift`, `TurkifyNowPlaying.swift`, `TurkifyViewController.swift` (scheme kaydı `webViewConfiguration(for:)` override'ında), `TurkifySupport.swift`
- pbxproj'a 10 dosya elle kaydedildi (ID prefix `7A1F...`); SceneDelegate `TurkifyViewController` kullanır

UI (`turkify ios/app/src/`) — iOS blokları (Android merge'iyle korundu):
- `lib/platform.ts` (ios-only, yeni): `IS_IOS_NATIVE`, `CAN_DOWNLOAD`
- `lib/platform-runtime.ts`: `"ios"` RuntimeKind; `mobile/main.tsx`: `"ios"`; `mobile/bootstrap.ts`: Blob→base64 gövde (`X-Turkify-Body-Encoding: base64`, plugin decode eder → telefon Dosyalar sayfasından yükleme yapabilir)
- `components/turkify-app.tsx`: `computerStreamObjectUrl` + `pickStreamDevice`, `playExternalViaComputer`, playInContext/handlePlayExternal iOS dalları, tüm indirme yüzeylerinde `CAN_DOWNLOAD` kapısı (ExternalResults props spread, playlist downloadTools, bulk start butonu, recents satırı, `menuDownloadable`)
- `player.tsx` + `now-playing.tsx`: menüde üç-durum render (`downloadable && !downloaded ? buton : downloaded ? done : null`) — iOS'ta "done" tikinin yanlış görünmemesi için
- `lib/i18n.ts`: `download.iosConnecting` + `download.iosPlayNeedsComputer` (interface + tr/az/en)

## İlk yapılacaklar

1. `turkify ios/` klasörünü bir GitHub repository'sine push'la (`.github/workflows/ios-build.yml` repo kökünde kalmalı). Bu local klasörün Git repository'si ve remote'u yok; repo URL'si/authentication olmadan push yapılamaz. `ios-build` workflow'u macos-15 runner'da unsigned .ipa üretir (artifact). Runner'da sertifika yok, imzalama yok.
2. .ipa'yı Windows'ta Sideloadly/AltStore + ücretsiz Apple ID ile imzala, telefona kur (7 günde bir yeniden imza).
3. README'deki "Checklist for the first real device" uygula — en kritik: kilit ekranında ses devamı ve kontrol merkezi.
4. **Derleme hataları çıkarsa normaldir** — Swift kodu gözden geçirildi ama hiç derlenmedi. Capacitor 8 API'leri node_modules kaynağından doğrulandı (`CAPBridgedPlugin` protokolü, `PluginCallResultData = [String: Any]`, `capacitorDidLoad` open, `registerPluginInstance` protocol'de var).
5. Diğer agent Android'e yazmaya devam edebilir → düzenli UI re-sync: değişen dosyaları al, iOS bloklarını (yukarıdaki liste) yeniden uygula. Bu defaki merge'de öğrenilen: platform-runtime/main/bootstrap/external-results iOS'ta zaten izole; çakışma sadece turkify-app/player/now-playing/i18n'de oluyor.

## Ortam notları (kritik!)

- **Sandbox tuzağı**: Bu makinede `..` ile başlayan göreli path'e yazılan dosyalar çağrı bitince KAYBOLUYOR (overlay'e gidiyor). Mutlak path kullan (`C:/Users/canyi/Desktop/opencode projeler/...`). Belirti: dosya aynı çağrıda görünür, sonraki çağrıda yok.
- AGENTS.md politikası geçerli: delegation sadece OpenCode hl-* workers ile ve onaylı; native subagent kullanma.
- `turkify mac/` ve `turkify android/` **dokunulmaz** (mac: çalışan paket, kullanıcı böyle istedi; android: diğer agent'in alanı — okuma serbest, yazma yasak).
- Kullanıcı Türkçe konuşur, teknik terimler İngilizce kalır. Kök README'de iOS satırı yok — eklemek istenirse kullanıcıya sor.
