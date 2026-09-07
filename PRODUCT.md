# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Öncelikle ürün sahibi kendisi: Windows PC ve Android telefonda, localhost'ta kullanan tek kişilik kişisel kullanım. Arayüz dili Türkçe (oturum dilinden çıkarıldı, henüz açıkça onaylanmadı).

## Product Purpose

Spotify benzeri kişisel müzik uygulaması: şarkı arama, playlist/like yönetimi ve çalma hissini legal sınırlar içinde sunmak. Başarı = Windows + Android'de hızlı arama + liste + çalma deneyimi, telif/ToS ihlali olmadan.

## Positioning

İndirme/rip vaat eden converter sitelerinin tersine Turkify ses dosyası indirme ya da DRM bypass yapmaz; resmi metadata + kısa preview ve kullanıcının kendi dosyalarıyla aynı Spotify hissini verir.

## Operating Context

Windows'ta `app/` içinde Next.js dev server (localhost), Android'de aynı uygulamanın PWA olarak "Ana ekrana ekle" ile kullanılması. iOS en son fazda, yine PWA yoluyla. Dağıtım/store yok.

## Capabilities and Constraints

Kapsam (v1, onaylı): Spotify araması (isim, sanatçı, kapak) + playlist/like + 30sn preview çalma + kullanıcının kendi ses dosyalarını çalma.
Sabit kısıt: Spotify/YouTube'dan MP3 indirme, rip, DRM bypass yok.
Teknik durum: `app/` Next.js 16 + React 19 + Tailwind 4 iskeleti mevcut, Spotify anahtarı yok — bu yüzden gerçek API yerine mock veri ile başlanacak.

## Brand Commitments

İsim: Turkify. Logo, sesli kimlik ya da bağlayıcı marka varlığı yok.

## Evidence on Hand

Gerçek içerik/veri yok. Spotify API anahtarı yok, lisanslı müzik arşivi yok — bu yüzden mock şarkı verisi kullanılacak ve gelecek çalışmalar bunu uydurma içerikle doldurmayacak.

## Product Principles

1. Önce legal kal: emin olunmayan her ses kaynağı dışarıda kalır.
2. Önce Windows + Android'de çalış, iOS'u ertele.
3. Önce arama ve liste akışı kusursuz olsun, çalma ikinci planda değil ama sade kalsın.
4. Kişisel hız > genelleme: tek kullanıcılı basit çözümler tercih edilir.
5. Em dash ve tire yasak projede. Gözüne çarpan olursa kaldır.
