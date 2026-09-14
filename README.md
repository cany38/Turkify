# Turkify for Windows

Turkify is a personal music app for searching songs, managing likes and playlists, and playing your own audio files. It runs in your browser. There is no Electron build or installation wizard.

## Setup

Keep the application folder somewhere permanent where your account can write files.

1. Install [Node.js](https://nodejs.org) 22 or newer.
2. Install [Python](https://www.python.org/downloads/windows/) 3.12 or newer and select `Add python.exe to PATH` during installation.
3. Install the Python tools:

   ```powershell
   python -m pip install "yt-dlp[default]" spotdl spotapi
   ```

4. Install [FFmpeg](https://ffmpeg.org/download.html) and Deno, then add them to PATH.
5. Double-click `Launcher.bat`.

The first launch downloads the npm packages and opens `http://localhost:3400` in your browser. Local audio support depends on the formats your browser can play.

## Starting and stopping

Open Turkify with `Launcher.bat`. To stop the server, run `Durdur.bat` or use the Server section at the bottom of Settings, even if you've already closed the browser tab. To reach Turkify from a phone on the same Wi-Fi, start it with `Lan.bat` instead. It prints a pairing URL for the phone; the iPhone steps live in the `turkify ios` folder.

Closing the tab leaves the server running. Chrome's install icon in the address bar lets you open Turkify in its own app window.

## Data and privacy

The clean distribution starts with an empty library. It excludes music, likes, playlists, listening history, API keys, `.env` files and browser profiles.

Music is stored in `Musics/`. Preferences and optional API keys are kept in browser storage.

After using the app, exclude the contents of `Musics`, `app/node_modules`, `app/.next`, `.runtime` and `.venv` before sharing your copy.

## License

See [LICENSE](LICENSE) for the license terms.
