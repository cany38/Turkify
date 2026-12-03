# Turkify

Turkify is my personal music app for Windows, macOS, Linux, Android and iPhone. It runs on your own computer or phone, and your library, likes and settings stay there.

[![Windows Download](https://img.shields.io/badge/Windows_Download-0078D4?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iI2ZmZmZmZiI%2BPHBhdGggZD0iTTIgMmg5LjV2OS41SDJWMnptMTAuNSAwSDIydjkuNWgtOS41VjJ6TTIgMTIuNWg5LjVWMjJIMnYtOS41em0xMC41IDBIMjJWMjJoLTkuNXYtOS41eiIvPjwvc3ZnPg%3D%3D)](https://github.com/cany38/Turkify/releases/latest/download/Turkify-Windows-Setup.exe) [![Android Download](https://img.shields.io/badge/Android_Download-3DDC84?style=for-the-badge&logo=android&logoColor=white)](https://github.com/cany38/Turkify/releases/latest/download/Turkify-Android.apk)

[![Linux Download](https://img.shields.io/badge/Linux_Download_(.deb)-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/cany38/Turkify/releases/latest/download/Turkify-linux-x64.deb) [![Linux AppImage](https://img.shields.io/badge/Linux_AppImage-FFA726?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/cany38/Turkify/releases/latest/download/Turkify-linux-x64.AppImage)

[![macOS Apple Silicon](https://img.shields.io/badge/macOS_Apple_Silicon-6E6E73?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/cany38/Turkify/releases/latest/download/Turkify-macos-arm64.dmg) [![macOS Intel](https://img.shields.io/badge/macOS_Intel-86868B?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/cany38/Turkify/releases/latest/download/Turkify-macos-x64.dmg)

[![iPhone Download (.ipa)](https://img.shields.io/badge/iPhone_Download_(.ipa)-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/cany38/Turkify/releases/latest/download/Turkify-iOS-unsigned.ipa) [![SideStore / AltStore Source](https://img.shields.io/badge/SideStore_%2F_AltStore_Source-1C1C1E?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/cany38/Turkify/releases/latest/download/source.json)

> [!NOTE]
> You'll need a password to use Turkify. If you want to try it, email me at [canyildizted2@gmail.com](mailto:canyildizted2@gmail.com) and I'll send access to you.

## What it looks like

![Home](docs/screenshots/01-home-most-played.png)

Home collects your most played playlists and your liked songs, with the player bar pinned to the bottom on every page.

### Search

![Search](docs/screenshots/02-search-results.png)

That search page searches your local files, YouTube and Spotify at the same time. Each row wears a badge showing where it came from with its sound quality badge, and each song downloads on its own to your local. 

### Equalizer

![Equalizer](docs/screenshots/03-settings-equalizer.png)

You can set your own eqo with 8 bands, 60 Hz to 12 kHz. Presets cover the usual suspects: Flat, Bass Boost, Vocal, Treble, plus one called Pastel Ghost. Drag a band down to cut, up to boost. App will remember your eqo and apply to every song.

### Remix

![Remix](docs/screenshots/04-remix-slowed-reverb.png)

There's 3 quick remix profiles: "Normal" "Slowed + Reverb" "Sped Up" with three sliders underneath for speed, reverb and bass boost. Remix won't lower the quality of the music so you can set freely. Reset button keep it as that song's default, and download button downloads the remix version to your local device.

Another good thing is, if you set a remix to a song and click to "Set as default" button, app will always use that remix when that music opens.

### Playlist

![Playlist](docs/screenshots/05-playlist-detail.png)

Cover up top, song count and total runtime next to it, a search box when the list gets long. Rows you already downloaded carry their codec and bitrate.

### Language and audio format

![Settings](docs/screenshots/06-settings-language-audio.png)

You can choose 3 languages to use the app: Turkish, Azerbaijani, English. Same page decides the codec for playback and future downloads, Opus packing more quality into the same file size while AAC is better on iPhones.

### Import from Spotify and YouTube

![Import](docs/screenshots/07-import-playlist.png)

Paste a public playlist link. Turkify keeps the name, the cover and the track list, no login on either side. Files don't come down by themselves. You grab them row by row, later, whenever. 

Note: Private lists are invisible to the app, so make them public first.

## Install

Grab the file for your system from the buttons above or from the [Releases](https://github.com/cany38/Turkify/releases) page. Everything Turkify needs (FFmpeg, yt-dlp and the rest) comes inside, so there's nothing else to install.

- Windows 10 or 11: run `Turkify-Windows-Setup.exe`. It installs for your user only and doesn't ask for admin rights. The installer isn't signed, so Windows SmartScreen may stop it the first time; click "More info", then "Run anyway". You can remove Turkify later from the Windows Apps list.
- macOS: download `Turkify-macos-arm64.dmg` (Apple Silicon M1–M4) or `Turkify-macos-x64.dmg` (Intel), open it and drag `Turkify.app` to Applications. The app isn't signed with a paid Apple Developer certificate, so if macOS blocks the first launch, run `xattr -cr /Applications/Turkify.app` in Terminal and open it normally.
- Linux: on Ubuntu or Debian install the package with `sudo apt install ./Turkify-linux-x64.deb`. On anything else, make the AppImage executable with `chmod +x Turkify-linux-x64.AppImage` and run it.
- Android 8 or newer (64 bit ARM phones): open `Turkify-Android.apk` and let your browser or file manager install apps when Android asks.
- iPhone (iOS 15 or newer, free sideload): add the SideStore / AltStore source URL `https://github.com/cany38/Turkify/releases/latest/download/source.json` in SideStore or AltStore and tap Install (or download `Turkify-iOS-unsigned.ipa` and install over USB with Sideloadly using your own Apple ID).

The first time Turkify opens, it asks for that password. You only enter it once.

Your songs live in `Music\Turkify` on Windows, `~/Music/Turkify` on macOS and `~/.local/share/Turkify` on Linux. App data sits in `%APPDATA%\Turkify` on Windows and `~/Library/Application Support/Turkify` on macOS. Installing a newer version over the old one keeps all of it, and desktop builds include a signed in-app updater under Settings.

## Warnings

- Personal use only. No DRM bypass in here, so only pull down stuff you actually have the right to use.
- Closing the window closes Turkify completely. Nothing keeps running in the background.
- Search and downloads phone third party services, which is how a Spotify match can resolve to YouTube audio.
- Keys and preferences live in the app's own storage. No vault there.
- Screenshots show a sample library, not a real collection.

## License

Turkify is free for personal, noncommercial use under the [PolyForm Noncommercial License 1.0.0](LICENSE). Selling it or using it to make money isn't allowed.
