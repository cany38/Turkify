# Turkify for Linux

Turkify is a local personal music app with a native Rust/Tauri shell and a static React UI. It does not run Node, Next.js or npm at runtime. The app listens on **127.0.0.1:3402** for the UI and its local Rust API.

## Packages

Three runnable forms are produced:

- `Turkify_1.6.1_amd64.AppImage` — portable AppImage.
- `Turkify_1.6.1_amd64.deb` — Debian/Ubuntu package.
- `app/` — portable folder containing `turkify-desktop`, the static UI, and bundled tools.

The AppImage/deb were extracted and exercised in a fake root during the build; this build did **not** install or uninstall either package on the real system.

## Requirements

- Ubuntu 24.04 / x86-64.
- WebKitGTK 4.1 and GTK 3 runtime libraries. The deb declares `libwebkit2gtk-4.1-0` and `libgtk-3-0`.
- System `python3` 3.12 for the bundled Python wrapper. Required Python packages are already inside `tools/python/site-packages`; the .deb declares `python3 (>= 3.12)`.
- FUSE 2 for the AppImage: `libfuse2t64` on Ubuntu 24.04 (or `libfuse2` on older releases). Without FUSE run `./Turkify_1.6.1_amd64.AppImage --appimage-extract-and-run`.
- A working Wayland or X11 desktop. WSLg works for native GUI startup.

FFmpeg 4.4 static, Deno 2.9.7 and the Python package tree are bundled under `app/tools/`.

## Start

AppImage:

```sh
chmod +x Turkify_1.6.1_amd64.AppImage
./Turkify_1.6.1_amd64.AppImage
```

Portable folder:

```sh
./app/Launcher.sh
```

The launcher resolves symlinks, starts the native binary from its own folder and attaches to an already running local instance instead of starting a second server.

To stop a running copy:

```sh
./app/Stop.sh
```

The desktop entry can be used by pointing your application launcher at `app/turkify-linux.desktop` or `Launcher.sh`.

## Data

Mutable state lives under:

```text
$XDG_DATA_HOME/Turkify
```

or, when `XDG_DATA_HOME` is unset:

```text
$HOME/.local/share/Turkify
```

Songs and videos are in `Musics/` below that folder. Runtime tokens, logs and the WebKit profile are in `.runtime/`.

Tests and development can redirect writes with `TURKIFY_DATA_DIR`; bundled tools can be overridden with `TURKIFY_TOOLS_DIR`. Python can be overridden with `TURKIFY_PYTHON`.

Migration from legacy Linux `Desktop/Turkify`, `Downloads/Turkify`, `Documents/Turkify` and an old app-root `Musics` folder is one-time, hash verified, non-destructive and never overwrites an existing destination. Windows and Beta data are not touched.

## Delete user data

Settings contains a separate **Tehlikeli bölge** section after the server controls. It requires an orange warning followed by a red confirmation. The operation stops active downloads/remixes/transfers, permanently removes user data on Linux (there is no Recycle Bin step in this Linux build), preserves the binary and app files, and cleans the WebKit profile on the next launch. A pending profile deletion is retried and is never reported as successful when it fails.

## Development build

Use the existing Ubuntu 24.04 Rust/Tauri/WebKitGTK toolchain. The campaign used:

```sh
cd app
npm install
npx tsc --noEmit
npm test
npm run desktop:build

cd ../desktop
npx --yes --package=@tauri-apps/cli@2.12.6 tauri build
```

The static UI is built by Vite into `app/dist-desktop`; AUTO serves that bundle directly. Node/npm are build-time tools only.

## Privacy

The server binds to loopback only. Search/download features contact third-party services when used, using local API keys or cookies you configure. The package contains no personal library, cookies, API keys or signing material. Only fetch content you have rights to.

## License

See [LICENSE](LICENSE).
