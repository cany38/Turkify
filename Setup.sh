#!/bin/bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ "$(uname -s)" == Linux ]] || { echo 'Linux required.'; exit 1; }
for tool in node npm python3.12; do
  command -v "$tool" >/dev/null || { echo "Missing: $tool. See README.md."; exit 1; }
done
node -e 'if(Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'
if [[ -x .venv/bin/python3 ]]; then
  .venv/bin/python3 scripts/launcher.py stop
else
  python3.12 scripts/launcher.py stop
fi
python3.12 scripts/offline-setup.py
chmod u+x Launcher.sh Stop.sh Setup.sh
echo 'Setup complete. Run ./Launcher.sh or use turkify-linux.desktop.'
