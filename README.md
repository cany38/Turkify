# Turkify for macOS

Turkify is a personal music app that runs in your browser. The macOS package supports Intel and Apple Silicon Macs and includes FFmpeg, ffprobe, Deno, yt-dlp, spotDL, spotapi and the app's npm packages.

## Requirements

Install 64-bit [Node.js](https://nodejs.org) 22 or newer and 64-bit [Python](https://www.python.org/downloads/macos/) 3.12 before running setup. Use Python 3.12 specifically. The bundled wheel files are built for that version and are incompatible with Python 3.13 and 3.14.

Homebrew is optional. The official `.pkg` installers for Node.js and Python work for this setup.

## Setup

1. Place the `Turkify Mac` folder somewhere permanent and writable inside your user folder.
2. Open Terminal, type `cd `, drag the folder into the Terminal window and press Enter.
3. Run setup:

   ```sh
   bash Setup.command
   ```

Setup checks the SHA-256 hashes of the bundled dependency files, selects the tools for your Mac's processor, creates a local `.venv`, installs the npm packages offline and builds the app for production.

Bundled dependencies install without internet access. Online search and downloads still need a connection.

When setup finishes, double-click the generated `Turkify.app`. If you move the folder later, run `Stop.command` first and repeat `Setup.command` in the new location. Keep `Turkify.app` with the rest of the folder.

## Starting and stopping

Open `Turkify.app` or run `bash Launcher.command`. Your browser opens at `http://127.0.0.1:3401`, and Terminal does not stay open. To reach Turkify from a phone on the same Wi-Fi, run `bash Lan.command` instead. It prints a pairing URL for the phone; the iPhone steps live in the `turkify ios` folder.

To stop the server, use `Stop.command` or `bash Stop.command`. Closing the browser tab leaves it running. If port 3401 is occupied, the launcher leaves the other process alone, so close the previous Turkify instance or the app using that port before trying again.

`Turkify.app` is unsigned and has not been notarized by Apple. If you trust its source, right-click it in Finder and choose Open. Keep system security enabled.

If transferring the files removed their execute permissions, restore them with:

```sh
chmod u+x Setup.command Launcher.command Stop.command
```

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

Share the complete, unused `Turkify Mac` package. After setup, `.venv`, `app/node_modules`, `app/.next`, `.runtime` and `Turkify.app` belong to your local installation. Exclude those generated files and any personal data when sharing a used copy.

## License

See [LICENSE](LICENSE) for the license terms.
