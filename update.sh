#!/bin/bash
# Bu YENI paketin icinden calistir: mevcut Turkify kurulumunu verilerine dokunmadan gunceller.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ "$(uname -s)" == Linux ]] || { echo 'Linux gerekli.'; exit 1; }
export PATH="$HOME/.local/bin:$PATH"
chmod u+x ./*.sh 2>/dev/null || true
for python in python3.12 python3; do
  if command -v "$python" >/dev/null; then exec "$python" scripts/update.py "$@"; fi
done
echo 'Python 3 bulunamadi. Once install_requirements.sh dosyasini calistir.'
exit 1
