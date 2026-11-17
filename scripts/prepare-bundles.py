"""Maintainer-only dependency download. Never reads a user's installed packages."""
import hashlib
import base64
import concurrent.futures
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import urllib.request

TARGETS = {
    'win32-x64': ['win_amd64'],
    'darwin-x64': ['macosx_10_9_x86_64', 'macosx_10_13_x86_64', 'macosx_10_15_x86_64', 'macosx_11_0_x86_64'],
    'darwin-arm64': ['macosx_11_0_arm64', 'macosx_12_0_arm64'],
}


def run(*args):
    subprocess.run(args, check=True)


def fetch(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'Turkify-bundle-builder'}), timeout=120) as response:
        return response.read()


def binary_tools(root, targets):
    release = json.loads(fetch('https://api.github.com/repos/eugeneware/ffmpeg-static/releases/tags/b6.1.1'))
    assets = {a['name']: a for a in release['assets']}
    for target in targets:
        dest = root / 'vendor' / target / 'bin'
        dest.mkdir(parents=True, exist_ok=True)
        for name in ('ffmpeg', 'ffprobe', 'LICENSE', 'README'):
            asset = assets[f'{name}-{target}' if name.startswith('ff') else f'{target}.{name}']
            data = fetch(asset['browser_download_url'])
            if 'sha256:' + hashlib.sha256(data).hexdigest() != asset['digest']:
                raise RuntimeError('FFmpeg integrity mismatch')
            filename = name + ('.exe' if target.startswith('win') and name.startswith('ff') else '')
            (dest / filename).write_bytes(data)
        meta = json.loads(fetch(f'https://registry.npmjs.org/@deno/{target}/2.9.6'))
        data = fetch(meta['dist']['tarball'])
        verify(data, meta['dist']['integrity'])
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
            for member in archive.getmembers():
                filename = Path(member.name).name
                if member.isfile() and filename in ('deno', 'deno.exe', 'LICENSE'):
                    (dest / ('DENO-LICENSE' if filename == 'LICENSE' else filename)).write_bytes(archive.extractfile(member).read())
        (dest / 'DENO-LICENSE').write_bytes(fetch('https://raw.githubusercontent.com/denoland/deno/v2.9.6/LICENSE.md'))
        print('Binaries verified:', target, flush=True)


def verify(data, integrity):
    algorithm, expected = integrity.split('-', 1)
    if base64.b64encode(hashlib.new(algorithm, data).digest()).decode() != expected:
        raise RuntimeError('Package integrity mismatch')


def npm_packages(root, app, targets):
    packages = json.loads((app / 'package-lock.json').read_text())['packages']
    dest = root / 'vendor' / 'npm'
    dest.mkdir(parents=True, exist_ok=True)
    platforms = {t.split('-')[0] for t in targets}
    cpus = {t.split('-')[1] for t in targets}
    jobs = {}
    for package in packages.values():
        if 'resolved' not in package:
            continue
        if package.get('os') and not platforms.intersection(package['os']):
            continue
        if package.get('cpu') and not cpus.intersection(package['cpu']):
            continue
        url = package['resolved']
        if not url.startswith('https://registry.npmjs.org/'):
            raise RuntimeError('Unapproved npm source')
        jobs[url] = package['integrity']
    def download(item):
        url, integrity = item
        filename = dest / (hashlib.sha256(url.encode()).hexdigest() + '.tgz')
        data = filename.read_bytes() if filename.exists() else fetch(url)
        verify(data, integrity)
        filename.write_bytes(data)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(download, jobs.items()))
    print('npm packages verified:', len(jobs), flush=True)


def main():
    root = Path(sys.argv[1]).resolve()
    targets = sys.argv[2:]
    if targets[0] == 'fonts':
        dest = root / 'app/src/fonts'
        dest.mkdir(parents=True, exist_ok=True)
        meta = json.loads(fetch('https://registry.npmjs.org/geist/1.4.2'))
        data = fetch(meta['dist']['tarball'])
        verify(data, meta['dist']['integrity'])
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
            for member in archive.getmembers():
                if member.name.endswith('Geist-Regular.woff2'):
                    (dest / 'geist-latin.woff2').write_bytes(archive.extractfile(member).read())
                if member.name.endswith('GeistMono-Regular.woff2'):
                    (dest / 'geist-mono-latin.woff2').write_bytes(archive.extractfile(member).read())
                if member.isfile() and 'license' in member.name.lower():
                    (dest / Path(member.name).name).write_bytes(archive.extractfile(member).read())
        if not (dest / 'geist-latin.woff2').exists() or not (dest / 'geist-mono-latin.woff2').exists():
            raise RuntimeError('Font files missing')
        return
    if targets[0] == 'tools':
        binary_tools(root, targets[1:])
        return
    if targets[0] == 'npm':
        npm_packages(root, Path(targets[1]), targets[2:])
        return
    for target in targets:
        wheels = root / 'vendor' / target / 'wheels'
        wheels.mkdir(parents=True, exist_ok=True)
        args = [sys.executable, '-m', 'pip', 'download', '--only-binary=:all:',
                '--python-version', '3.12', '--implementation', 'cp', '--abi', 'cp312',
                '--dest', str(wheels)]
        for platform in TARGETS[target]:
            args.extend(['--platform', platform])
        run(*args, 'yt-dlp[default]', 'spotdl==4.4.4', 'spotapi[pymongo]==1.2.8')


if __name__ == '__main__':
    main()
