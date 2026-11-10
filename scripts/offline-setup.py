"""Install the dependencies locally.

A full package ships them in vendor/ and installs without registry access. A
slim package (no vendor/SHA256.json) fetches the very same pinned versions:
tools from their upstream releases checked against fixed SHA-256 hashes,
Python packages from PyPI under requirements-lock.txt, npm packages through
package-lock.json integrity hashes.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile

FFMPEG_URL = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/{name}-{target}'
DENO_URL = 'https://registry.npmjs.org/@deno/{target}/-/{target}-2.9.6.tgz'
# Same files the full package bundles; a mismatch never reaches vendor/.
TOOL_SHA256 = {
    'darwin-arm64': {
        'ffmpeg': 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584',
        'ffprobe': 'bb2db6f5d8cef919da12fbf592119a987202a8c060a886f3cab091f9cab90b64',
        'deno.tgz': '60321cf03244e275589f0d099575bfc739c72ff5aa6e9d19d47d8f0757c24bad',
        'deno': 'b3ac3bd206e48c26026cadd80c1367e96c149f9c66130952382a642b09fa8a71',
    },
    'darwin-x64': {
        'ffmpeg': 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894',
        'ffprobe': 'fa3add0ce901f7241abe0dfc0155d958fc834aca3f8ce61f87cc712ae669c1e0',
        'deno.tgz': '7de9ca51343ef2f2ef1996e4a673d37920386681c3fef4aa964638ec62df398f',
        'deno': 'ec9fbd8e8f5f6ca5ceb0ebe4a564636f2c698bf60e3187460ded400cc0147fd5',
    },
}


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


def sha256_file(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def check_hash(path, expected, label):
    if sha256_file(path) != expected:
        path.unlink()
        raise RuntimeError('Downloaded file failed its SHA-256 check: ' + label)


def curl(url, destination):
    # The system curl uses the macOS certificate store; python.org builds
    # may lack certificates until their own installer step runs.
    subprocess.run(['/usr/bin/curl', '-fL', '--retry', '2', '--silent', '--show-error', '-o', str(destination), url], check=True)


def fetch_tools(tools, target):
    """Downloads ffmpeg, ffprobe and deno into the folder the launcher already uses."""
    pins = TOOL_SHA256.get(target)
    if not pins:
        raise RuntimeError('No download source for this platform; use the full package.')
    tools.mkdir(parents=True, exist_ok=True)
    for name in ('ffmpeg', 'ffprobe', 'deno'):
        exe = tools / name
        if exe.is_file() and sha256_file(exe) == pins[name]:
            continue
        print('Downloading ' + name + '...', flush=True)
        with tempfile.TemporaryDirectory() as work:
            part = Path(work) / name
            if name == 'deno':
                archive = Path(work) / 'deno.tgz'
                curl(DENO_URL.format(target=target), archive)
                check_hash(archive, pins['deno.tgz'], 'deno')
                with tarfile.open(archive, 'r:gz') as bundle:
                    part.write_bytes(bundle.extractfile(bundle.getmember('package/deno')).read())
            else:
                curl(FFMPEG_URL.format(name=name, target=target), part)
            check_hash(part, pins[name], name)
            shutil.move(str(part), str(exe))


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
    offline = (vendor / 'SHA256.json').is_file()
    if offline:
        verify_vendor(vendor)
    tools = vendor / target / 'bin'
    env = os.environ.copy()
    env.update(NEXT_TELEMETRY_DISABLED='1', PIP_DISABLE_PIP_VERSION_CHECK='1', PYTHONNOUSERSITE='1')
    if offline:
        env['PIP_NO_INDEX'] = '1'
    env.pop('PYTHONPATH', None)
    env['PATH'] = str(tools) + os.pathsep + env.get('PATH', '')
    node = shutil.which('node', path=env['PATH'])
    npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm', path=env['PATH'])
    if not node or not npm:
        raise RuntimeError('Install Node.js 22 or newer (including npm).')
    subprocess.run([node, '-e', 'if(Number(process.versions.node.split(".")[0])<22)process.exit(1)'], check=True, env=env)
    if not offline:
        fetch_tools(tools, target)
    if os.name != 'nt':
        for name in ('ffmpeg', 'ffprobe', 'deno'):
            (tools / name).chmod(0o755)
    for name, flag in (('ffmpeg', '-version'), ('ffprobe', '-version'), ('deno', '--version')):
        exe = tools / (name + ('.exe' if os.name == 'nt' else ''))
        subprocess.run([str(exe), flag], check=True, env=env, stdout=subprocess.DEVNULL)
    python = root / ('.venv/Scripts/python.exe' if os.name == 'nt' else '.venv/bin/python3')
    subprocess.run([sys.executable, '-m', 'venv', str(root / '.venv')], check=True, env=env)
    packages = ['yt-dlp[default]', 'spotdl==4.4.4', 'spotapi[pymongo]==1.2.8']
    if offline:
        source = ['--no-index', '--find-links', str(vendor / target / 'wheels')]
    else:
        source = ['--only-binary=:all:', '-c', str(root / 'requirements-lock.txt')]
    subprocess.run([str(python), '-m', 'pip', 'install', '--no-cache-dir', *source, *packages], check=True, env=env)
    subprocess.run([str(python), '-m', 'pip', 'check'], check=True, env=env)
    subprocess.run([str(python), '-c', 'import yt_dlp, spotdl, spotapi'], check=True, env=env)
    env['npm_config_cache'] = str(root / '.runtime/npm-cache')
    env['npm_config_audit'] = 'false'
    env['npm_config_fund'] = 'false'
    if offline:
        env['npm_config_offline'] = 'true'
        # Populate npm's content-addressed cache from verified tarballs, not the network.
        archives = sorted((vendor / 'npm').glob('*.tgz'))
        for i in range(0, len(archives), 12):
            subprocess.run([npm, 'cache', 'add', *map(str, archives[i:i+12]), '--offline'], check=True, env=env, cwd=root / 'app')
    subprocess.run([npm, 'ci', *(['--offline'] if offline else []), '--ignore-scripts', '--no-audit', '--no-fund'], check=True, env=env, cwd=root / 'app')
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
