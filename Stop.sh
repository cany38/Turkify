#!/bin/bash
set -euo pipefail

# Resolve symlinks so the managed Python and token files belong to this install.
TARGET="${BASH_SOURCE[0]:-$0}"
while [ -L "$TARGET" ]; do
  DIR="$(cd -P "$(dirname "$TARGET")" >/dev/null 2>&1 && pwd)"
  TARGET="$(readlink "$TARGET")"
  [[ $TARGET != /* ]] && TARGET="$DIR/$TARGET"
done
DIR="$(cd -P "$(dirname "$TARGET")" >/dev/null 2>&1 && pwd)"
PORT="${TURKIFY_PORT:-3402}"

# Setup creates .venv/bin/python3; install_requirements.sh guarantees
# python3.12 (uv does not create a generic python3 symlink).
if [[ -x "$DIR/.venv/bin/python3" ]]; then
  PYTHON="$DIR/.venv/bin/python3"
elif command -v python3.12 >/dev/null 2>&1; then
  PYTHON="$(command -v python3.12)"
elif command -v python3 >/dev/null 2>&1; then
  PYTHON="$(command -v python3)"
else
  echo 'Python 3.12 bulunamadi. Once install_requirements.sh dosyasini calistir.' >&2
  exit 1
fi

# First ask the server through the authenticated local API. The URL, Origin and
# Referer must be the same origin; LAN mode additionally needs the pairing and
# host cookies. If the secrets are unavailable (or the server is native and
# already gone) the launcher below still stops the processes directly.
TURKIFY_STOP_ROOT="$DIR" TURKIFY_STOP_PORT="$PORT" "$PYTHON" - <<'PY' || true
import json
import os
import sys
import urllib.request
from pathlib import Path

root = Path(os.environ['TURKIFY_STOP_ROOT'])
port = os.environ['TURKIFY_STOP_PORT']
base = f'http://127.0.0.1:{port}'

def read(path):
    try:
        return path.read_text().strip()
    except OSError:
        return ''

states = [root / '.runtime']
data = os.environ.get('TURKIFY_DATA_DIR')
if data and Path(data).is_absolute():
    states.append(Path(data) / '.runtime')
else:
    base_dir = os.environ.get('XDG_DATA_HOME') or str(Path.home() / '.local/share')
    states.append(Path(base_dir) / 'Turkify' / '.runtime')

pairs = []
for state in states:
    lan, host = read(state / 'lan-token'), read(state / 'host-token')
    if lan or host:
        pairs.append((lan, host))
if not pairs:
    pairs.append(('', ''))

def request(path, lan='', host='', method='GET', data=None):
    headers = {'X-Turkify-Client': '1'}
    if data is not None:
        headers['Content-Type'] = 'application/json'
    if method not in ('GET', 'HEAD', 'OPTIONS'):
        headers['Origin'] = base
        headers['Referer'] = base + '/'
    cookies = []
    if lan:
        cookies.append('turkify_lan=' + lan)
    if host:
        cookies.append('turkify_host=' + host)
    if cookies:
        headers['Cookie'] = '; '.join(cookies)
    return urllib.request.Request(base + path, data=data, headers=headers, method=method)

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
for lan, host in pairs:
    try:
        with opener.open(request('/api/server', lan, host), timeout=2) as response:
            json.loads(response.read())
    except Exception:
        continue
    try:
        with opener.open(request('/api/server/stop', lan, host, 'POST', b'{}'), timeout=5) as response:
            json.loads(response.read())
        print('Turkify durduruluyor.')
        sys.exit(0)
    except Exception as error:
        print(f'Turkify durdurulamadi: {error}', file=sys.stderr)
        sys.exit(1)
sys.exit(1)
PY

exec "$PYTHON" "$DIR/scripts/launcher.py" stop