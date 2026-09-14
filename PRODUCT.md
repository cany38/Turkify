# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Öncelikle ürün sahibi kendisi: Windows PC ve Android telefonda, localhost'ta kullanan tek kişilik kişisel kullanım. Arayüz dili Türkçe (oturum dilinden çıkarıldı, henüz açıkça onaylanmadı).

## Product Purpose

Spotify benzeri kişisel müzik uygulaması: şarkı arama, playlist/like yönetimi, çalma ve beğenilen şarkıları yerel dosya olarak kaydetme. Başarı = Windows + Android'de hızlı arama + liste + çalma + kaydetme deneyimi, tamamen kişisel kullanımla sınırlı.

## Positioning

Reklam dolu ve güvenilmez converter sitelerinin tersine Turkify arama, çalma ve kaydetmeyi tek reklamsız kişisel arayüzde birleştirir. Metadata Spotify'dan, ses YouTube'dan gelir; DRM bypass yoktur ve her şey ürün sahibinin kendi makinesinde kalır.

## Operating Context

Windows'ta `app/` içinde Next.js dev server (localhost), Android'de aynı uygulamanın PWA olarak "Ana ekrana ekle" ile kullanılması. iOS en son fazda, yine PWA yoluyla. Dağıtım/store yok. Masaüstünde Chrome adres çubuğundaki kurma düğmesiyle PWA olarak kurulur, penceresiz uygulama gibi açılır; kurulu uygulama da Launcher ile ayağa kalkan localhost sunucusuna bağlanır. Launcher terminal göstermez, sunucuyu gizli başlatıp kendini kapatır; durum Ayarlar en alttaki Sunucu bölümündedir (çalışıyor, adres, süre, sürüm, durdurma düğmesi).

## Capabilities and Constraints

Kapsam (v1, onaylı): Spotify araması (isim, sanatçı, kapak) + playlist/like + 30sn preview çalma + kullanıcının kendi ses dosyalarını çalma.
Kapsam (v2, onaylı): İndirme katmanı. YouTube için yt-dlp, Spotify için spotDL seçildi. Şarkı tek tıkla MP3 olarak yerel kütüphaneye kaydedilir ve listeden çalınır.
Sabit kısıt: DRM bypass yok; indirme yalnızca ürün sahibinin kişisel kullanımı içindir, paylaşım ve dağıtım yok.
Teknik durum: `app/` Next.js 16 + React 19 + Tailwind 4 iskeleti mevcut, Spotify anahtarı yok, bu yüzden gerçek API yerine mock veri kullanılıyor. spotDL metadata için ayrı Spotify anahtarı istemez.

## Brand Commitments

İsim: Turkify. Logo, sesli kimlik ya da bağlayıcı marka varlığı yok.

## Evidence on Hand

Gerçek içerik/veri yok. Spotify API anahtarı yok, lisanslı müzik arşivi yok, bu yüzden mock şarkı verisi kullanılıyor ve gelecek çalışmalar bunu uydurma içerikle doldurmayacak.

## Product Principles

1. Kişisel kullanım sınırında kal: DRM bypass yok, indirilen dosya yalnızca ürün sahibinin kendi dinlemesi içindir.
2. Önce Windows + Android'de çalış, iOS'u ertele.
3. Önce arama ve liste akışı kusursuz olsun, çalma ikinci planda değil ama sade kalsın.
4. Kişisel hız > genelleme: tek kullanıcılı basit çözümler tercih edilir.
5. Em dash ve tire yasak projede. Gözüne çarpan olursa kaldır.
