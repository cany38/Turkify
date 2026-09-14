"""Install the shipped dependencies locally, without package registry access."""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys


def verify_vendor(vendor):
    vendor = vendor.resolve()
    manifest = json.loads((vendor / 'SHA256.json').read_text(encoding='utf-8'))
    if not isinstance(manifest, dict) or not all(
        isinstance(relative, str) and isinstance(expected, str)
        for relative, expected in manifest.items()
    ):
        raise RuntimeError('Bundled integrity manifest is invalid.')

    expected_paths = set(manifest)
    actual_paths = {
        file.relative_to(vendor).as_posix()
        for file in vendor.rglob('*')
        if file.is_file() and file.name != 'SHA256.json'
    }
    unexpected = sorted(actual_paths - expected_paths)
    if unexpected:
        raise RuntimeError('Unexpected bundled file: ' + unexpected[0])
    missing = sorted(expected_paths - actual_paths)
    if missing:
        raise RuntimeError('Missing or invalid bundled file: ' + missing[0])

    for relative, expected in manifest.items():
        file = (vendor / relative).resolve()
        if not file.is_relative_to(vendor) or not file.is_file():
            raise RuntimeError('Missing or invalid bundled file: ' + relative)
        with file.open('rb') as stream:
            actual = hashlib.file_digest(stream, 'sha256').hexdigest()
        if actual != expected:
            raise RuntimeError('Bundled file has changed: ' + relative)
    return expected_paths


def target_name():
    machine = platform.machine().lower()
    if sys.platform == 'win32' and machine in ('amd64', 'x86_64'):
        return 'win32-x64'
    if sys.platform == 'darwin' and machine in ('arm64', 'aarch64', 'x86_64'):
        return 'darwin-arm64' if machine in ('arm64', 'aarch64') else 'darwin-x64'
    raise RuntimeError('Unsupported operating system or CPU.')


def main():
    root = Path(__file__).resolve().parents[1]
    if sys.version_info[:2] != (3, 12):
        raise RuntimeError('Install 64-bit Python 3.12. This bundle contains Python 3.12 wheels.')
    target = target_name()
    vendor = root / 'vendor'
    verify_vendor(vendor)
    tools = vendor / target / 'bin'
    env = os.environ.copy()
    env.update(NEXT_TELEMETRY_DISABLED='1', PIP_NO_INDEX='1', PIP_DISABLE_PIP_VERSION_CHECK='1', PYTHONNOUSERSITE='1')
    env.pop('PYTHONPATH', None)
    env['PATH'] = str(tools) + os.pathsep + env.get('PATH', '')
    node = shutil.which('node', path=env['PATH'])
    npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm', path=env['PATH'])
    if not node or not npm:
        raise RuntimeError('Install Node.js 22 or newer (including npm).')
    subprocess.run([node, '-e', 'if(Number(process.versions.node.split(".")[0])<22)process.exit(1)'], check=True, env=env)
    if os.name != 'nt':
        for name in ('ffmpeg', 'ffprobe', 'deno'):
            (tools / name).chmod(0o755)
    for name, flag in (('ffmpeg', '-version'), ('ffprobe', '-version'), ('deno', '--version')):
        exe = tools / (name + ('.exe' if os.name == 'nt' else ''))
        subprocess.run([str(exe), flag], check=True, env=env, stdout=subprocess.DEVNULL)
    python = root / ('.venv/Scripts/python.exe' if os.name == 'nt' else '.venv/bin/python3')
    subprocess.run([sys.executable, '-m', 'venv', str(root / '.venv')], check=True, env=env)
    subprocess.run([str(python), '-m', 'pip', 'install', '--no-index', '--no-cache-dir',
                    '--find-links', str(vendor / target / 'wheels'), 'yt-dlp[default]', 'spotdl==4.4.4', 'spotapi[pymongo]==1.2.8'], check=True, env=env)
    subprocess.run([str(python), '-m', 'pip', 'check'], check=True, env=env)
    subprocess.run([str(python), '-c', 'import yt_dlp, spotdl, spotapi'], check=True, env=env)
    env['npm_config_cache'] = str(root / '.runtime/npm-cache')
    env['npm_config_offline'] = 'true'
    env['npm_config_audit'] = 'false'
    env['npm_config_fund'] = 'false'
    # Populate npm's content-addressed cache from verified tarballs, not the network.
    archives = sorted((vendor / 'npm').glob('*.tgz'))
    for i in range(0, len(archives), 12):
        subprocess.run([npm, 'cache', 'add', *map(str, archives[i:i+12]), '--offline'], check=True, env=env, cwd=root / 'app')
    subprocess.run([npm, 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], check=True, env=env, cwd=root / 'app')
    subprocess.run([npm, 'run', 'build'], check=True, env=env, cwd=root / 'app')
    (root / '.runtime').mkdir(exist_ok=True)
    (root / '.runtime/ready').write_text(target, encoding='ascii')
    print('Offline setup complete.')


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--verify-only']:
            root = Path(__file__).resolve().parents[1]
            verified = verify_vendor(root / 'vendor')
            print(f'Bundled integrity verified: {len(verified)} files.')
        elif sys.argv[1:]:
            raise RuntimeError('Expected no arguments or --verify-only.')
        else:
            main()
    except Exception as error:
        print('Setup failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
