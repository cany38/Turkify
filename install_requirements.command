#!/bin/bash
# Turkify'in ihtiyac duydugu araclari kontrol eder, eksikleri kurar ve Setup.command'i calistirir.
# Launcher.command'a dokunmaz. Indirilen her dosya sabit surumdur ve SHA256 ile dogrulanir.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo 'macOS gerekli.'; exit 1; }
ROOT="$PWD"
# Setup.command ve launcher.py ayni arama yolunu kullanir; araclar burada bulunmali.
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/node@22/bin:/usr/local/bin:/usr/local/opt/node@22/bin:/usr/bin:/bin:/usr/sbin:/sbin"

NODE_PKG_URL='https://nodejs.org/dist/v22.23.2/node-v22.23.2.pkg'
NODE_PKG_SHA='0422d63395d28cad31d92a202b8a5ff76d3bf09f234786926622bde7fe2d7a89'
PY_PKG_URL='https://www.python.org/ftp/python/3.12.10/python-3.12.10-macos11.pkg'
PY_PKG_SHA='8373e58da4ea146b3eb1c1f9834f19a319440b6b679b06050b1f9ee3237aa8e4'

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

say() { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
fail() { printf '\nHATA: %s\n' "$*" >&2; exit 1; }
have_brew() { command -v brew >/dev/null; }

node_major() {
  if command -v node >/dev/null; then node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; else echo 0; fi
}

python_ok() {
  command -v python3.12 >/dev/null && python3.12 -c 'import venv, ensurepip' >/dev/null 2>&1
}

download() {
  local url="$1" sha="$2" out="$WORK/$3"
  say "Indiriliyor: $url" >&2
  curl -fL --retry 2 --silent --show-error -o "$out" "$url"
  if [[ "$(shasum -a 256 "$out" | cut -d' ' -f1)" != "$sha" ]]; then
    rm -f "$out"
    fail "SHA256 uyusmadi, dosya silindi: $3"
  fi
  printf '%s' "$out"
}

install_pkg() {
  say 'Mac sifren istenecek (yazarken ekranda gorunmez).'
  sudo /usr/sbin/installer -pkg "$1" -target /
}

echo 'Turkify gereksinim kontrolu'

step 'Node.js 22+'
if (( $(node_major) >= 22 )); then
  say "Hazir (v$(node_major))."
elif have_brew; then
  say 'Homebrew ile kuruluyor.'
  brew install node@22
else
  pkg="$(download "$NODE_PKG_URL" "$NODE_PKG_SHA" node.pkg)"
  install_pkg "$pkg"
fi
(( $(node_major) >= 22 )) || fail 'Node.js 22 bulunamadi. Eski bir Node kurulumu onde olabilir; README.md dosyasina bak.'

step 'Python 3.12'
if python_ok; then
  say 'Hazir.'
elif have_brew; then
  say 'Homebrew ile kuruluyor.'
  brew install python@3.12
else
  pkg="$(download "$PY_PKG_URL" "$PY_PKG_SHA" python.pkg)"
  install_pkg "$pkg"
  # python.org surumu kendi sertifika paketini ayrica kurar.
  cert='/Applications/Python 3.12/Install Certificates.command'
  if [[ -f "$cert" ]]; then sudo /bin/bash "$cert" >/dev/null 2>&1 || say 'Sertifika adimi atlandi.'; fi
fi
python_ok || fail 'Python 3.12 bulunamadi.'

step 'FFmpeg ve Deno'
if [[ -f vendor/SHA256.json ]]; then
  say 'Paketle birlikte geliyor (vendor), ayrica kurulum gerekmez.'
else
  missing=()
  for tool in ffmpeg ffprobe deno; do command -v "$tool" >/dev/null || missing+=("$tool"); done
  if (( ${#missing[@]} == 0 )); then
    say 'Hazir.'
  elif have_brew; then
    say "Homebrew ile kuruluyor: ${missing[*]}"
    brew install ffmpeg deno
  else
    fail "Eksik: ${missing[*]}. Bu kopyada vendor klasoru yok; Homebrew kurup (https://brew.sh) tekrar dene."
  fi
fi

step 'Dosya izinleri'
# Windows'ta hazirlanan veya internetten inen kopyada calistirma izni ve karantina isareti sorun cikarir.
chmod u+x ./*.command
xattr -dr com.apple.quarantine "$ROOT" 2>/dev/null || true
say 'Tamam.'

step 'Setup.command'
bash ./Setup.command

printf '\nHer sey hazir. Turkify artik Turkify.app veya Launcher.command ile acilabilir.\n'
# Guncelleyici kendi sorusunu sorar; o cagirdiginda burada sorulmaz.
[[ -n "${TURKIFY_SKIP_LAUNCH_PROMPT:-}" ]] && exit 0
read -r -p 'Turkify simdi acilsin mi? (E/h) ' answer || answer=h
if [[ ! "$answer" =~ ^[hHnN] ]]; then
  if [[ -d Turkify.app ]]; then open Turkify.app; else bash ./Launcher.command; fi
fi
