#!/usr/bin/env python3
"""Local process controller for Turkify on Linux. Never kills a process by PID or by port."""
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import time
import urllib.request
import uuid
from pathlib import Path

PORT = 3402
URL = f'http://127.0.0.1:{PORT}'


def open_ui(root):
    subprocess.run(['xdg-open', URL], check=False)


def data_dir():
    base = os.environ.get('XDG_DATA_HOME') or str(Path.home() / '.local/share')
    return Path(base) / 'Turkify'


def target_name():
    machine = os.uname().machine.lower()
    if machine in ('x86_64', 'amd64'):
        return 'linux-x64'
    if machine in ('aarch64', 'arm64'):
        return 'linux-arm64'
    raise RuntimeError(f'Unsupported CPU: {machine}')


def check_port(port):
    with socket.socket() as probe:
        try:
            probe.bind(('127.0.0.1', port))
        except OSError as exc:
            raise RuntimeError(
                f'Port {port} is busy. Close the other application or stop the previous Turkify instance.'
            ) from exc


def lan_ip():
    try:
        out = subprocess.run(['hostname', '-I'], capture_output=True, text=True)
        if out.returncode == 0 and out.stdout.strip():
            return out.stdout.strip().split()[0]
    except OSError:
        pass
    return None


def host_token():
    """A per-start secret marking this machine's own browser.

    LAN mode answers the whole network, and a `Host` header is written by the
    client - so a phone can claim to be localhost. Host rights (downloading,
    stopping the server) therefore hang on this secret, which only ever
    reaches the browser the launcher opens here. It is not written to disk and
    is regenerated on every start.
    """
    return secrets.token_hex(32)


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
    token_file = state / 'lan-token'
    if token_file.is_file():
        token = token_file.read_text().strip()
        if token:
            return token
    token = secrets.token_hex(32)
    token_file.write_text(token)
    os.chmod(token_file, 0o600)
    return token


def server_env(root, token=''):
    env = os.environ.copy()
    venv_python = root / '.venv/bin/python3'
    try:
        target = target_name()
    except RuntimeError:
        target = None
    tools = root / 'vendor' / target / 'bin' if target else None
    parts = []
    if tools and tools.is_dir():
        parts.append(str(tools))
    parts.append(str(root / '.venv/bin'))
    if env.get('PATH'):
        parts.append(env['PATH'])
    env['PATH'] = ':'.join(parts)
    env.update(
        NODE_ENV='production',
        NEXT_TELEMETRY_DISABLED='1',
        TURKIFY_PYTHON=str(venv_python),
        TURKIFY_DATA_DIR=str(data_dir()),
        TURKIFY_SCRIPTS_DIR=str(root / 'app/scripts'),
    )
    if tools and tools.is_dir():
        env['TURKIFY_TOOLS_DIR'] = str(tools)
    if token:
        env['TURKIFY_LAN_TOKEN'] = token
    return env


def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except (OSError, ValueError, OverflowError):
        return False
    return True


def read_ticket(state):
    ticket = state / 'instance'
    pidfile = state / 'server.pid'
    if not ticket.is_file() or not pidfile.is_file():
        return None, None
    try:
        pid = int(pidfile.read_text().strip())
    except ValueError:
        return None, None
    if not pid_alive(pid):
        return None, None
    return ticket.read_text().strip(), pid


def print_pairing(port, token):
    ip = lan_ip()
    if ip:
        print(f'LAN pairing URL (open once on the phone): http://{ip}:{port}/api/server/pair?token={token}')
    else:
        print('LAN mode is on but the local IP is unknown. Find it with: hostname -I')
        print(f'Then open: http://<that-ip>:{port}/api/server/pair?token={token}')
    ts = tailscale_ip()
    if ts:
        # Away from home, use this one: the tailnet carries it encrypted, so
        # the cafe network sees nothing but ciphertext.
        print(f'Tailscale URL (use this outside your own network): http://{ts}:{port}/api/server/pair?token={token}')
    print('Keep this URL private: it is the password to your library.')


def control(action, lan=False):
    if sys.platform != 'linux':
        raise RuntimeError('This launcher requires Linux.')
    root = Path(__file__).resolve().parents[1]
    state = root / '.runtime'
    state.mkdir(mode=0o700, exist_ok=True)
    mode_file = state / 'mode'
    if action == 'stop':
        _, pid = read_ticket(state)
        if pid:
            os.kill(pid, signal.SIGTERM)
            for _ in range(100):
                if not pid_alive(pid):
                    break
                time.sleep(0.1)
            else:
                os.kill(pid, signal.SIGKILL)
        (state / 'server.pid').unlink(missing_ok=True)
        (state / 'instance').unlink(missing_ok=True)
        mode_file.unlink(missing_ok=True)
        return
    if not (root / 'app/.next/BUILD_ID').is_file():
        raise RuntimeError('Run Setup.sh first.')
    venv_python = root / '.venv/bin/python3'
    if not venv_python.is_file():
        raise RuntimeError('The Python environment is missing. Run Setup.sh.')
    instance, pid = read_ticket(state)
    if pid:
        running_mode = mode_file.read_text().strip() if mode_file.is_file() else 'local'
        if (running_mode == 'lan') != lan:
            raise RuntimeError('Server runs in the other mode. Run Stop.sh, then start again.')
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(URL + '/api/server', timeout=1) as response:
                if json.load(response).get('instance') == instance:
                    open_ui(root)
                    if lan:
                        print_pairing(PORT, lan_token(state))
                    return
        except (OSError, ValueError):
            pass
        raise RuntimeError('Launcher state missing. Run Stop.sh, then start again.')
    check_port(PORT)
    instance = uuid.uuid4().hex
    (state / 'instance').write_text(instance)
    mode_file.write_text('lan' if lan else 'local')
    token = lan_token(state) if lan else ''
    data_dir().mkdir(parents=True, exist_ok=True)
    env = server_env(root, token)
    env['TURKIFY_INSTANCE'] = instance
    log = (state / 'server.log').open('ab')
    proc = subprocess.Popen(
        ['npm', 'start', '--', '--hostname', '0.0.0.0' if lan else '127.0.0.1', '-p', str(PORT)],
        cwd=str(root / 'app'),
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    (state / 'server.pid').write_text(str(proc.pid))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(60):
        if not pid_alive(proc.pid):
            raise RuntimeError('Server exited early. See .runtime/server.log, then run Setup.sh again.')
        try:
            with opener.open(URL + '/api/server', timeout=1) as response:
                if json.load(response).get('instance') == instance:
                    open_ui(root)
                    if lan:
                        print_pairing(PORT, token)
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError('Server did not become ready. See .runtime/server.log for details.')


if __name__ == '__main__':
    try:
        args = sys.argv[1:]
        lan = '--lan' in args
        args = [a for a in args if a != '--lan']
        action = args[0] if len(args) == 1 else 'start'
        if action not in ('start', 'stop'):
            raise RuntimeError('Expected start or stop.')
        control(action, lan)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
