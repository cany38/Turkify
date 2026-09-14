# Turkify (ilk web sürümü)

Kişisel, Spotify benzeri müzik uygulaması. Arayüz Türkçe.

## Yasal uyarı

Eğitim amaçlı kişisel proje; repoda telifli müzik, lisanslı ses dosyası
veya API anahtarı bulunmaz. Arama ve indirme özellikleri Spotify ve
YouTube servislerini kullanır; bu servislerin kullanım şartlarına uymak
ve yalnızca hakkı olan içeriği indirmek kullanıcının sorumluluğundadır.

## Başlatma

```bash
cd app
npm run dev
```

Tarayıcıda `http://localhost:3000` adresini aç.

### Hızlı başlatma (Windows)

Proje kökündeki (`app` klasörünün yanındaki) `Baslat.cmd` dosyasına çift tıkla.
İlk çalıştırmada bağımlılıklar kurulur (`app\node_modules` yoksa `npm install`
çalışır), sonra geliştirme sunucusu 3400-3410 arasından boş olan ilk portta
başlatılır ve uygulama o adresten tarayıcıda açılır; açılan adres pencerede
yazar. Pencere açık kaldıkça
sunucu çalışır; pencereyi kapatınca sunucu durur.

> Not: yeni dependency yok; `npm install` gerekmez (temiz checkout zaten
> kurulu değilse mevcut `package.json` ile kur).

## İlk sürümde neler var

- Ana Sayfa, Ara, Kitaplığım, Beğendiklerim ve liste görünümü (aktif gezinti
  gerçekten içerik değiştirir).
- 10 parçalık yerel müzik kütüphanesi (`public/audio` altındaki tam
  parçalar). Tüm katalog çalınabilir; sahte çalıyor göstergesi yok.
- Türkçe uyumlu arama (`toLocaleLowerCase("tr-TR")`), boş sonuç mesajı,
  sahte loading yok.
- Beğeni, liste oluşturma/açma, parçayı listeye ekleme/çıkarma. Boş ve
  yinelenen liste adı ile listedeki tekrar engellenir; arayüz içi mesaj
  verilir (`prompt`/`alert` yok).
- Beğeni ve listeler sürümlü localStorage anahtarında (`turkify:library:v1`)
  saklanır; bozuk kayıt uygulamayı çökertmez, okuma bitmeden boş state
  kaydedilmez.
- Kendi ses dosyalarını seçip çalma (çoklu seçim, `audio/*`). Dosyalar
  dışarı gönderilmez; `objectURL` yalnız oturumluk, localStorage'e yazılmaz.
  Yenileyince dosyalar gider, tekrar seçmek gerekir. Bozuk/desteklenmeyen
  dosyada anlaşılır hata verilir.
- Tek `HTMLAudioElement`: çal/duraklat, konum, süre, ses/mute, varsa
  önceki/sonraki ve `ended` ile otomatik ilerleme. Gerçek media eventleri
  ve `play()` rejection yönetimi.

## Yerel müzik kütüphanesi

- Ses dosyaları `public/audio` altındadır ve `.gitignore` (`/public/audio/`)
  ile repo dışında tutulur; repoya commitlenmez.
- Katalog üstverisi `src/data/tracks.ts` içindedir (`LIBRARY_TRACKS`): her
  kayıt için `id` (dosya adıyla uyumlu slug), `title`, `artist`, `album`,
  `duration`, `cover` ve kök-göreli `url` (örn. `/audio/ben-boyleyim.mp3`).
- Dosya eklenir/değiştirilir/silinirse `tracks.ts` güncellenmelidir; kapaklar
  `public/covers` altındaki lokal SVG'lerdir.
- Bu dosyalar kişisel kullanım içindir; lisanslı içerik barındırabilir.
  Uygulama bu haliyle yayına alınmaz.

## Bilinen sınırlar (v1)

- Spotify API, auth, backend, PWA/service worker yok.
- Katalogdaki ses dosyaları repoda değil (`public/audio` + `.gitignore`);
  dosya yoksa ilgili parça çalmaz, anlaşılır hata görünür.
- Yüklenen yerel dosyalar ve süreleri kalıcı değil (oturumluk).
- Mobil alt gezinti + sabit çalar; masaüstünde 240px sidebar + 80px çalar.

## Kısa manuel test listesi

1. Ana Sayfa → Ara → Kitaplığım → Beğendiklerim → liste aç; aktif sekme
   ve içerik değişsin.
2. Ara'ya `BEN BÖYLEYIM`, `YALNIZSIN`, `ş`, `Ğ` yaz; beklenen katalog
   sonuçları gelsin; uydurma kelimede boş sonuç mesajı görünsün.
3. Kalbe bas, yenile; beğeni dursun. Bozuk localStorage değerinde sayfa
   açılsın.
4. Kitaplıkta boş adla ve aynı adla (büyük/küçük harf farklı) liste kur;
   iki hata mesajını gör. Parçayı aynı listeye iki kez ekle; ikinci
   eklemede uyarı gör.
5. `audio/*` birkaç dosya seç; listeye eklensin, çalsın, seek/ses/mute
   çalışsın. Ses olmayan dosya seç; hata mesajı gör. Yenile; dosyaların
   gittiğini ve açıklamanın durduğunu gör.
6. Katalog satırındaki çal düğmesine bas; parça gerçekten çalsın.
   Yüklenen dosyada önceki/sonraki ve parça bitince ilerleme çalışsın.
7. 360px genişlikte yatay taşma olmasın, içerik çaların altında kalmasın;
   klavyeyle Tab ile tüm düğmelere ulaş, odak halkası görünsün.
