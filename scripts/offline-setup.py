"""Install dependencies locally. Uses the shipped vendor bundle when present, network otherwise."""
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
    ignored_patterns = {'.DS_Store', '.directory', 'desktop.ini', 'Thumbs.db'}
    actual_paths = {
        file.relative_to(vendor).as_posix()
        for file in vendor.rglob('*')
        if file.is_file()
        and file.name != 'SHA256.json'
        and file.name not in ignored_patterns
        and not file.name.startswith('._')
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
    if sys.platform.startswith('linux') and machine in ('x86_64', 'amd64'):
        return 'linux-x64'
    if sys.platform.startswith('linux') and machine in ('aarch64', 'arm64'):
        return 'linux-arm64'
    raise RuntimeError('Unsupported operating system or CPU.')


def check_node(env):
    node = shutil.which('node', path=env['PATH'])
    npm = shutil.which('npm', path=env['PATH'])
    if not node or not npm:
        raise RuntimeError('Install Node.js 22 or newer (including npm).')
    subprocess.run([node, '-e', 'if(Number(process.versions.node.split(".")[0])<22)process.exit(1)'], check=True, env=env)
    return node, npm


def setup_offline(root, env, target, vendor):
    verify_vendor(vendor)
    tools = vendor / target / 'bin'
    env['PATH'] = str(tools) + os.pathsep + env.get('PATH', '')
    for name in ('ffmpeg', 'ffprobe', 'deno'):
        (tools / name).chmod(0o755)
    for name, flag in (('ffmpeg', '-version'), ('ffprobe', '-version'), ('deno', '--version')):
        subprocess.run([str(tools / name), flag], check=True, env=env, stdout=subprocess.DEVNULL)
    python = root / '.venv/bin/python3'
    subprocess.run([sys.executable, '-m', 'venv', str(root / '.venv')], check=True, env=env)
    subprocess.run([str(python), '-m', 'pip', 'install', '--no-index', '--no-cache-dir',
                    '--find-links', str(vendor / target / 'wheels'), 'yt-dlp[default]', 'spotdl==4.4.4', 'spotapi[pymongo]==1.2.8'], check=True, env=env)
    subprocess.run([str(python), '-m', 'pip', 'check'], check=True, env=env)
    subprocess.run([str(python), '-c', 'import yt_dlp, spotdl, spotapi'], check=True, env=env)
    env['npm_config_cache'] = str(root / '.runtime/npm-cache')
    env['npm_config_offline'] = 'true'
    env['npm_config_audit'] = 'false'
    env['npm_config_fund'] = 'false'
    archives = sorted((vendor / 'npm').glob('*.tgz'))
    for i in range(0, len(archives), 12):
        subprocess.run(['npm', 'cache', 'add', *map(str, archives[i:i+12]), '--offline'], check=True, env=env, cwd=root / 'app')
    subprocess.run(['npm', 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], check=True, env=env, cwd=root / 'app')
    subprocess.run(['npm', 'run', 'build'], check=True, env=env, cwd=root / 'app')
    return target


def setup_online(root, env):
    for name in ('ffmpeg', 'ffprobe', 'deno'):
        if not shutil.which(name, path=env['PATH']):
            raise RuntimeError(f'Missing: {name}. Install it with your package manager first.')
    python = root / '.venv/bin/python3'
    if not (root / '.venv/bin/python3').is_file():
        subprocess.run([sys.executable, '-m', 'venv', str(root / '.venv')], check=True, env=env)
    subprocess.run([str(python), '-m', 'pip', 'install', '-r', str(root / 'requirements.txt'),
                    '-c', str(root / 'requirements-lock.txt')], check=True, env=env)
    subprocess.run([str(python), '-m', 'pip', 'check'], check=True, env=env)
    subprocess.run(['npm', 'ci', '--no-audit', '--no-fund'], check=True, env=env, cwd=root / 'app')
    subprocess.run(['npm', 'run', 'build'], check=True, env=env, cwd=root / 'app')
    return 'online'


def main():
    root = Path(__file__).resolve().parents[1]
    if sys.version_info[:2] != (3, 12):
        raise RuntimeError('Install 64-bit Python 3.12. The pinned wheels target that version.')
    target = target_name()
    vendor = root / 'vendor'
    env = os.environ.copy()
    env.update(NEXT_TELEMETRY_DISABLED='1', PIP_DISABLE_PIP_VERSION_CHECK='1', PYTHONNOUSERSITE='1')
    env.pop('PYTHONPATH', None)
    check_node(env)
    if (vendor / 'SHA256.json').is_file():
        env.update(PIP_NO_INDEX='1')
        mode = setup_offline(root, env, target, vendor)
    else:
        mode = setup_online(root, env)
    (root / '.runtime').mkdir(exist_ok=True)
    (root / '.runtime/ready').write_text(target + '+' + mode, encoding='ascii')
    print('Setup complete (' + mode + ').')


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
