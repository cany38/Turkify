# Turkify for macOS

Turkify is a personal music app that opens in your browser. The macOS package supports Intel and Apple Silicon Macs. It is a small download: setup fetches FFmpeg, ffprobe, Deno, yt-dlp, spotDL, spotapi and the app's npm packages at fixed versions, so the first setup needs an internet connection.

## Requirements

Install 64-bit [Node.js](https://nodejs.org) 22 or newer and 64-bit [Python](https://www.python.org/downloads/macos/) 3.12 before running setup, or let `install_requirements.command` install them. Use Python 3.12 specifically. The pinned Python packages are built for that version.

Homebrew is optional. The official `.pkg` installers for Node.js and Python work for this setup.

## Setup

1. Place the `Turkify Mac` folder somewhere permanent and writable inside your user folder.
2. Open Terminal, type `cd `, drag the folder into the Terminal window and press Enter.
3. Run the requirements installer:

   ```sh
   bash install_requirements.command
   ```

   It installs Node.js 22 and Python 3.12 when they are missing, through Homebrew if you have it or the official `.pkg` installers otherwise (your Mac password is requested for those). Each download is a pinned version checked against its SHA-256 hash. It then restores the execute permissions, clears the download quarantine flag on this folder and runs `Setup.command` for you. If Node.js and Python are already installed, `bash Setup.command` alone does the same job.

Setup downloads FFmpeg, ffprobe and Deno for your Mac's processor and checks each one against a fixed SHA-256 hash, creates a local `.venv`, installs the Python packages at the exact versions in `requirements-lock.txt`, installs the npm packages from `app/package-lock.json` and builds the app for production.

A full package that still carries a `vendor` folder installs the same versions without internet access.

When setup finishes, double-click the generated `Turkify.app`. If you move the folder later, run `Stop.command` first and repeat `Setup.command` in the new location. Keep `Turkify.app` with the rest of the folder.

## Starting and stopping

Open `Turkify.app` or run `bash Launcher.command`. Your browser opens at `http://127.0.0.1:3401`, and Terminal does not stay open. To reach Turkify from a phone on the same Wi-Fi, open Settings and turn on the sharing switch: it starts a read-only gateway and shows the pairing URL; the iPhone steps live in the `turkify ios` folder.

To stop the server, use `Stop.command` or `bash Stop.command`. Closing the browser tab leaves it running. If port 3401 is occupied, the launcher leaves the other process alone, so close the previous Turkify instance or the app using that port before trying again.

`Turkify.app` is unsigned and has not been notarized by Apple. If you trust its source, right-click it in Finder and choose Open. Keep system security enabled.

If transferring the files removed their execute permissions, restore them with:

```sh
chmod u+x Setup.command Launcher.command Stop.command
```

## Updating

When you receive a newer Turkify package, unzip it anywhere and run `bash update.command` from the NEW folder (or double-click it). It finds your existing install through the running server, Spotlight or your home folder, or asks you to pick it. It then stops that copy, writes the new code over it in place and runs `install_requirements.command`, which rebuilds the app. Your library in `~/Library/Application Support/Turkify`, `.runtime` (pairing tokens), `.env` files and `.venv` are never written. The folder and port stay the same, so `Turkify.app` and browser storage keep working. Data files are checked before and after. A previous offline `vendor` folder is moved to the backup when the new package has none. If the rebuild fails, every changed code file (and the previous `vendor` folder) is restored from `.runtime/update-backup`. Delete the new folder afterwards.

## Data and privacy

The clean distribution excludes music, likes, playlists, listening history, API keys, `.env` files, Windows user paths and browser profiles. App data stays on your Mac under `~/Library/Application Support/Turkify`.

Preferences and optional API keys may remain in browser storage. That storage is not an encrypted vault.

The server binds to a loopback address accessible only from your computer. Search and downloads contact third-party services, and a Spotify match may use audio from YouTube. Only use and download content you have permission to access.

## Troubleshooting

Run `bash Stop.command` first. To see server errors directly in Terminal, start it in the foreground:

```sh
cd app
export PATH="../.venv/bin:../vendor/$(uname -m | sed 's/x86_64/darwin-x64/;s/arm64/darwin-arm64/')/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
export TURKIFY_PYTHON="$(cd ../.venv/bin && pwd)/python3"
npm start
```

Press Ctrl+C to stop it. If setup is broken, run `Setup.command` again to repair the installation without deleting your music data.

## Sharing

Share the complete, unused `Turkify Mac` package. After setup, `.venv`, `vendor`, `app/node_modules`, `app/.next`, `.runtime` and `Turkify.app` belong to your local installation. Exclude those generated files and any personal data when sharing a used copy.

## License

See [LICENSE](LICENSE) for the license terms.
