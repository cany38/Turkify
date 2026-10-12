#!/bin/bash
# Turkify'in ihtiyac duydugu araclari kontrol eder, eksikleri kurar ve Setup.sh'i calistirir.
# Launcher.sh'e dokunmaz. Node, Python ve Deno sudo istemeden ~/.local altina kurulur;
# yalnizca FFmpeg dagitimin paket yoneticisinden gelir. Indirmeler SHA256 ile dogrulanir.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ "$(uname -s)" == Linux ]] || { echo 'Linux gerekli.'; exit 1; }
ROOT="$PWD"
BIN="$HOME/.local/bin"
TOOLS="${XDG_DATA_HOME:-$HOME/.local/share}/turkify-tools"
LOGIN_PATH="$PATH"
mkdir -p "$BIN" "$TOOLS"
export PATH="$BIN:$PATH"

NODE_VERSION='22.23.2'
DENO_VERSION='2.9.7'
UV_VERSION='0.12.18'
case "$(uname -m)" in
  x86_64|amd64)
    NODE_ARCH='x64'; TRIPLE='x86_64-unknown-linux-gnu'
    NODE_SHA='d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307'
    DENO_SHA='c6527f24f4b16031d3ae4fa9f658d5f11534c8d84ce7dc8502420280919c3490'
    UV_SHA='89eadd7c76fc063887959510d5ba0ab1264dfd5f1143b925ddb73021a40acf16' ;;
  aarch64|arm64)
    NODE_ARCH='arm64'; TRIPLE='aarch64-unknown-linux-gnu'
    NODE_SHA='fff4078c5def658577f92c88db7db3bc0072924bfb93fe52c1e744a54e94abb8'
    DENO_SHA='c832298b1ad4422481334855f6003e0f54145762c5a134f20a489511d2f65bbf'
    UV_SHA='afb6291f3f0a6b4521fc67b947822506c41dde5b60d2189dd8f3695b2ac8c9e7' ;;
  *) echo "Desteklenmeyen islemci: $(uname -m)"; exit 1 ;;
esac

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

say() { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
fail() { printf '\nHATA: %s\n' "$*" >&2; exit 1; }

node_major() {
  if command -v node >/dev/null; then node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; else echo 0; fi
}

python_ok() {
  command -v python3.12 >/dev/null && python3.12 -c 'import venv, ensurepip' >/dev/null 2>&1
}

download() {
  local url="$1" sha="$2" out="$WORK/$3"
  say "Indiriliyor: $url" >&2
  if command -v curl >/dev/null; then
    curl -fL --retry 2 --silent --show-error -o "$out" "$url"
  else
    wget -q -O "$out" "$url"
  fi
  if [[ "$(sha256sum "$out" | cut -d' ' -f1)" != "$sha" ]]; then
    rm -f "$out"
    fail "SHA256 uyusmadi, dosya silindi: $3"
  fi
  printf '%s' "$out"
}

sudo_install() {
  local pm=''
  if command -v apt-get >/dev/null; then pm=apt
  elif command -v dnf >/dev/null; then pm=dnf
  elif command -v pacman >/dev/null; then pm=pacman
  elif command -v zypper >/dev/null; then pm=zypper
  else fail "Paket yoneticisi bulunamadi. Su paketi elle kur: $*"
  fi
  say 'Sistem paketi kuruluyor, sudo sifren istenebilir.'
  case "$pm" in
    apt) sudo apt-get update && sudo apt-get install -y "$@" ;;
    dnf) sudo dnf install -y "$@" ;;
    pacman) sudo pacman -S --needed --noconfirm "$@" ;;
    zypper) sudo zypper --non-interactive install "$@" ;;
  esac
}

echo 'Turkify gereksinim kontrolu'
command -v curl >/dev/null || command -v wget >/dev/null || sudo_install curl

step 'Node.js 22+'
if (( $(node_major) >= 22 )); then
  say "Hazir (v$(node_major))."
else
  archive="$(download "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz" "$NODE_SHA" node.tar.xz)"
  rm -rf "$TOOLS/node-v$NODE_VERSION-linux-$NODE_ARCH"
  tar -xJf "$archive" -C "$TOOLS"
  for exe in node npm npx; do ln -sf "$TOOLS/node-v$NODE_VERSION-linux-$NODE_ARCH/bin/$exe" "$BIN/$exe"; done
  hash -r
  say "Kuruldu: $TOOLS/node-v$NODE_VERSION-linux-$NODE_ARCH"
fi
(( $(node_major) >= 22 )) || fail "Node.js 22 bulunamadi. PATH'te daha eski bir node onde olabilir: $(command -v node)"

step 'Python 3.12'
if python_ok; then
  say 'Hazir.'
else
  # uv, dagitimda 3.12 paketi olmasa bile venv destekli bagimsiz bir Python 3.12 getirir.
  archive="$(download "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$TRIPLE.tar.gz" "$UV_SHA" uv.tar.gz)"
  mkdir -p "$TOOLS/uv"
  tar -xzf "$archive" -C "$TOOLS/uv" --strip-components=1
  export UV_PYTHON_INSTALL_DIR="$TOOLS/python"
  "$TOOLS/uv/uv" python install 3.12
  ln -sf "$("$TOOLS/uv/uv" python find --managed-python 3.12)" "$BIN/python3.12"
  hash -r
  say 'Kuruldu (uv ile).'
fi
python_ok || fail 'Python 3.12 bulunamadi.'

step 'FFmpeg'
if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then
  say 'Hazir.'
else
  if command -v dnf >/dev/null && ! command -v apt-get >/dev/null; then sudo_install ffmpeg-free; else sudo_install ffmpeg; fi
  command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null || fail 'FFmpeg kurulamadi.'
fi

step 'Deno'
if command -v deno >/dev/null; then
  say 'Hazir.'
else
  archive="$(download "https://github.com/denoland/deno/releases/download/v$DENO_VERSION/deno-$TRIPLE.zip" "$DENO_SHA" deno.zip)"
  mkdir -p "$TOOLS/deno-$DENO_VERSION"
  python3.12 -m zipfile -e "$archive" "$TOOLS/deno-$DENO_VERSION"
  chmod +x "$TOOLS/deno-$DENO_VERSION/deno"
  ln -sf "$TOOLS/deno-$DENO_VERSION/deno" "$BIN/deno"
  hash -r
  say "Kuruldu: $TOOLS/deno-$DENO_VERSION"
fi

step 'PATH'
# Launcher.sh ve masaustu kisayolu node/ffmpeg/deno'yu oturum PATH'inden bulur.
if [[ ":$LOGIN_PATH:" == *":$BIN:"* ]]; then
  say 'Hazir.'
elif grep -qs '.local/bin' "$HOME/.profile"; then
  say "~/.profile zaten $BIN ekliyor; bir kez oturumu kapatip acman yeterli."
else
  printf '\n# Turkify: kullanici araclari\n[ -d "$HOME/.local/bin" ] && PATH="$HOME/.local/bin:$PATH"\n' >> "$HOME/.profile"
  say "$BIN ~/.profile dosyasina eklendi; masaustu kisayolu icin bir kez oturumu kapatip ac."
fi

step 'Setup.sh'
chmod u+x ./*.sh
bash ./Setup.sh

printf '\nHer sey hazir. Turkify artik ./Launcher.sh veya turkify-linux.desktop ile acilabilir.\n'
# Guncelleyici kendi sorusunu sorar; o cagirdiginda burada sorulmaz.
[[ -n "${TURKIFY_SKIP_LAUNCH_PROMPT:-}" ]] && exit 0
read -r -p 'Turkify simdi acilsin mi? (E/h) ' answer || answer=h
if [[ ! "$answer" =~ ^[hHnN] ]]; then
  bash ./Launcher.sh
fi
