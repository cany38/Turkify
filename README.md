# Turkify for Windows

Turkify is a personal music app for searching songs, managing likes and playlists, and playing your own audio files. It runs in your browser. There is no Electron build or installation wizard.

## Setup

Keep the application folder somewhere permanent where your account can write files.

Quick setup: double-click `install_requirements.bat`. It checks Node.js 20.9+ (22+ recommended), Python 3.12+, the Python tools (yt-dlp, spotdl, spotapi), FFmpeg, Deno and the WebView2 Runtime, and installs whatever is missing except WebView2: the browser version does not need it, and the native shell reports it if absent. The Node.js installer asks for administrator approval; everything else installs for your account only. FFmpeg and Deno go to `%USERPROFILE%\.spotdl`, where Turkify looks for them first. Every download is a pinned version checked against its SHA-256 hash. It is safe to run again: tools that are already present are left alone and only yt-dlp is updated.

To set it up by hand instead:

1. Install [Node.js](https://nodejs.org) 20.9 or newer (22+ recommended).
2. Install [Python](https://www.python.org/downloads/windows/) 3.12 or newer and select `Add python.exe to PATH` during installation.
3. Install the Python tools:

   ```powershell
   python -m pip install "yt-dlp[default]" spotdl spotapi
   ```

4. Install [FFmpeg](https://ffmpeg.org/download.html) and Deno, then add them to PATH.
5. Double-click `Launcher.bat`.

The first launch downloads the npm packages and opens `http://localhost:3400` in your browser. Local audio support depends on the formats your browser can play.

## Starting and stopping

Open Turkify with `Launcher.bat`. To stop the server, run `Durdur.bat` or use the Server section at the bottom of Settings, even if you've already closed the browser tab. To reach Turkify from a phone on the same Wi-Fi, open Settings and turn on the sharing switch: it starts a read-only gateway and shows the pairing URL; the iPhone steps live in the `turkify ios` folder.

Closing the tab leaves the server running. Chrome's install icon in the address bar lets you open Turkify in its own app window.

## Updating

When you receive a newer Turkify package, unzip it anywhere (Downloads is fine) and double-click `update.bat` inside the NEW folder. It finds your existing install through its desktop shortcut or the running app, or asks you to pick the old folder. It then stops that copy and writes the new code files over it in place. `Musics` (songs, likes, playlists, history), `.runtime` (the app window's saved settings and API keys, pairing tokens), `.env` files and device pairings are never written. Because the folder and port stay the same, your shortcut and everything in browser storage keep working. It checks those data files before and after and reports any difference. If installing packages fails, every changed code file is restored from `.runtime/update-backup`. Delete the new folder afterwards; Turkify keeps running from its old location. `turkify-version.json` shows which version a folder holds.

## Data and privacy

The clean distribution starts with an empty library. It excludes music, likes, playlists, listening history, API keys, `.env` files and browser profiles.

Music is stored in `Musics/`. Preferences and optional API keys are kept in browser storage.

After using the app, exclude the contents of `Musics`, `app/node_modules`, `app/.next`, `.runtime` and `.venv` before sharing your copy.

## License

See [LICENSE](LICENSE) for the license terms.
