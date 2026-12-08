#!/usr/bin/env bash
#
# Stages the two things the iOS build cannot keep in source control: the CPython
# runtime and yt-dlp. Run once on the Mac that builds the app; re-run with
# FORCE=1 to bump yt-dlp after YouTube changes something.
#
# The Python side is the same code the Android build runs. turkify_downloader.py
# is copied straight out of the Android tree, so the two platforms cannot drift
# apart - they call the identical downloader.

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS_DIR="$(cd "$HERE/.." && pwd)"            # app/ios
PROJECT_DIR="$IOS_DIR/App"                   # the Xcode project folder
BUNDLE_PY="$PROJECT_DIR/pyapp"               # copied into the app bundle as /pyapp (avoids APFS collision with App/)
REPO_ROOT="$(cd "$IOS_DIR/../../.." 2>/dev/null && pwd || pwd)"
FORCE="${FORCE:-0}"

# --- CPython (Python-Apple-support) ---------------------------------------
# Python 3.13 is the first release with official iOS support (PEP 730), and
# the Swift side and the Xcode build phase both expect python3.13 - so the
# newest 3.13 tag is pinned here rather than whatever release happens to be
# latest (3.14 and 3.15 assets exist and would stage the wrong stdlib).
if [ ! -d "$PROJECT_DIR/Python.xcframework" ] || [ "$FORCE" = "1" ]; then
  echo "==> fetching Python-Apple-support"
  AUTH_ARGS=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    AUTH_ARGS=(-H "Authorization: Bearer $GITHUB_TOKEN")
  fi
  TAG="$(curl -fsSL "${AUTH_ARGS[@]}" 'https://api.github.com/repos/beeware/Python-Apple-support/releases?per_page=100' \
        | python3 -c 'import sys,json;d=json.load(sys.stdin);print(next((r["tag_name"] for r in d if str(r.get("tag_name","")).startswith("3.13-")), ""))')"
  if [ -z "$TAG" ]; then
    echo "    could not find a 3.13 release" >&2
    exit 1
  fi
  echo "    release: $TAG"
  ASSET="Python-3.13-iOS-support.${TAG##*-}.tar.gz"
  curl -fL -o /tmp/python-ios.tar.gz \
    "https://github.com/beeware/Python-Apple-support/releases/download/$TAG/$ASSET"
  tar -xzf /tmp/python-ios.tar.gz -C "$PROJECT_DIR"
fi

# --- yt-dlp (pure-Python wheel, so no pip is needed on the build Mac) ------
mkdir -p "$BUNDLE_PY"
echo "==> fetching yt-dlp"
WHEEL="$(curl -fsSL https://pypi.org/pypi/yt-dlp/json \
        | python3 -c 'import sys,json;d=json.load(sys.stdin);print([u["url"] for u in d["urls"] if u["packagetype"]=="bdist_wheel"][0])')"
curl -fL -o /tmp/yt_dlp.whl "$WHEEL"
rm -rf "$BUNDLE_PY/yt_dlp"
unzip -oq /tmp/yt_dlp.whl -d "$BUNDLE_PY"

# --- the app's own Python, shared with Android ----------------------------
# Copied wholesale, not by name: a new module on the Android side reaches iOS
# without anyone remembering to add it here.
#
# When the Android tree is next to this one (the usual local layout) it is the
# source of truth. In a checkout that holds only the iOS folder - the CI
# runner - the committed copy under ios/python/shared is used instead, so the
# build never depends on a sibling repository being present.
ANDROID_PY="$REPO_ROOT/turkify android/app/android/app/src/main/python"
if [ -d "$ANDROID_PY" ]; then
  echo "==> copying shared Python from the Android tree"
  cp "$ANDROID_PY/"*.py "$BUNDLE_PY/"
else
  echo "==> Android tree not present; using ios/python/shared"
  cp "$IOS_DIR/python/shared/"*.py "$BUNDLE_PY/"
fi

# The one file that is iOS-only: it wraps the shared downloader with a progress
# object built in Python, which is the part Chaquopy's Java object cannot be.
cp "$IOS_DIR/python/turkify_ios_bridge.py" "$BUNDLE_PY/turkify_ios_bridge.py"

echo "==> done"
echo "    $PROJECT_DIR/Python.xcframework"
echo "    $BUNDLE_PY/"
ls -1 "$BUNDLE_PY" | sed 's/^/      /'
