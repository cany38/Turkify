#!/usr/bin/env python3
"""Local launchd controller. Never kills a process by PID or by port."""
import hashlib
import json
import os
import platform
from pathlib import Path
import plistlib
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request
import uuid

PORT = 3401
URL = f'http://127.0.0.1:{PORT}'


def open_ui(url):
    subprocess.run(['/usr/bin/open', url], check=True)


def check_port(port, retries=1, delay=0.5):
    last_exc = None
    for attempt in range(max(1, retries)):
        with socket.socket() as probe:
            try:
                # Without SO_REUSEADDR a connection the stopped server left in
                # TIME_WAIT (a browser keep-alive being closed) fails bind() for
                # ~60s even though the port itself is free.
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                probe.bind(('127.0.0.1', port))
                return
            except OSError as exc:
                last_exc = exc
                if attempt < retries - 1:
                    time.sleep(delay)
    raise RuntimeError(f'Port {port} is busy. Close the other application or stop the previous Turkify instance.') from last_exc


def lan_ip():
    for iface in ('en0', 'en1'):
        try:
            out = subprocess.run(['/sbin/ipconfig', 'getifaddr', iface], capture_output=True, text=True)
            if out.returncode == 0 and out.stdout.strip():
                return out.stdout.strip()
        except OSError:
            pass
    return None


def read_secret(path):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return ''


def write_secret(path, value):
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.write_text(value)
    os.chmod(path, 0o600)


def host_token(state=None):
    """A per-install secret marking this machine's own browser.

    LAN mode answers the whole network, and a `Host` header is written by the
    client - so a phone can claim to be localhost. Host rights (downloading,
    stopping the server) therefore hang on this secret, which only ever
    reaches the browser the launcher opens here. It is persisted next to the
    pairing token so the owner's browser keeps its rights across restarts;
    delete the file to rotate it.
    """
    if state is None:
        return secrets.token_hex(32)
    token_file = Path(state) / 'host-token'
    token = read_secret(token_file)
    if token:
        return token
    token = secrets.token_hex(32)
    write_secret(token_file, token)
    return token


def host_url(token, host):
    """The address this machine's own browser has to open while LAN mode is on.

    LAN mode gates every request, the local one included, and host rights hang
    on the host secret as well - `host-access.ts` fails closed without it, so
    nobody, the owner included, gets download or stop rights. The pairing route
    is the single address that carries both values into cookies; the phone's URL
    deliberately leaves `host` out.
    """
    return f'{URL}/api/server/pair?token={token}&host={host}'


def tailscale_ip():
    """The Tailscale address, when the machine is on a tailnet."""
    for command in (['tailscale', 'ip', '-4'], ['/usr/bin/tailscale', 'ip', '-4']):
        try:
            out = subprocess.run(command, capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.SubprocessError):
            continue
        if out.returncode == 0:
            first = out.stdout.strip().splitlines()
            if first:
                return first[0].strip()
    return None


def lan_token(state):
    token_file = Path(state) / 'lan-token'
    token = read_secret(token_file)
    if token:
        return token
    token = secrets.token_hex(32)
    write_secret(token_file, token)
    return token


def api_request(path, token=''):
    """The readiness probe must pass the LAN pairing gate too."""
    headers = {'X-Turkify-Client': '1'}
    if token:
        headers['Cookie'] = 'turkify_lan=' + token
    return urllib.request.Request(URL + path, headers=headers)


def native_token_dir():
    return Path.home() / 'Library/Application Support/Turkify' / '.runtime'


def resolve_python(root):
    """Find the Python binary in the local virtual environment."""
    for cand in (root / '.venv/bin/python3', root / '.venv/bin/python'):
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    if sys.prefix != sys.base_prefix and Path(sys.executable).is_file():
        return Path(sys.executable)
    return root / '.venv/bin/python3'


def job_plist(root, node, search_path, instance, label, lan=False, token='', host='', stdout_path=None, stderr_path=None):
    env = {
        'PATH': search_path,
        'HOME': str(Path.home()),
        'NODE_ENV': 'production',
        'NEXT_TELEMETRY_DISABLED': '1',
        'TURKIFY_PYTHON': str(resolve_python(root)),
        'TURKIFY_TOOLS_DIR': str(root / 'vendor' / ('darwin-arm64' if platform.machine() in ('arm64', 'aarch64') else 'darwin-x64') / 'bin'),
        'TURKIFY_DATA_DIR': str(Path.home() / 'Library/Application Support/Turkify'),
        'TURKIFY_SCRIPTS_DIR': str(root / 'app/scripts'),
        'TURKIFY_INSTANCE': instance,
    }
    if lan:
        env['TURKIFY_LAN_TOKEN'] = token
        env['TURKIFY_HOST_TOKEN'] = host
    return plistlib.dumps({
        'Label': label,
        'ProgramArguments': [node, str(root / 'app/node_modules/next/dist/bin/next'), 'start', '--hostname', '0.0.0.0' if lan else '127.0.0.1', '--port', str(PORT)],
        'WorkingDirectory': str(root / 'app'),
        'EnvironmentVariables': env,
        'RunAtLoad': True,
        'KeepAlive': False,
        'StandardOutPath': stdout_path if stdout_path is not None else '/dev/null',
        'StandardErrorPath': stderr_path if stderr_path is not None else '/dev/null',
    })


def print_pairing(port, token):
    ip = lan_ip()
    if ip:
        print(f'LAN pairing URL (open once on the phone): http://{ip}:{port}/api/server/pair?token={token}')
    else:
        print('LAN mode is on but the local IP is unknown. Find it with: ipconfig getifaddr en0')
        print(f'Then open: http://<that-ip>:{port}/api/server/pair?token={token}')
    ts = tailscale_ip()
    if ts:
        # Away from home, use this one: the tailnet carries it encrypted, so
        # the cafe network sees nothing but ciphertext.
        print(f'Tailscale URL (use this outside your own network): http://{ts}:{port}/api/server/pair?token={token}')
    print('Keep this URL private: it is the password to your library.')


def launchctl_job(target):
    """(loaded, running, pid) of the launchd job.

    `launchctl print` keeps returning 0 for a job that is still in the domain
    after its process exited, so the return code alone cannot tell a live server
    from a dead one left behind - `KeepAlive` is False, so nothing reloads it.
    The `state =` line launchd prints for the job is what answers that; the pid
    is only consulted when no state is printed at all.
    """
    out = subprocess.run(['/bin/launchctl', 'print', target], capture_output=True, text=True)
    if out.returncode != 0:
        return False, False, None
    state, pid = None, None
    for line in out.stdout.splitlines():
        key, _, value = line.strip().partition(' = ')
        if key == 'state':
            state = value.strip()
        elif key == 'pid':
            try:
                pid = int(value.strip())
            except ValueError:
                pass
    return True, state == 'running' or (state is None and pid is not None), pid


def cleanup_process_tree(root, main_pid=None):
    """Clean up any process group or orphaned yt-dlp, ffmpeg, python, node processes
    spawned by Turkify on macOS to prevent them from becoming orphans under PID 1."""
    root_str = str(root)
    pids_to_kill = set()

    if main_pid:
        try:
            pgid = os.getpgid(main_pid)
            if pgid == main_pid:
                try:
                    os.killpg(pgid, signal.SIGTERM)
                except OSError:
                    pass
        except OSError:
            pass

    try:
        out = subprocess.run(['/bin/ps', '-eo', 'pid,ppid,command'], capture_output=True, text=True)
        if out.returncode == 0:
            target_binaries = ('yt-dlp', 'ffmpeg', 'python', 'node')
            for line in out.stdout.splitlines()[1:]:
                parts = line.strip().split(None, 2)
                if len(parts) < 3:
                    continue
                try:
                    p = int(parts[0])
                    pp = int(parts[1])
                    cmd = parts[2]
                except ValueError:
                    continue

                if p == os.getpid():
                    continue

                if main_pid and (pp == main_pid or pp in pids_to_kill):
                    pids_to_kill.add(p)
                    continue

                if root_str in cmd:
                    for b in target_binaries:
                        if b in cmd.lower():
                            pids_to_kill.add(p)
                            break
    except Exception:
        pass

    for p in pids_to_kill:
        try:
            os.kill(p, signal.SIGTERM)
        except OSError:
            pass

    if pids_to_kill:
        time.sleep(0.5)
        for p in pids_to_kill:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass


def control(action, lan=False, root=None):
    if sys.platform != 'darwin':
        raise RuntimeError('This launcher requires macOS.')
    root = Path(root).resolve() if root else Path(__file__).resolve().parents[1]
    label = 'local.turkify.' + hashlib.sha256(str(root).encode()).hexdigest()[:16]
    domain = f'gui/{os.getuid()}'
    target = f'{domain}/{label}'
    state = root / '.runtime'
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    ticket = state / 'instance'
    mode_file = state / 'mode'
    loaded, running, main_pid = launchctl_job(target)
    if loaded and not running:
        # The job is loaded but its server is gone. Nothing is going to answer
        # /api/server from here, so taking it out and loading it again is the
        # whole recovery; without this the launcher waited its 60 seconds and
        # then blamed a Setup that was never the problem.
        subprocess.run(['/bin/launchctl', 'bootout', target], check=False, capture_output=True)
        cleanup_process_tree(root, main_pid)
        loaded = False
    if action == 'stop':
        if loaded:
            cleanup_process_tree(root, main_pid)
            res = subprocess.run(['/bin/launchctl', 'bootout', target], capture_output=True, text=True)
            if res.returncode != 0 and 'No such process' not in res.stderr and 'Domain does not support' not in res.stderr:
                print(f"Notice: launchctl bootout: {res.stderr.strip()}", file=sys.stderr)
            for _ in range(30):
                loaded_now, running_now, _ = launchctl_job(target)
                if not loaded_now and not running_now:
                    break
                time.sleep(0.1)
            cleanup_process_tree(root)
        else:
            cleanup_process_tree(root)
        ticket.unlink(missing_ok=True)
        mode_file.unlink(missing_ok=True)
        (state / 'server.plist').unlink(missing_ok=True)
        return
    if not (root / 'app/.next/BUILD_ID').is_file():
        raise RuntimeError('Run Setup.command first.')
    tools = root / 'vendor' / ('darwin-arm64' if platform.machine() in ('arm64', 'aarch64') else 'darwin-x64') / 'bin'
    search_path = f'{tools}:{root}/.venv/bin:/opt/homebrew/bin:/opt/homebrew/opt/node@22/bin:/usr/local/bin:/usr/local/opt/node@22/bin:/usr/bin:/bin:/usr/sbin:/sbin'
    node = shutil.which('node', path=search_path)
    python_bin = resolve_python(root)
    if not node or not python_bin.is_file():
        raise RuntimeError('Node or the Python environment is missing. Run Setup.command.')
    if loaded:
        running_mode = mode_file.read_text().strip() if mode_file.is_file() else 'local'
        if (running_mode == 'lan') != lan:
            raise RuntimeError('Server runs in the other mode. Use Stop.command, then start again.')
        if not ticket.is_file():
            raise RuntimeError('Launcher state missing. Use Stop.command, then start again.')
        instance = ticket.read_text().strip()
    else:
        check_port(PORT, retries=6, delay=0.5)
        instance = uuid.uuid4().hex
        ticket.write_text(instance)
        mode_file.write_text('lan' if lan else 'local')
        token = lan_token(state) if lan else ''
        host = host_token(state)
        if lan:
            # The native shell reads its pairing secrets from the per-user
            # data folder; mirror them so its browser can pair as well.
            try:
                write_secret(native_token_dir() / 'lan-token', token)
                write_secret(native_token_dir() / 'host-token', host)
            except OSError:
                pass
        plist = state / 'server.plist'
        log_file = str(state / 'server.log')
        plist.write_bytes(job_plist(root, node, search_path, instance, label, lan, token, host, stdout_path=log_file, stderr_path=log_file))
        os.chmod(plist, 0o600)
        (Path.home() / 'Library/Application Support/Turkify').mkdir(parents=True, exist_ok=True)
        res = subprocess.run(['/bin/launchctl', 'bootstrap', domain, str(plist)], capture_output=True, text=True)
        plist.unlink(missing_ok=True)
        if res.returncode != 0:
            err = res.stderr.strip() or f'exit code {res.returncode}'
            raise RuntimeError(f'launchctl bootstrap failed: {err}')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    probe_token = lan_token(state) if lan else ''
    request = api_request('/api/server', probe_token)
    for _ in range(60):
        try:
            with opener.open(request, timeout=1) as response:
                if json.load(response).get('instance') == instance:
                    if loaded:
                        # A fresh host secret exists only inside the running
                        # server, so this browser is simply reopened at the plain
                        # address - it already holds the pairing cookie from the
                        # start that launched it.
                        open_ui(URL)
                    else:
                        open_ui(host_url(token, host) if lan else URL)
                    if lan:
                        print_pairing(PORT, lan_token(state))
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    if not loaded:
        subprocess.run(['/bin/launchctl', 'bootout', target], capture_output=True)
    raise RuntimeError('Server did not become ready. Use Stop.command, then try again; run Setup.command if it keeps failing (see README for foreground diagnostics).')


if __name__ == '__main__':
    try:
        args = sys.argv[1:]
        root_override = None
        if '--root' in args:
            index = args.index('--root')
            if index + 1 >= len(args):
                raise RuntimeError('--root requires a folder.')
            root_override = Path(args[index + 1]).expanduser().resolve()
            args = args[:index] + args[index + 2:]
        lan = '--lan' in args
        args = [a for a in args if a != '--lan']
        action = args[0] if len(args) == 1 else 'start'
        if action not in ('start', 'stop'):
            raise RuntimeError('Expected start or stop.')
        control(action, lan, root_override)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
