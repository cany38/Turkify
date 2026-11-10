#!/bin/bash
set -euo pipefail

# Resolve symlinks to find the real script directory
TARGET="${BASH_SOURCE[0]:-$0}"
while [ -L "$TARGET" ]; do
  DIR="$(cd -P "$(dirname "$TARGET")" >/dev/null 2>&1 && pwd)"
  TARGET="$(readlink "$TARGET")"
  [[ $TARGET != /* ]] && TARGET="$DIR/$TARGET"
done
DIR="$(cd -P "$(dirname "$TARGET")" >/dev/null 2>&1 && pwd)"
cd -- "$DIR"

exec .venv/bin/python3 scripts/launcher.py start "$@"
