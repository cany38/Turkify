# Turkify (ilk web sürümü)

Kişisel, Spotify benzeri demo müzik uygulaması. Arayüz Türkçe.

## Başlatma

```bash
cd app
npm run dev
```

Tarayıcıda `http://localhost:3000` adresini aç.

> Not: yeni dependency yok; `npm install` gerekmez (temiz checkout zaten
> kurulu değilse mevcut `package.json` ile kur).

## İlk sürümde neler var

- Ana Sayfa, Ara, Kitaplığım, Beğendiklerim ve liste görünümü (aktif gezinti
  gerçekten içerik değiştirir).
- 10 kurgusal demo parça (`demo` etiketli). Çalınabilir ses URL'i yok;
  çalma düğmesi bu yüzden kapalı ve gerekçesi yazıyor. Sahte çalıyor
  göstergesi yok.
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
  önceki/sonraki ve `ended` ile otomatik ilerleme. Gerçek media eventleri,
  `play()` rejection yönetimi, 30 sn önizleme üst sınırı.

## Bilinen sınırlar (v1)

- Spotify API, auth, backend, PWA/service worker yok.
- Demo parçalarda gerçek ses yok; yalnızca kullanıcının dosyaları çalar.
- Önizleme URL'i uydurulmadı; gerçek URL eklenirse en fazla 30 sn çalar.
- Yerel dosyalar ve süreleri kalıcı değil (oturumluk).
- Mobil alt gezinti + sabit çalar; masaüstünde 240px sidebar + 80px çalar.

## Kısa manuel test listesi

1. Ana Sayfa → Ara → Kitaplığım → Beğendiklerim → liste aç; aktif sekme
   ve içerik değişsin.
2. Ara'ya `IŞIK`, `ışık`, `ş`, `Ğ` yaz; beklenen demo sonuçlar gelsin;
   uydurma kelimede boş sonuç mesajı görünsün.
3. Kalbe bas, yenile; beğeni dursun. Bozuk localStorage değerinde sayfa
   açılsın.
4. Kitaplıkta boş adla ve aynı adla (büyük/küçük harf farklı) liste kur;
   iki hata mesajını gör. Parçayı aynı listeye iki kez ekle; ikinci
   eklemede uyarı gör.
5. `audio/*` birkaç dosya seç; listeye eklensin, çalsın, seek/ses/mute
   çalışsın. Ses olmayan dosya seç; hata mesajı gör. Yenile; dosyaların
   gittiğini ve açıklamanın durduğunu gör.
6. Demo satırda çal düğmesinin kapalı ve “Önizleme yok” notunun olduğunu
   gör. Yerel dosyada önceki/sonraki ve parça bitince ilerleme çalışsın.
7. 360px genişlikte yatay taşma olmasın, içerik çaların altında kalmasın;
   klavyeyle Tab ile tüm düğmelere ulaş, odak halkası görünsün.
