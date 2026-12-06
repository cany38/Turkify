#!/bin/bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo 'macOS required.'; exit 1; }
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/node@22/bin:/usr/local/bin:/usr/local/opt/node@22/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export NEXT_TELEMETRY_DISABLED=1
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
chmod u+x Launcher.command Stop.command Setup.command scripts/*.py scripts/*.sh 2>/dev/null || true
/usr/bin/osacompile -o 'Turkify.app' scripts/launcher.applescript
if [[ -d 'Turkify.app' ]]; then
  /usr/libexec/PlistBuddy -c 'Add :NSAppleEventsUsageDescription string "Turkify requires AppleEvents permission to control local music server."' 'Turkify.app/Contents/Info.plist' 2>/dev/null || true
  /usr/bin/codesign --force --deep -s - 'Turkify.app' 2>/dev/null || true
fi
echo 'Setup complete. Open Turkify.app. Terminal may now be closed.'
