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
    override = os.environ.get('TURKIFY_DATA_DIR')
    if override and Path(override).is_absolute():
        return Path(override)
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
    pairing token so a local stop command can authenticate and the owner's
    browser keeps its rights across restarts; delete the file to rotate it.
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


def token_pairs(root):
    """(lan, host) secrets for the legacy launcher and the native runtime.

    The legacy server keeps its state in the install folder, while the native
    shell keeps it in the per-user data folder. A stop request has to carry
    whichever pair the running server was started with.
    """
    states = [Path(root) / '.runtime', data_dir() / '.runtime']
    pairs = []
    seen = set()
    for state in states:
        try:
            key = state.resolve()
        except OSError:
            key = state
        if key in seen:
            continue
        seen.add(key)
        lan, host = read_secret(state / 'lan-token'), read_secret(state / 'host-token')
        if lan or host:
            pairs.append((lan, host))
    return pairs


def api_request(path, lan='', host='', method='GET', data=None):
    """A request that satisfies the proxy's origin and cookie contract."""
    headers = {'X-Turkify-Client': '1'}
    if data is not None:
        headers['Content-Type'] = 'application/json'
    if method not in ('GET', 'HEAD', 'OPTIONS'):
        headers['Origin'] = URL
        headers['Referer'] = URL + '/'
    cookies = []
    if lan:
        cookies.append('turkify_lan=' + lan)
    if host:
        cookies.append('turkify_host=' + host)
    if cookies:
        headers['Cookie'] = '; '.join(cookies)
    return urllib.request.Request(URL + path, data=data, headers=headers, method=method)


def http_stop(root, timeout=2):
    """Ask the running server to stop through its authenticated local API."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    pairs = token_pairs(root) or [('', '')]
    for lan, host in pairs:
        request = api_request('/api/server/stop', lan, host, 'POST', b'{}')
        try:
            with opener.open(request, timeout=timeout) as response:
                if response.status == 200:
                    return True
        except (OSError, ValueError):
            continue
    return False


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
    if pid <= 1:
        return
    try:
        if pid == os.getpgid(0):
            # Never signal the launcher's own group (the native shell shares
            # its caller's group). The caller only passes groups it owns.
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
            return
    except (OSError, AttributeError):
        pass
    try:
        os.killpg(pid, sig)
        return
    except ProcessLookupError:
        if not pid_alive(pid):
            return
    except (OSError, AttributeError):
        pass
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        pass


def own_pgid():
    try:
        return os.getpgid(0)
    except (OSError, AttributeError):
        return None


def group_alive(pid):
    if pid <= 1:
        return False
    try:
        os.killpg(pid, 0)
    except (OSError, AttributeError):
        return False
    return True


def process_table():
    """pid -> (ppid, pgid, argv) for the processes visible in /proc."""
    table = {}
    try:
        entries = list(Path('/proc').iterdir())
    except OSError:
        return table
    for entry in entries:
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            stat = (entry / 'stat').read_text()
            fields = stat[stat.rindex(')') + 1:].split()
            ppid, pgid = int(fields[1]), int(fields[2])
            argv = [part.decode(errors='replace') for part in (entry / 'cmdline').read_bytes().split(b'\0') if part]
        except (OSError, ValueError, IndexError):
            continue
        table[pid] = (ppid, pgid, argv)
    return table


def descendant_pids(roots, table):
    """Every live descendant of roots, including detached session leaders."""
    children = {}
    for pid, (ppid, _pgid, _argv) in table.items():
        children.setdefault(ppid, []).append(pid)
    seen = set()
    stack = list(roots)
    while stack:
        for child in children.get(stack.pop(), ()):
            if child not in seen:
                seen.add(child)
                stack.append(child)
    return seen


def descendant_groups(roots, table):
    groups = set()
    for pid in descendant_pids(roots, table):
        info = table.get(pid)
        if info and info[1] > 1:
            groups.add(info[1])
    return groups


def native_argv(root, argv):
    if not argv or Path(argv[0]).name.lower() != 'turkify-desktop':
        return False
    args = argv[1:]
    return root in args or '--root=' + root in args


def process_argv(pid):
    try:
        return [part.decode(errors='replace') for part in Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0') if part]
    except OSError:
        return []


def native_pidfile_pids(root, table=None):
    """PIDs recorded by Launcher.sh, accepted only after identity checks."""
    root = str(Path(root).resolve())
    found = []
    for state in (data_dir() / '.runtime', Path(root) / '.runtime'):
        path = state / 'launcher-native.pid'
        try:
            pid = int(path.read_text().strip())
        except (OSError, ValueError):
            continue
        if pid <= 1:
            continue
        if not pid_running(pid):
            path.unlink(missing_ok=True)
            continue
        # Do not require a full /proc scan: the pidfile exists precisely so a
        # restricted scan cannot hide the native shell. Validate this one pid.
        if native_argv(root, process_argv(pid)):
            found.append(pid)
    return found


def find_native_pids(root, table=None):
    """PIDs of the native shell started for this install folder.

    The native app does not use the legacy server.pid ticket. Its launcher lock
    is removed once startup finishes, so the only reliable identity left is the
    executable plus the --root argument Launcher.sh passed. Launcher.sh also
    records its exec PID in the data runtime for restricted-/proc systems.
    """
    table = process_table() if table is None else table
    root = str(Path(root).resolve())
    found = {pid for pid, (_ppid, _pgid, argv) in table.items() if native_argv(root, argv)}
    found.update(native_pidfile_pids(root, table))
    return sorted(found)


def native_server_groups(root, table):
    """Process groups of the native shell's Next child, if it has one."""
    groups = set()
    root = str(Path(root).resolve())
    for state in (Path(root) / '.runtime', data_dir() / '.runtime'):
        try:
            pgid = int((state / 'desktop-server.pid').read_text().strip())
        except (OSError, ValueError):
            continue
        if pgid <= 1:
            continue
        for _pid, (_ppid, proc_pgid, argv) in table.items():
            if proc_pgid == pgid and any(root in arg for arg in argv):
                groups.add(pgid)
                break
    return groups


def pid_running(pid):
    """False for a dead process and for a zombie waiting to be reaped."""
    if not pid_alive(pid):
        return False
    try:
        stat = Path(f'/proc/{pid}/stat').read_text()
        fields = stat[stat.rindex(')') + 1:].split()
        return not fields[0].startswith('Z')
    except (OSError, ValueError, IndexError):
        return True


def stop_legacy(state, table):
    """Stop the npm/Next server started by this launcher, if any."""
    _, pid = read_ticket(state)
    if not pid:
        return None
    groups = {pid}
    groups.update(descendant_groups({pid}, table))
    groups.discard(own_pgid())
    for group in groups:
        signal_group(group, signal.SIGTERM)
    for _ in range(100):
        if not pid_running(pid):
            break
        time.sleep(0.1)
    else:
        for group in groups:
            signal_group(group, signal.SIGKILL)
    for _ in range(50):
        if not any(group_alive(group) for group in groups):
            break
        time.sleep(0.1)
    else:
        for group in groups:
            signal_group(group, signal.SIGKILL)
    clear_ticket(state)
    return pid if pid_running(pid) else None


def stop_native(root, table):
    """Stop the native shell and its separately-grouped Next/helper children."""
    pids = find_native_pids(root, table)
    groups = descendant_groups(pids, table)
    for pid in pids:
        info = table.get(pid)
        if info:
            groups.discard(info[1])
    groups.update(native_server_groups(root, table))
    groups.discard(own_pgid())
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for group in groups:
        signal_group(group, signal.SIGTERM)
    for _ in range(50):
        if not any(pid_running(pid) for pid in pids):
            break
        time.sleep(0.1)
    else:
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    for _ in range(50):
        if not any(group_alive(group) for group in groups):
            break
        time.sleep(0.1)
    else:
        for group in groups:
            signal_group(group, signal.SIGKILL)
    for state in (Path(root) / '.runtime', data_dir() / '.runtime'):
        for name in ('desktop-server.pid', 'launcher-native.pid'):
            path = state / name
            try:
                value = int(path.read_text().split()[0])
            except (OSError, ValueError, IndexError):
                continue
            if value in pids or value in groups or not pid_running(value):
                path.unlink(missing_ok=True)
        lock = state / 'launcher.lock'
        try:
            value = int(lock.read_text().split()[1])
        except (OSError, ValueError, IndexError):
            continue
        if value in pids or not pid_running(value):
            lock.unlink(missing_ok=True)
    return [pid for pid in pids if pid_running(pid)]


def stop_processes(root, state):
    """Stop whichever runtime this install started: legacy, native, or both."""
    table = process_table()
    _, legacy_pid = read_ticket(state)
    native_pids = find_native_pids(root, table)
    if (legacy_pid or native_pids) and http_stop(root):
        # The HTTP route kills its registered helpers before exiting; give it
        # a moment, then fall through to signal anything that is left.
        for _ in range(30):
            time.sleep(0.1)
            table = process_table()
            if not (legacy_pid and pid_running(legacy_pid)) and not find_native_pids(root, table):
                break
    table = process_table()
    legacy_left = stop_legacy(state, table)
    native_left = stop_native(root, table)
    clear_ticket(state)
    if legacy_left or native_left:
        raise RuntimeError('Turkify processes did not stop: %s' % (legacy_left or native_left))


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


def control(action, lan=False, root=None):
    if sys.platform != 'linux':
        raise RuntimeError('This launcher requires Linux.')
    root = Path(root).resolve() if root else Path(__file__).resolve().parents[1]
    state = root / '.runtime'
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    mode_file = state / 'mode'
    if action == 'stop':
        stop_processes(root, state)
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
        request = api_request('/api/server', lan_token(state) if lan else '')
        try:
            with opener.open(request, timeout=1) as response:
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
    host = host_token(state)
    if lan:
        # The native shell reads its pairing secrets from the per-user data
        # folder; mirror them so its browser can pair as well.
        try:
            write_secret(data_dir() / '.runtime/lan-token', token)
            write_secret(data_dir() / '.runtime/host-token', host)
        except OSError:
            pass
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
    request = api_request('/api/server', token)
    for _ in range(60):
        if not pid_alive(proc.pid):
            clear_ticket(state)
            raise RuntimeError('Server exited early. See .runtime/server.log, then run Setup.sh again.')
        try:
            with opener.open(request, timeout=1) as response:
                if json.load(response).get('instance') == instance:
                    open_ui(host_url(token, host) if lan else URL)
                    if lan:
                        print_pairing(PORT, token)
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    # Do not leave a half-started server behind when the readiness probe never
    # succeeds (the LAN pairing gate used to make this the normal outcome).
    try:
        stop_processes(root, state)
    except Exception:
        try:
            signal_group(proc.pid, signal.SIGKILL)
        except OSError:
            pass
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
        valid_actions = ('start', 'stop', 'install-service', 'uninstall-service', 'status')
        if action not in valid_actions:
            raise RuntimeError(f'Expected one of: {", ".join(valid_actions)}')
        root_dir = root_override or Path(__file__).resolve().parents[1]
        if action == 'install-service':
            install_systemd_service(root_dir, lan=lan)
        elif action == 'uninstall-service':
            uninstall_systemd_service()
        elif action == 'status':
            show_service_status()
        else:
            control(action, lan, root_override)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
