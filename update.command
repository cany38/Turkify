#!/bin/bash
# Bu YENI paketin icinden calistir: mevcut Turkify kurulumunu verilerine dokunmadan gunceller.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo 'macOS gerekli.'; exit 1; }
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/node@22/bin:/usr/local/bin:/usr/local/opt/node@22/bin:/usr/bin:/bin:/usr/sbin:/sbin"
chmod u+x ./*.command 2>/dev/null || true
xattr -dr com.apple.quarantine . 2>/dev/null || true
# Eski kurulum Setup icin Python 3.12 istedigi icin o neredeyse her zaman vardir.
for python in python3.12 /opt/homebrew/bin/python3 /usr/local/bin/python3; do
  if command -v "$python" >/dev/null; then exec "$python" scripts/update.py "$@"; fi
done
echo 'Python 3 bulunamadi. Once install_requirements.command dosyasini calistir.'
exit 1
