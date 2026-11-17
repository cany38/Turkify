#!/usr/bin/env python3
"""Local process controller for Turkify on Linux. Only ever signals the process group it
started itself: a PID or a port it merely found lying around is never touched."""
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


def open_ui(url):
    """Open the browser. xdg-open is missing on minimal installs and can fail
    without a default browser; by this point the server is already up, so a
    failure here only means the user has to open the address by hand.
    """
    try:
        opened = subprocess.run(['xdg-open', url], check=False).returncode == 0
    except OSError:
        opened = False
    if not opened:
        print('Could not open the browser: xdg-open is missing or failed.')
        print(f'Open this address yourself: {url}')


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
            # Without SO_REUSEADDR a connection the stopped server left in
            # TIME_WAIT (a browser keep-alive being closed) fails bind() for
            # ~60s even though the port itself is free.
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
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
    token_file = state / 'lan-token'
    if token_file.is_file():
        token = token_file.read_text().strip()
        if token:
            return token
    token = secrets.token_hex(32)
    token_file.write_text(token)
    os.chmod(token_file, 0o600)
    return token


def server_env(root, token='', host=''):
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
    if host:
        env['TURKIFY_HOST_TOKEN'] = host
    return env


def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except (OSError, ValueError, OverflowError):
        return False
    return True


def boot_time():
    """Seconds since the epoch when this machine booted, or None if unreadable.

    Process start times are counted from boot, so on their own they look the
    same after a reboot. Pairing them with the boot time makes a ticket written
    before a restart impossible to match against a process started after it.
    """
    try:
        with open('/proc/stat') as handle:
            for line in handle:
                if line.startswith('btime '):
                    return line.split()[1]
    except (OSError, IndexError):
        pass
    # Fallback when /proc/stat does not provide btime (containers / WSL / minimal kernels):
    try:
        with open('/proc/uptime') as handle:
            uptime_seconds = float(handle.read().split()[0])
            return str(int(time.time() - uptime_seconds))
    except (OSError, IndexError, ValueError):
        pass
    return '0'


def start_ticks(pid):
    """Field 22 of /proc/<pid>/stat: when the kernel started this pid, in ticks since boot.

    The number changes with every process, so a value written at launch only
    matches the process that was actually launched - which is what makes a
    recycled PID distinguishable from our own.
    """
    try:
        stat = Path(f'/proc/{pid}/stat').read_text()
    except OSError:
        return None
    # comm (field 2) may contain spaces and parentheses, so parse after the last ')'.
    fields = stat[stat.rindex(')') + 1:].split()
    return fields[19] if len(fields) > 19 else None


def clear_ticket(state):
    """Drop the launcher state files, whether the server is gone or not."""
    for name in ('server.pid', 'instance', 'mode'):
        (state / name).unlink(missing_ok=True)


def write_ticket(state, pid):
    """Record the pid together with the kernel's identity of that exact process."""
    (state / 'server.pid').write_text(json.dumps({
        'pid': pid,
        'boot': boot_time(),
        'start': start_ticks(pid),
    }))


def read_ticket(state):
    """(instance, pid) of the server this launcher started, while it is still that process.

    `pid_alive()` proves nothing on its own: the files under .runtime survive a
    crash or a reboot, the kernel hands low numbers out again, and everything it
    gives them to runs as the same user. Stop used to SIGTERM whatever turned up
    there - a browser or an editor. So the ticket carries the boot time and the
    start ticks next to the pid, and anything that does not match is stale:
    the leftovers are cleared, never signalled.
    """
    ticket = state / 'instance'
    pidfile = state / 'server.pid'
    if not ticket.is_file() or not pidfile.is_file():
        return None, None
    try:
        saved = json.loads(pidfile.read_text())
        pid = int(saved['pid'])
        boot, start = saved.get('boot'), saved.get('start')
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        # Unreadable, or a bare PID written by an older launcher: unverifiable.
        clear_ticket(state)
        return None, None
    if not pid_alive(pid):
        clear_ticket(state)
        return None, None
    curr_boot = boot_time()
    curr_start = start_ticks(pid)
    if boot and curr_boot and boot != '0' and curr_boot != '0':
        if boot != curr_boot:
            clear_ticket(state)
            return None, None
    if start is not None and curr_start is not None:
        if start != curr_start:
            clear_ticket(state)
            return None, None
    return ticket.read_text().strip(), pid


def signal_group(pid, sig):
    """Signal the whole process group the server leads, not just the server.

    `npm start` is launched with `start_new_session=True`, so the server leads
    its own group and that group also holds `next start` plus the yt-dlp, python
    and ffmpeg children a download spawns. Signalling the leader alone left those
    running: the server looked stopped while a download kept writing into Musics.
    If no such group exists - a server started before the launcher moved it into
    its own session - the leader is signalled directly so it still stops. Any
    other error is real and travels on to the caller.
    """
    try:
        os.killpg(pid, sig)
        return
    except ProcessLookupError:
        if not pid_alive(pid):
            return
    except OSError:
        pass
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        pass


def group_alive(pid):
    try:
        os.killpg(pid, 0)
    except OSError:
        return False
    return True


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
            signal_group(pid, signal.SIGTERM)
            for _ in range(100):
                if not pid_alive(pid):
                    break
                time.sleep(0.1)
            else:
                signal_group(pid, signal.SIGKILL)
            # Helpers that outlive the server keep the group alive on their own,
            # so they get the same treatment instead of lingering as orphans.
            for _ in range(50):
                if not group_alive(pid):
                    break
                time.sleep(0.1)
            else:
                signal_group(pid, signal.SIGKILL)
        clear_ticket(state)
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
                    # A fresh host secret exists only inside the server process,
                    # so this browser is simply reopened at the plain address -
                    # it already holds the pairing cookie from the start that
                    # launched it.
                    open_ui(URL)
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
    host = host_token()
    data_dir().mkdir(parents=True, exist_ok=True)
    env = server_env(root, token, host)
    env['TURKIFY_INSTANCE'] = instance
    log = (state / 'server.log').open('ab')
    def _detach():
        os.setsid()
        if hasattr(signal, 'SIGHUP'):
            signal.signal(signal.SIGHUP, signal.SIG_IGN)

    proc = subprocess.Popen(
        ['npm', 'start', '--', '--hostname', '0.0.0.0' if lan else '127.0.0.1', '-p', str(PORT)],
        cwd=str(root / 'app'),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        preexec_fn=_detach,
    )
    write_ticket(state, proc.pid)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(60):
        if not pid_alive(proc.pid):
            raise RuntimeError('Server exited early. See .runtime/server.log, then run Setup.sh again.')
        try:
            with opener.open(URL + '/api/server', timeout=1) as response:
                if json.load(response).get('instance') == instance:
                    open_ui(host_url(token, host) if lan else URL)
                    if lan:
                        print_pairing(PORT, token)
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError('Server did not become ready. See .runtime/server.log for details.')


def systemd_unit_path():
    config_home = os.environ.get('XDG_CONFIG_HOME') or str(Path.home() / '.config')
    return Path(config_home) / 'systemd' / 'user' / 'turkify.service'


def systemd_unit_content(root, lan=False):
    venv_python = root / '.venv/bin/python3'
    launcher = root / 'scripts/launcher.py'
    # systemd splits ExecStart/ExecStop on whitespace, so a path with a space
    # has to be quoted or the unit runs "/home/can/My" instead of the launcher.
    cmd_start = f'"{venv_python}" "{launcher}" start' + (' --lan' if lan else '')
    cmd_stop = f'"{venv_python}" "{launcher}" stop'
    return f"""[Unit]
Description=Turkify Music Server
Documentation=https://github.com/canyi/Turkify
After=network.target

[Service]
Type=forking
WorkingDirectory={root}
ExecStart={cmd_start}
ExecStop={cmd_stop}
Restart=on-failure
RestartSec=5
TimeoutStartSec=60
TimeoutStopSec=15

[Install]
WantedBy=default.target
"""


def install_systemd_service(root, lan=False):
    unit_file = systemd_unit_path()
    unit_file.parent.mkdir(parents=True, exist_ok=True)
    content = systemd_unit_content(root, lan=lan)
    unit_file.write_text(content, encoding='utf-8')
    print(f'Systemd user unit written: {unit_file}')
    try:
        subprocess.run(['systemctl', '--user', 'daemon-reload'], check=False)
        subprocess.run(['systemctl', '--user', 'enable', 'turkify.service'], check=False)
        print('Systemd user unit enabled: turkify.service')
        print('You can manage it with: systemctl --user {start|stop|status} turkify.service')
    except OSError:
        print('Note: systemctl command not available. Service unit written, activate when systemd is running.')


def uninstall_systemd_service():
    unit_file = systemd_unit_path()
    try:
        subprocess.run(['systemctl', '--user', 'stop', 'turkify.service'], check=False)
        subprocess.run(['systemctl', '--user', 'disable', 'turkify.service'], check=False)
    except OSError:
        pass
    if unit_file.is_file():
        unit_file.unlink()
        print(f'Systemd user unit removed: {unit_file}')
        try:
            subprocess.run(['systemctl', '--user', 'daemon-reload'], check=False)
        except OSError:
            pass
    else:
        print('Systemd user unit was not installed.')


def show_service_status():
    unit_file = systemd_unit_path()
    print(f'Systemd unit file: {unit_file} (exists: {unit_file.is_file()})')
    try:
        subprocess.run(['systemctl', '--user', 'status', 'turkify.service'], check=False)
    except OSError:
        print('systemctl not available.')


if __name__ == '__main__':
    try:
        args = sys.argv[1:]
        lan = '--lan' in args
        args = [a for a in args if a != '--lan']
        action = args[0] if len(args) == 1 else 'start'
        valid_actions = ('start', 'stop', 'install-service', 'uninstall-service', 'status')
        if action not in valid_actions:
            raise RuntimeError(f'Expected one of: {", ".join(valid_actions)}')
        root_dir = Path(__file__).resolve().parents[1]
        if action == 'install-service':
            install_systemd_service(root_dir, lan=lan)
        elif action == 'uninstall-service':
            uninstall_systemd_service()
        elif action == 'status':
            show_service_status()
        else:
            control(action, lan)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
