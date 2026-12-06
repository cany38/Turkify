"""Update an existing Turkify install in place from this (newer) package.

Runs from the NEW package and writes its code files over the user's existing
install. Data paths are never written: the library under the per-user data
folder, the in-folder .runtime state, .env files, device pairings and the
.venv. If installing or building fails, every changed code file is restored.
"""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time

SOURCE = Path(__file__).resolve().parents[1]
PROTECTED_DIRS = {'Musics', '.runtime', '.git', '.venv', 'node_modules', '.next', '.claude',
                  'test-results', 'playwright-report', 'Turkify.app', '__pycache__'}
SKIP_WALK = {'node_modules', '.next', '.git', '.venv', 'update-backup', '__pycache__', 'npm-cache'}
# Launcher/Setup state inside .runtime: rewritten on every start or setup, not user data.
STATE_FILES = {'ready', 'instance', 'mode', 'server.plist', 'server.pid', 'server.log'}
# Whole folders swapped as a unit (moved to the backup, not copied: vendor is ~700 MB).
REPLACE_DIRS = ('vendor',)
# Pure source folders mirrored file by file so files dropped upstream do not linger.
MIRROR_DIRS = ('app/src',)
LAUNCHERS = {'mac': 'Launcher.command', 'linux': 'Launcher.sh'}
INSTALLERS = {'mac': 'install_requirements.command', 'linux': 'install_requirements.sh'}


def say(text):
    print('  ' + text, flush=True)


def step(text):
    print('\n== ' + text, flush=True)


def is_turkify_state(leaf):
    """`.turkify-*.json` plus its .bak/.tmp variants are user data."""
    return bool(re.match(r'^\.turkify-.*\.json(?:\.|$)', leaf))


def is_protected(rel):
    parts = rel.split('/')
    if any(part in PROTECTED_DIRS for part in parts):
        return True
    leaf = parts[-1]
    return (leaf.startswith('.env') or is_turkify_state(leaf)
            or leaf.endswith('.log') or leaf in ('tsconfig.tsbuildinfo', 'next-env.d.ts', '.DS_Store'))


def is_data(rel):
    parts = rel.split('/')
    leaf = parts[-1]
    if leaf in STATE_FILES:
        return False
    if 'Musics' in parts or '.runtime' in parts:
        return True
    return leaf.startswith('.env') or is_turkify_state(leaf)


def walk(root, skip):
    """Yield POSIX relative paths of files under root, never entering skipped or linked dirs."""
    root = Path(root)
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                if entry.name not in skip:
                    stack.append(Path(entry.path))
            elif entry.is_file(follow_symlinks=False) or entry.is_symlink():
                yield Path(entry.path).relative_to(root).as_posix()


def read_version(root):
    try:
        data = json.loads((Path(root) / 'turkify-version.json').read_text(encoding='utf-8'))
        return data.get('platform'), str(data.get('version') or 'eski')
    except (OSError, ValueError, AttributeError):
        pass
    for platform, launcher in LAUNCHERS.items():
        if (Path(root) / launcher).is_file():
            return platform, 'eski'
    return None, 'eski'


def compare_versions(left, right):
    """Compare two dotted version strings numerically, component by component.

    Plain string comparison gets 2026.10.14.10 < 2026.10.14.9 and
    2026.9.20.1 > 2026.10.14.1 wrong, so the downgrade warning fires the wrong
    way round. Missing components count as zero ('eski' has none at all).
    """
    def parts(text):
        found = []
        for chunk in re.split(r'\D+', str(text)):
            if chunk:
                found.append(int(chunk))
        return found
    left_parts, right_parts = parts(left), parts(right)
    width = max(len(left_parts), len(right_parts))
    left_parts += [0] * (width - len(left_parts))
    right_parts += [0] * (width - len(right_parts))
    return (left_parts > right_parts) - (left_parts < right_parts)


def data_dir(platform):
    if platform == 'mac':
        return Path.home() / 'Library/Application Support/Turkify'
    base = os.environ.get('XDG_DATA_HOME') or str(Path.home() / '.local/share')
    return Path(base) / 'Turkify'


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def fingerprint(target, platform):
    result = {}
    sources = [(Path(target), True), (data_dir(platform), False)]
    for root, filtered in sources:
        if not root.is_dir():
            continue
        for rel in walk(root, SKIP_WALK):
            if filtered and not is_data(rel):
                continue
            path = root / rel
            try:
                info = path.lstat()
            except OSError:
                continue
            value = '%d|%d' % (info.st_size, info.st_mtime_ns)
            if info.st_size <= 1 << 20 and path.is_file():
                value += '|' + sha256(path)
            result[str(path)] = value
    return result


def valid_install(path, platform):
    path = Path(path)
    return ((path / 'app/package.json').is_file() and read_version(path)[0] == platform
            and path.resolve() != SOURCE)


def candidates(platform):
    found = []
    if platform == 'mac':
        try:
            listing = subprocess.run(['/bin/launchctl', 'list'], capture_output=True, text=True).stdout
            for line in listing.splitlines():
                label = line.split()[-1] if line.split() else ''
                if label.startswith('local.turkify.'):
                    info = subprocess.run(['/bin/launchctl', 'print', 'gui/%d/%s' % (os.getuid(), label)],
                                          capture_output=True, text=True).stdout
                    for row in info.splitlines():
                        if 'working directory' in row and '=' in row:
                            found.append(Path(row.split('=', 1)[1].strip()).parent)
        except OSError:
            pass
        try:
            hits = subprocess.run(['/usr/bin/mdfind', 'kMDItemFSName == "Launcher.command"'],
                                  capture_output=True, text=True, timeout=20).stdout
            found.extend(Path(line).parent for line in hits.splitlines() if line.strip())
        except (OSError, subprocess.TimeoutExpired):
            pass
    launcher = LAUNCHERS[platform]
    home = Path.home()
    stack = [(home, 0)]
    while stack:
        current, depth = stack.pop()
        if (current / launcher).is_file() and (current / 'scripts/launcher.py').is_file():
            found.append(current)
        if depth >= 4:
            continue
        try:
            for entry in os.scandir(current):
                if (entry.is_dir(follow_symlinks=False) and not entry.name.startswith('.')
                        and entry.name not in ('Library', 'node_modules', 'Musics', 'snap')):
                    stack.append((Path(entry.path), depth + 1))
        except OSError:
            pass
    unique = []
    for path in found:
        try:
            path = path.resolve()
        except OSError:
            continue
        if path not in unique and valid_install(path, platform):
            unique.append(path)
    return unique


def pick_folder(platform):
    if platform == 'mac':
        script = 'POSIX path of (choose folder with prompt "Guncellenecek ESKI Turkify klasorunu sec")'
        result = subprocess.run(['/usr/bin/osascript', '-e', script], capture_output=True, text=True)
        return result.stdout.strip() or None
    if shutil.which('zenity') and os.environ.get('DISPLAY', '') + os.environ.get('WAYLAND_DISPLAY', ''):
        result = subprocess.run(['zenity', '--file-selection', '--directory',
                                 '--title=Guncellenecek ESKI Turkify klasorunu sec'], capture_output=True, text=True)
        return result.stdout.strip() or None
    raw = input('Eski Turkify klasorunun yolunu yaz ya da klasoru buraya surukle: ').strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in '"\'':
        raw = raw[1:-1]
    return raw.replace('\\ ', ' ').strip() or None


def ask(question, assume_yes):
    if assume_yes:
        return True
    try:
        answer = input(question + ' (E/h) ').strip()
    except EOFError:
        return False
    return not answer[:1] in ('h', 'H', 'n', 'N')


@contextlib.contextmanager
def interrupt_guard():
    """Turn termination signals into KeyboardInterrupt so rollback runs."""
    previous = {}

    def interrupt(signum, frame):
        raise KeyboardInterrupt()

    for name in ('SIGTERM', 'SIGHUP'):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            previous[sig] = signal.signal(sig, interrupt)
        except (OSError, ValueError):
            pass
    try:
        yield
    finally:
        for sig, handler in previous.items():
            try:
                signal.signal(sig, handler)
            except (OSError, ValueError):
                pass


@contextlib.contextmanager
def rollback_shield():
    """A second Ctrl+C must not leave the rollback half finished."""
    previous = {}
    for name in ('SIGINT', 'SIGTERM', 'SIGHUP'):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            previous[sig] = signal.signal(sig, signal.SIG_IGN)
        except (OSError, ValueError):
            pass
    try:
        yield
    finally:
        for sig, handler in previous.items():
            try:
                signal.signal(sig, handler)
            except (OSError, ValueError):
                pass


class Transaction:
    def __init__(self, target):
        self.target = Path(target)
        self.base = self.target / '.runtime/update-backup'
        self.base.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime('%Y%m%d-%H%M%S')
        self.backup = self.base / stamp
        suffix = 1
        while self.backup.exists():
            self.backup = self.base / ('%s-%d' % (stamp, suffix))
            suffix += 1
        self.changed, self.added, self.removed, self.swapped = [], [], [], []

    def save(self, rel):
        destination = self.backup / rel
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(self.target / rel, destination, follow_symlinks=False)

    def write(self, rel, source):
        destination = self.target / rel
        if destination.exists() or destination.is_symlink():
            if destination.is_file() and not destination.is_symlink() and source.stat().st_size == destination.stat().st_size \
                    and sha256(source) == sha256(destination):
                return
            self.save(rel)
            self.changed.append(rel)
            destination.unlink()
        else:
            self.added.append(rel)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination, follow_symlinks=False)

    def remove(self, rel):
        self.save(rel)
        self.removed.append(rel)
        (self.target / rel).unlink()

    def swap_dir(self, rel, source):
        destination = self.target / rel
        self.swapped.append(rel)
        if destination.exists():
            parked = self.backup / rel
            parked.parent.mkdir(parents=True, exist_ok=True)
            os.replace(destination, parked)
        shutil.copytree(source, destination, symlinks=True)

    def park_dir(self, rel):
        self.swapped.append(rel)
        parked = self.backup / rel
        parked.parent.mkdir(parents=True, exist_ok=True)
        os.replace(self.target / rel, parked)

    def undo(self):
        say('Degisiklikler geri aliniyor...')
        errors = []
        for rel in self.added:
            path = self.target / rel
            try:
                if path.exists() or path.is_symlink():
                    path.unlink()
            except OSError as error:
                errors.append('%s: %s' % (rel, error))
        for rel in self.changed + self.removed:
            destination = self.target / rel
            try:
                destination.parent.mkdir(parents=True, exist_ok=True)
                if destination.exists() or destination.is_symlink():
                    destination.unlink()
                shutil.copy2(self.backup / rel, destination, follow_symlinks=False)
            except OSError as error:
                errors.append('%s: %s' % (rel, error))
        for rel in self.swapped:
            parked = self.backup / rel
            if not parked.exists():
                # The swap never completed; the old directory is still there.
                continue
            try:
                shutil.rmtree(self.target / rel, ignore_errors=True)
                parked.parent.mkdir(parents=True, exist_ok=True)
                os.replace(parked, self.target / rel)
            except OSError as error:
                errors.append('%s: %s' % (rel, error))
        if errors:
            raise RuntimeError('; '.join(errors))
        say('Eski surum geri yuklendi (%d dosya, %d yeni dosya silindi).'
            % (len(self.changed) + len(self.removed), len(self.added)))

    def prune_backups(self):
        """Keep only this successful transaction's backup.

        A failed transaction never reaches this, so the previous good backup
        survives an interrupted update and can still be restored by hand.
        """
        if not self.base.is_dir():
            return
        for entry in self.base.iterdir():
            if entry == self.backup:
                continue
            try:
                if entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry)
                else:
                    entry.unlink()
            except OSError:
                pass

def copy_package(tx):
    source_files = [rel for rel in walk(SOURCE, PROTECTED_DIRS) if not is_protected(rel)]
    source_set = set(source_files)
    for folder in REPLACE_DIRS:
        if (SOURCE / folder).is_dir():
            tx.swap_dir(folder, SOURCE / folder)
        elif (tx.target / folder / 'SHA256.json').is_file():
            # A slim package installs online; the old offline bundle would
            # feed setup npm tarballs that no longer match package-lock.json.
            tx.park_dir(folder)
    for rel in source_files:
        if rel.split('/')[0] in REPLACE_DIRS:
            continue
        tx.write(rel, SOURCE / rel)
    for folder in MIRROR_DIRS:
        if not (SOURCE / folder).is_dir() or not (tx.target / folder).is_dir():
            continue
        for rel in walk(tx.target / folder, PROTECTED_DIRS):
            full = folder + '/' + rel
            if full not in source_set and not is_protected(full):
                tx.remove(full)
    say('%d dosya guncellendi, %d dosya eklendi, %d eski dosya kaldirildi.'
        % (len(tx.changed), len(tx.added), len(tx.removed)))


def stop_server(target):
    """Stop the old install and refuse to continue when it will not stop.

    The new package's launcher is used with --root: the old install may still
    carry the buggy stop logic this update is fixing. Setup/update used to
    ignore the launcher's exit code, so the native app could keep running while
    its files were replaced.
    """
    target = Path(target)
    source_launcher = SOURCE / 'scripts/launcher.py'
    target_launcher = target / 'scripts/launcher.py'
    if source_launcher.is_file():
        launcher = source_launcher
        args = [str(launcher), 'stop', '--root', str(target)]
    elif target_launcher.is_file():
        launcher = target_launcher
        args = [str(launcher), 'stop']
    else:
        say('Calisan sunucu bulunamadi.')
        return True
    candidates = [Path(sys.executable), target / '.venv/bin/python3']
    python = next((path for path in candidates if path.is_file() and os.access(path, os.X_OK)), None)
    if python is None:
        raise RuntimeError('Python bulunamadi; calisan Turkify durdurulamadi.')
    try:
        result = subprocess.run([str(python), *args], cwd=str(target))
    except OSError as error:
        raise RuntimeError('Turkify durdurulamadi (%s); guncelleme iptal edildi.' % error) from error
    if result.returncode != 0:
        raise RuntimeError('Turkify durdurulamadi; guncelleme iptal edildi.')
    return True


def runtime_ready(target, platform):
    """Whether the old install still has a runnable server after rollback."""
    target = Path(target)
    if not (target / 'app/package.json').is_file():
        return False
    if (target / 'app/dist-desktop/index.html').is_file():
        return True
    return ((target / '.venv/bin/python3').is_file()
            and (target / 'app/node_modules').is_dir()
            and (target / 'app/.next/BUILD_ID').is_file())


def restore_runtime(target, platform, skip_install):
    """Rebuild the old runtime and only then call the rollback successful."""
    if skip_install:
        return runtime_ready(target, platform)
    say('Eski surum yeniden derleniyor...')
    try:
        installed = run_installer(target, platform)
    except OSError as error:
        say('Eski surum derlenemedi (%s); Setup dosyasini elle calistir.' % error)
        return False
    if not installed:
        say('Eski surum derlenemedi; Setup dosyasini elle calistir.')
        return False
    if not runtime_ready(target, platform):
        say('Eski surum dosyalari geri geldi ancak calisma ortami dogrulanamadi; Setup dosyasini calistir.')
        return False
    say('Eski surum ve calisma ortami geri yuklendi.')
    return True


def run_installer(target, platform):
    env = dict(os.environ, TURKIFY_SKIP_LAUNCH_PROMPT='1')
    return subprocess.run(['/bin/bash', INSTALLERS[platform]], cwd=str(target), env=env).returncode == 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--target')
    parser.add_argument('--yes', action='store_true')
    parser.add_argument('--no-launch', action='store_true')
    parser.add_argument('--skip-install', action='store_true')
    args = parser.parse_args()

    print('Turkify guncelleyici')
    platform, version = read_version(SOURCE)
    if platform not in LAUNCHERS or not (SOURCE / 'app/package.json').is_file():
        print('HATA: Bu betik yeni Turkify paketinin icinde degil.')
        return 1
    say('Yeni surum: %s (%s)' % (version, platform))

    step('Eski kurulum')
    if args.target:
        target = Path(os.path.expanduser(args.target)).resolve()
    else:
        found = candidates(platform)
        target = None
        if len(found) == 1:
            target = found[0]
        elif found:
            for index, path in enumerate(found, 1):
                say('[%d] %s (surum: %s)' % (index, path, read_version(path)[1]))
            choice = input('Hangisi guncellensin? (numara) ').strip()
            if choice.isdigit() and 1 <= int(choice) <= len(found):
                target = found[int(choice) - 1]
        if target is None:
            say('Kurulum otomatik bulunamadi.')
            picked = pick_folder(platform)
            if not picked:
                print('Iptal edildi.')
                return 1
            target = Path(os.path.expanduser(picked)).resolve()
    if target == SOURCE:
        print('HATA: Yeni paketin kendisi secildi. Eski kurulumun klasorunu sec.')
        return 1
    if not (target / 'app/package.json').is_file():
        print('HATA: Bu klasor bir Turkify kurulumu degil: %s' % target)
        return 1
    target_platform, target_version = read_version(target)
    if target_platform != platform:
        print('HATA: Platform uyusmuyor (kurulum: %s, yeni paket: %s).' % (target_platform, platform))
        return 1
    say('Kurulum: %s' % target)
    say('Surum:   %s -> %s' % (target_version, version))

    if target_version != 'eski' and target_version == version:
        if not ask('Bu kurulum zaten ayni surumde. Yine de yeniden yazilsin mi?', args.yes):
            return 0
    elif target_version != 'eski' and compare_versions(target_version, version) > 0:
        say('UYARI: Yeni paket kurulumdan DAHA ESKI bir surum.')
        if not ask('Yine de eski surume donulsun mu?', args.yes):
            return 0
    if not ask('Bu kurulum guncellensin mi? Muzik, kutuphane ve ayarlar korunur.', args.yes):
        print('Iptal edildi.')
        return 0

    step('Turkify durduruluyor')
    try:
        stop_server(target)
    except Exception as error:  # noqa: BLE001 - stop failure must abort the update
        print('\nHATA: ' + str(error))
        return 1

    step('Veri kontrolu (once)')
    before = fingerprint(target, platform)
    say('%d veri dosyasi kayit altina alindi.' % len(before))

    step('Dosyalar guncelleniyor')
    tx = Transaction(target)
    failed = None
    interrupted = False
    with interrupt_guard():
        try:
            copy_package(tx)
            step('Gereksinimler, paketler ve derleme')
            if args.skip_install:
                say('Kurulum adimi atlandi.')
            elif not run_installer(target, platform):
                failed = 'Kurulum ya da derleme basarisiz oldu.'
        except KeyboardInterrupt:
            interrupted = True
            failed = 'Kullanici tarafindan iptal edildi.'
        except BaseException as error:  # noqa: BLE001 - any failure must roll back
            failed = str(error) or error.__class__.__name__
    exit_code = 0
    if failed:
        print('\nHATA: ' + failed)
        rollback_ok = False
        # Ctrl+C (or a second one during rollback) must not leave a mixed
        # install behind. The previous backup is never deleted at startup.
        with rollback_shield():
            try:
                tx.undo()
                rollback_ok = True
            except Exception as error:  # noqa: BLE001
                print('Geri alma tamamlanamadi: %s. Yedek: %s' % (error, tx.backup))
        if rollback_ok:
            if not restore_runtime(target, platform, args.skip_install):
                say('Eski calisma ortami dogrulanamadi; Setup dosyasini calistir.')
        else:
            print('Eski surum geri yuklenemedi; yedek: %s' % tx.backup)
        exit_code = 130 if interrupted else 1

    step('Veri kontrolu (sonra)')
    after = fingerprint(target, platform)
    problems = []
    for path, value in before.items():
        if path not in after:
            problems.append('KAYIP: ' + path)
        elif after[path] != value:
            problems.append('DEGISTI: ' + path)
    if problems:
        print('  UYARI: Veri dosyalarinda beklenmeyen fark var:')
        for line in problems[:20]:
            print('    ' + line)
        return 3
    say('Tum veri dosyalari ayni (%d dosya).' % len(before))
    if failed:
        return exit_code
    # Only a fully successful update may prune the previous recovery copy.
    tx.prune_backups()

    print('\nGuncelleme tamam: %s -> %s' % (target_version, version))
    say('Kod yedegi: %s' % tx.backup)
    say('Bu yeni paket klasorunu artik silebilirsin; Turkify eski yerinde calismaya devam eder.')
    if not args.no_launch and not args.yes and ask('Turkify simdi acilsin mi?', False):
        if platform == 'mac' and (target / 'Turkify.app').is_dir():
            subprocess.run(['/usr/bin/open', str(target / 'Turkify.app')])
        else:
            subprocess.run(['/bin/bash', LAUNCHERS[platform]], cwd=str(target))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print('\nIptal edildi.')
        sys.exit(1)
