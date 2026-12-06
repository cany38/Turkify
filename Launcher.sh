#!/bin/bash
set -euo pipefail

# Resolve symlinks to find the real script directory.
TARGET="${BASH_SOURCE[0]:-$0}"
while [ -L "$TARGET" ]; do
  DIR="$(cd -P "$(dirname "$TARGET")" >/dev/null 2>&1 && pwd)"
  TARGET="$(readlink "$TARGET")"
  [[ $TARGET != /* ]] && TARGET="$DIR/$TARGET"
done
DIR="$(cd -P "$(dirname "$TARGET")" >/dev/null 2>&1 && pwd)"
cd -- "$DIR"

# Record the native shell PID in the writable data runtime. Setup/update use
# it to stop the app even when a process scan is restricted; the launcher
# validates the executable and --root before signalling anything.
RUNTIME="${TURKIFY_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/Turkify}/.runtime"
if mkdir -p "$RUNTIME" 2>/dev/null; then
  printf '%s\n' "$$" > "$RUNTIME/launcher-native.pid" 2>/dev/null || true
fi

exec "$DIR/turkify-desktop" --root "$DIR" --mode auto "$@"
