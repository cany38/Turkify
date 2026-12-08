# Turkify for macOS

Turkify is a local personal music app with a native Rust/Tauri shell, a static React UI and Rust API endpoints. AUTO does not start Node.js, Next.js, npm or port 13410. The local UI/API listener is **127.0.0.1:3402**.

## Package status

The supported application is the native `Turkify.app` built from `desktop/`. This source tree does not include a prebuilt `.app` or `.dmg`; producing them requires macOS/Xcode and the macOS tool payload. See [`desktop/BUILD-MAC.md`](desktop/BUILD-MAC.md) for exact steps.

The existing `Launcher.command`, `Setup.command`, `Stop.command`, `install_requirements.command` and `update.command` files are preserved as the **legacy browser/Next.js path**. They are not the AUTO architecture and are not the primary way to start a new native package.

## Requirements

- macOS with WKWebView.
- The native package's bundled ffmpeg/ffprobe, Deno and Python tools. The source build does not claim that this payload exists yet.
- Node.js and npm are build-time tools only; they are not runtime prerequisites for the native app.

## Start and stop

After building on a Mac, open:

```text
desktop/target/release/bundle/macos/Turkify.app
```

The app attaches to an existing local instance rather than starting a second listener. Closing the window stops only child processes owned by that shell. `Stop.command` belongs to the legacy path.

The app is unsigned and not notarized by default. Keep system security enabled; if you trust a locally built app, use Finder's normal **Open** flow. Optional signing and notarization are documented in `desktop/BUILD-MAC.md`.

## Data and migration

Default mutable state:

```text
~/Library/Application Support/Turkify
```

Default songs and videos:

```text
~/Music/Turkify
```

`TURKIFY_DATA_DIR` redirects all variable writes to that folder; media then lives in `Musics/` below it. `TURKIFY_TOOLS_DIR` overrides the tool root. WKWebView data belongs to bundle identifier `com.cany38.turkify.desktop` under `~/Library/WebKit`, `~/Library/Caches` and `~/Library/HTTPStorages`.

Migration checks legacy `turkify mac` and `Turkify` folders under Desktop, Downloads and Documents, plus the old application folder. It is one-time, SHA-256 verified, non-destructive and never overwrites destination files. `migration-v1.json` prevents a second import.

## Delete user data

Settings contains a separate danger zone after server controls. Two explicit confirmations stop active work, delete user data and queue WKWebView profile cleanup for the next launch. Partial deletion failures are reported; the program and installation folder are preserved.

## Development

```sh
cd app
npm ci
npx tsc --noEmit
npm test
npm run desktop:build
cd ../desktop
npx --yes --package=@tauri-apps/cli@2.12.6 tauri build
```

Vite writes `app/dist-desktop`; AUTO serves those static files and the Rust API. Playwright accepts `TURKIFY_TEST_PORT` without changing the production default.

## Privacy

The server binds to loopback. Search and download features contact third-party services only when used. The clean source/release excludes personal music, cookies, user API keys, signing material and browser profiles. Only download content you have permission to access.

## License

See [LICENSE](LICENSE).
