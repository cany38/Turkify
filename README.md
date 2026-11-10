# Turkify for Linux

Turkify is a personal music app that opens in your browser. The Linux package follows the macOS one, same Next.js app and same local server with shell scripts in place of Finder launchers. It runs on 64-bit Intel/AMD and ARM machines.

This package was put together on Windows. The layout copies the macOS beta, with the port moved to 3402 and the data folder moved to the XDG location, but no real Linux run has happened yet.

## Requirements

Install Node.js 22 or newer, Python 3.12, FFmpeg and Deno before running setup. Use Python 3.12 specifically, with the venv module available. On Debian and Ubuntu that means the python3.12-venv package alongside it.

A browser and xdg-open handle the auto-open step.

## Setup

1. Put the `turkify linux` folder somewhere permanent and writable inside your home directory.
2. Open a terminal there and run:

   ```sh
   bash install_requirements.sh
   ```

   It installs whatever is missing and then runs `Setup.sh` for you. Node.js 22, Python 3.12 (through [uv](https://github.com/astral-sh/uv)) and Deno go under `~/.local` without sudo, and each download is a pinned version checked against its SHA-256 hash. FFmpeg comes from your distribution's package manager, so sudo may ask for your password. If `~/.local/bin` is not on your PATH yet, the script adds it to `~/.profile`; log out and back in once so the desktop shortcut sees it. If everything is already installed, `bash Setup.sh` alone does the same job.

   Setup creates a local `.venv`, installs the npm packages, downloads the Python tools and builds the app for production. Your system Python stays untouched.
3. If a `vendor/` bundle ships with the folder, setup verifies its SHA-256 manifest and installs fully offline, and without the bundle it pulls from the network instead.

When setup finishes, start the app with `./Launcher.sh` or double-click `turkify-linux.desktop`. If you move the folder later, run `./Stop.sh` first and repeat setup in the new place.

## Starting and stopping

Run `./Launcher.sh` from the folder. Your browser opens at `http://127.0.0.1:3402` and the terminal returns right away. To reach Turkify from a phone on the same Wi-Fi, open Settings and turn on the sharing switch: it starts a read-only gateway and shows the pairing URL; the iPhone steps live in the `turkify ios` folder.

To stop the server, run `./Stop.sh`. Closing the browser tab leaves it running. If port 3402 is taken, the launcher errors out instead of touching the other process, so stop the older copy yourself first.

Server output goes to `.runtime/server.log` in the folder. Read that file first when something fails silently.

## Updating

When you receive a newer Turkify package, unzip it anywhere and run `bash update.sh` from the NEW folder. It finds your existing install under your home folder or asks for its path. It then stops that copy, writes the new code over it in place and runs `install_requirements.sh`, which rebuilds the app. Your library in `~/.local/share/Turkify`, `.runtime` (pairing tokens), `.env` files and `.venv` are never written. The folder and port stay the same, so the desktop shortcut and browser storage keep working. Data files are checked before and after. If the rebuild fails, every changed code file is restored from `.runtime/update-backup`. Delete the new folder afterwards.

## Data and privacy

The clean distribution starts empty. No music, likes, playlists, history, API keys or `.env` files ship with it.

Your music and library live under `~/.local/share/Turkify` (or `$XDG_DATA_HOME/Turkify` when that variable is set), audio files in `Musics/`. Preferences and any API keys you type in may sit in this machine's browser storage, which is no encrypted vault.

The server binds to loopback only. Keep it that way. Search and downloads contact third-party services, and a Spotify match can resolve to YouTube audio. Only fetch content you hold rights to.

## Troubleshooting

Run `./Stop.sh` first. To see server errors directly in the terminal, start it in the foreground:

```sh
cd app
export PATH="../.venv/bin:$PATH"
export TURKIFY_PYTHON="$(cd ../.venv/bin && pwd)/python3"
npm start
```

Press Ctrl+C to stop it. Setup can run again without wiping music. A Node upgrade past a major version may call for a fresh setup.

## Sharing

Share the complete, unused folder. After setup, `.venv`, `app/node_modules`, `app/.next`, `.runtime` and `vendor/` belong to the local install. Exclude those generated files and any personal data when passing on a used copy.

## License

See [LICENSE](LICENSE) for the license terms.
