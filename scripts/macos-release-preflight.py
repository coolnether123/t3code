#!/usr/bin/env python3
"""Boot a packaged desktop on copied real state before stopping the live app."""

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import plistlib
import runpy
import shutil
import socket
import sqlite3
import subprocess
import time
import urllib.request


def desktop_environment(environ):
    env = dict(environ)
    for key in list(env):
        if key.startswith(('T3CODE_BOOTSTRAP_', 'VITE_')) or key in (
            'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'T3CODE_DESKTOP_BOOTSTRAP_FD', 'T3CODE_PARENT_PID',
        ):
            del env[key]
    return env


RESERVE_BYTES = 20 * 1024**3
COPY_HEADROOM = 64 * 1024**2


def snapshot_allocation(database):
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as live:
        page_size = live.execute('PRAGMA page_size').fetchone()[0]
        pages = live.execute('PRAGMA page_count').fetchone()[0]
        free_pages = live.execute('PRAGMA freelist_count').fetchone()[0]
    return 2 * (pages - free_pages) * page_size + COPY_HEADROOM


def compact_database(database, target):
    if shutil.disk_usage(target.parent).free - snapshot_allocation(database) < RESERVE_BYTES:
        raise RuntimeError('copied-state preflight would cross the 20 GiB reserve')
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as live:
        reserve_lost = False

        def check_reserve():
            nonlocal reserve_lost
            reserve_lost = shutil.disk_usage(target.parent).free < RESERVE_BYTES + COPY_HEADROOM
            return int(reserve_lost)

        live.set_progress_handler(check_reserve, 1)
        try:
            live.execute('VACUUM INTO ?', (str(target),))
        except sqlite3.OperationalError:
            if reserve_lost:
                raise RuntimeError('copied-state preflight would cross the 20 GiB reserve') from None
            raise


def clone_database(database, target):
    """Hold a read snapshot while cloning. Any concurrent file change refuses the copy."""
    clone_files = runpy.run_path(str(Path(__file__).with_name('macos-storage.py')))['clone_database_files']
    uri = database.as_uri() + '?mode=ro'
    with closing(sqlite3.connect(uri, uri=True, timeout=0)) as live, \
         closing(sqlite3.connect(uri, uri=True, timeout=0)) as observer:
        version = observer.execute('PRAGMA data_version').fetchone()[0]
        live.execute('BEGIN')
        live.execute('SELECT count(*) FROM sqlite_schema').fetchone()
        # SQLite reconstructs the shared-memory index from the WAL on the copy.
        # For rollback journals the shared read lock excludes a commit during the clone.
        if Path(str(database) + '-journal').exists():
            raise RuntimeError('rollback journal present; retry after the writer finishes')
        clone_files(database, target)
        if observer.execute('PRAGMA data_version').fetchone()[0] != version:
            raise RuntimeError('SQLite committed during the clone; retry preflight')


def verify_snapshot(copied, apfs_clone):
    if apfs_clone:
        # A full quick_check still reads the database. Verify the catalog here
        # and let the installer require a healthy boot of this same snapshot.
        check = 'PRAGMA quick_check(sqlite_schema)'
    else:
        check = 'PRAGMA integrity_check'
    if copied.execute(check).fetchall() != [('ok',)]:
        raise RuntimeError('copied-state snapshot integrity check failed')


def snapshot(home, destination, apfs_clone=False):
    userdata = destination / 'userdata'
    userdata.mkdir(parents=True, mode=0o700)
    source = home / 'userdata'
    name = 'statev2.sqlite' if (source / 'statev2.sqlite').exists() else 'state.sqlite'
    target = userdata / name
    if apfs_clone:
        clone_database(source / name, target)
    else:
        compact_database(source / name, target)
    with closing(sqlite3.connect(target)) as copied, copied:
        verify_snapshot(copied, apfs_clone)
        tables = {row[0] for row in copied.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        # Keep the full database and migration history, but never replay copied work.
        threads = 'orchestration_v2_projection_threads'
        if threads in tables:
            copied.execute(f"UPDATE {threads} SET deleted_at='2000-01-01T00:00:00Z'")
        # Startup cleanup deletes a deleted thread's checkpoint refs in its real repository,
        # so the copy must not name any real folder.
        detached = str(destination / 'detached-workspaces')
        if threads in tables:
            copied.execute(f"UPDATE {threads} SET payload_json=json_set(payload_json, '$.worktreePath', NULL) "
                           "WHERE json_valid(payload_json) AND json_extract(payload_json, '$.worktreePath') IS NOT NULL")
        scopes = 'orchestration_v2_projection_checkpoint_scopes'
        if scopes in tables:
            copied.execute(f"UPDATE {scopes} SET payload_json=json_set(payload_json, '$.cwd', ?) "
                           "WHERE json_valid(payload_json) AND json_extract(payload_json, '$.cwd') IS NOT NULL", (detached,))
        if 'projection_projects' in tables:
            copied.execute("UPDATE projection_projects SET workspace_root=? || '/' || project_id", (detached,))
        if 'projection_threads' in tables:
            copied.execute('UPDATE projection_threads SET worktree_path=NULL')
        for table in ('scheduled_tasks', 'orchestration_v2_effect_outbox',
                      'orchestration_v2_thread_launch_workflows', 'provider_session_runtime',
                      'auth_sessions', 'auth_pairing_links', 'peer_environment_links'):
            if table in tables:
                copied.execute('DELETE FROM ' + table)
    for name in ('environment-id', 'settings.json', 'client-settings.json'):
        if (source / name).is_file():
            shutil.copy2(source / name, userdata / name)
    # Neither the live connection catalog nor browser sessions or secrets are copied.
    return target.stat().st_size


def processes():
    rows = {}
    for line in subprocess.check_output(['/bin/ps', '-ww', '-axo', 'pid=,ppid=,command='], text=True).splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) == 3:
            rows[int(parts[0])] = (int(parts[1]), parts[2])
    return rows


def preflight(app, home, output, wait_seconds=90, backend=None, node=None, apfs_clone=False):
    home, output = home.resolve(), output.resolve()
    app = app.resolve() if app else None
    if output.exists() or output == home or home in output.parents or output in home.parents:
        raise ValueError('preflight requires a fresh directory outside the live home')
    output.mkdir(mode=0o700, parents=True)
    isolated = output / 'home'
    size = snapshot(home, isolated, apfs_clone=apfs_clone)
    executable = (app / 'Contents/MacOS' / plistlib.loads((app / 'Contents/Info.plist').read_bytes())['CFBundleExecutable']) if app else node.resolve()
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    env = desktop_environment(os.environ)
    log = output / 'desktop.log'
    isolated_env = dict(HOME=str(isolated), CODEX_HOME=str(isolated / 'no-credentials'),
                           T3CODE_HOME=str(isolated), T3CODE_PORT=str(port),
                           T3CODE_BACKGROUND_LAUNCH='1', T3CODE_DISABLE_AUTO_UPDATE='1',
                           T3CODE_NO_BROWSER='true', T3CODE_TAILSCALE_SERVE='false')
    if app:
        args = ['open', '-g', '-n', '-a', str(app)]
        for key, value in isolated_env.items():
            args += ['--env', key + '=' + value]
        args += ['--stdout', str(log), '--stderr', str(log)]
    else:
        args = [str(executable), str(backend.resolve()), 'serve', '--mode', 'web', '--base-dir', str(isolated), '--host', '127.0.0.1', '--port', str(port), '--no-browser']
        env.update(isolated_env)
    owned = {}
    identity = (app / 'Contents/Resources/app.asar') if app else backend.resolve()
    receipt = dict(healthy=False, port=port, copiedDatabaseBytes=size,
                   candidateSha256=hashlib.sha256(identity.read_bytes()).hexdigest(),
                   recovery='disabled in copied database', sourceHome=str(home),
                   databaseVerification='catalog check and candidate boot' if apfs_clone else 'full integrity check')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        child = None
        if app:
            if any(command == str(executable) for _, command in processes().values()):
                raise RuntimeError('preflight candidate is already running')
            subprocess.run(args, env=env, check=True, timeout=15)
        else:
            with log.open('xb') as stream:
                child = subprocess.Popen(args, env=env, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
            rows = processes()
            if child.pid in rows:
                owned[child.pid] = rows[child.pid][1]
        deadline = time.monotonic() + wait_seconds
        while time.monotonic() < deadline:
            rows = processes()
            for pid, (parent, command) in rows.items():
                if (app and command == str(executable)) or parent in owned:
                    owned[pid] = command
            try:
                listener = subprocess.check_output(['/usr/sbin/lsof', '-nP', '-iTCP:' + str(port), '-sTCP:LISTEN', '-Fp'], text=True, stderr=subprocess.DEVNULL)
                pids = {int(line[1:]) for line in listener.splitlines() if line.startswith('p')}
                if len(pids) != 1 or not pids.issubset(owned):
                    raise ValueError('preflight listener is not owned by the candidate')
                for route in ('/api/health', '/api/auth/session', '/.well-known/t3/environment'):
                    with opener.open('http://127.0.0.1:' + str(port) + route, timeout=3) as response:
                        if response.status != 200:
                            raise ValueError('preflight health endpoint failed')
                        if route.endswith('/environment'):
                            descriptor = json.loads(response.read(65536))
                            if descriptor.get('environmentId') != (isolated / 'userdata/environment-id').read_text().strip():
                                raise ValueError('preflight environment differs')
                receipt.update(healthy=True, health=200, listenerPid=next(iter(pids)))
                break
            except (OSError, ValueError, subprocess.SubprocessError):
                time.sleep(1)
    finally:
        rows = processes()
        for pid, command in owned.items():
            if pid in rows and rows[pid][1] == command:
                try:
                    os.kill(pid, 15)
                except ProcessLookupError:
                    pass
        deadline = time.monotonic() + 3
        while any(pid in processes() for pid in owned) and time.monotonic() < deadline:
            time.sleep(0.1)
        rows = processes()
        for pid, command in reversed(list(owned.items())):
            if pid in rows and rows[pid][1] == command:
                try:
                    os.kill(pid, 9)
                except ProcessLookupError:
                    pass
        if child is not None:
            child.wait(timeout=5)
        receipt['ownedPids'] = list(owned)
        (output / 'receipt.json').write_text(json.dumps(receipt, indent=2))
    print(json.dumps(receipt))
    if not receipt['healthy']:
        raise RuntimeError('candidate failed copied-state desktop preflight; live app unchanged')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--app', type=Path)
    target.add_argument('--backend', type=Path)
    parser.add_argument('--apfs-clone', action='store_true', help='Use an APFS database and WAL clone, with no full-copy fallback.')
    parser.add_argument('--node', type=Path)
    parser.add_argument('--home', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.backend and not args.node:
        parser.error('--backend requires --node')
    preflight(args.app, args.home, args.output, backend=args.backend, node=args.node, apfs_clone=args.apfs_clone)
