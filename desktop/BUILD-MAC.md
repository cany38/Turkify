# macOS derlemesi

Gerçek `.app` ve `.dmg` yalnız macOS üzerinde, Apple SDK/Xcode ile üretilir. Windows veya WSL'deki `cargo check` derleme/bağlama ve macOS paketi değildir.

## 1. Araç zinciri

1. Xcode Command Line Tools:

   ```sh
   xcode-select --install
   ```

2. Rust ve iki hedef:

   ```sh
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   source "$HOME/.cargo/env"
   rustup target add aarch64-apple-darwin x86_64-apple-darwin
   ```

3. Node.js/npm ve kampanyada sabitlenen Tauri CLI **2.12.6**. CLI build komutunda sürümü açıkça verilir.

## 2. Statik arayüz

```sh
cd "/path/to/turkify mac/app"
npm ci
npx tsc --noEmit
npm test
npm run desktop:build
```

`desktop:build`, Vite **8.3.5** ve `@vitejs/plugin-react` **6.1.1** ile `app/dist-desktop/index.html` ve varlıklarını üretir. Node/npm AUTO runtime'a girmez.

## 3. macOS araç paketi

`desktop/payload/` gitignore kapsamındadır; boş yer tutucu gerçek araç paketi değildir. Bir Mac'te şu düzeni doldurun:

```text
desktop/payload/app/package.json
desktop/payload/app/dist-desktop/
desktop/payload/app/scripts/
desktop/payload/tools/ffmpeg/ffmpeg
desktop/payload/tools/ffmpeg/ffprobe
desktop/payload/tools/deno/deno
desktop/payload/tools/python/python
desktop/payload/tools/python/site-packages/
```

Kaynaklar ve sürümler, mevcut `scripts/offline-setup.py` ve `requirements-lock.txt` pinleridir:

- ffmpeg/ffprobe: `eugeneware/ffmpeg-static` release **b6.1.1**, `darwin-arm64` veya `darwin-x64`; indirilen dosyalar mevcut scriptteki SHA-256 değerleriyle doğrulanır.
- Deno **2.9.6**: npm `@deno/darwin-arm64` veya `@deno/darwin-x64` paketi; arşiv ve binary hash'i scriptte sabittir.
- Python **3.12** ve `requirements-lock.txt`: yt-dlp **2026.10.26**, spotDL **4.4.4**, spotapi **1.2.8** ve kilitli bağımlılıklar.
- `app/package.json`, `app/dist-desktop` ve `app/scripts` yukarıdaki `payload/app` karşılığına kopyalanır.

Bu düzen Linux `payload/app` + `payload/tools` kaynak eşlemesinin macOS karşılığıdır. Linux binary'lerini kopyalamayın; her binary macOS mimarisine uygun olmalıdır. Bu turda araç paketi oluşturulmadı ve çalıştırılmadı.

## 4. `.app` / `.dmg`

```sh
cd "/path/to/turkify mac/desktop"
npx --yes --package=@tauri-apps/cli@2.12.6 tauri build
```

Tipik çıktılar:

```text
target/release/bundle/macos/Turkify.app
target/release/bundle/dmg/Turkify_0.1.0_aarch64.dmg
target/release/bundle/dmg/Turkify_0.1.0_x64.dmg
```

Belirli mimari için örnek:

```sh
npx --yes --package=@tauri-apps/cli@2.12.6 tauri build --target aarch64-apple-darwin
npx --yes --package=@tauri-apps/cli@2.12.6 tauri build --target x86_64-apple-darwin
```

Bu komutlar bu turda çalıştırılmadı. İmzasız paket Gatekeeper uyarısı gösterebilir; sistem korumasını kapatmayın.

## 5. İsteğe bağlı imza ve notarization

Kendi Apple Developer kimlik ve profilinizle, imza malzemesini depoya koymadan:

```sh
codesign --deep --force --options runtime --sign "Developer ID Application: YOUR NAME (TEAMID)" target/release/bundle/macos/Turkify.app
xcrun notarytool submit Turkify.dmg --apple-id "you@example.com" --team-id "TEAMID" --password "@keychain:AC_NOTARY" --wait
xcrun stapler staple target/release/bundle/macos/Turkify.app
```

Gerçek imza/notarization bu turda yapılmadı ve PASS olarak yazılmamalıdır.
