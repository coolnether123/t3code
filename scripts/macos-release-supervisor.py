#!/usr/bin/env python3
"""Run one prepared guarded release under launchd, then continue its owning thread."""

import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import sqlite3
import subprocess
import sys
import time
import uuid

ACTIVE = {'preparing', 'queued', 'starting', 'running', 'waiting'}


class ReleaseHeld(RuntimeError):
    pass


def write_once(path, value):
    with path.open('x') as stream:
        json.dump(value, stream, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    descriptor = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def check_stops(root, automation):
    if any(os.path.lexists(root / name) for name in ('STOP-ALL', 'STOP-' + automation)):
        raise ReleaseHeld('STOP control holds release and continuation')


def human_messages(detail):
    return [m['id'] for m in detail.get('messages', [])
            if m.get('role') == 'user']


def continuation(config, detail):
    thread = detail['thread']
    runs = detail.get('runs', [])
    source = next((r for r in runs if r['id'] == config['sourceRunId']), None)
    if (thread['id'] != config['threadId'] or thread['projectId'] != config['projectId']
            or human_messages(detail) != config['userMessageIds']
            or any(thread.get(k) for k in ('archivedAt', 'deletedAt', 'snoozedUntil'))
            or thread.get('settledOverride') == 'settled'
            or thread.get('paused') is True
            or source is None or source['status'] not in {'completed', 'interrupted', 'cancelled'}
            or max(runs, key=lambda r: r.get('ordinal', 0))['id'] != source['id']
            or any(r.get('status') in ACTIVE for r in runs)
            or any(r.get('status') == 'pending' for r in detail.get('runtimeRequests', []))
            or any(t.get('status') in {'pending', 'running'} for t in detail.get('providerTurns', []))
            or any(t.get('pendingBackgroundTasks') for t in detail.get('providerThreads', []))
            or any(t.get('type') in {'run_interrupt_request', 'thread_stop_request'}
                   and t.get('runId') in {None, source['id']} for t in detail.get('turnItems', []))):
        raise ReleaseHeld('Owning thread changed, is stopped, or already has work; do not duplicate')
    if config.get('restartSource'):
        if (thread.get('providerInstanceId') != source.get('providerInstanceId')
                or not source.get('modelSelection')
                or source['modelSelection'].get('instanceId') != source.get('providerInstanceId')):
            raise ReleaseHeld('Restart source account or model identity changed')
        if ((thread.get('lineage') or {}).get('relationshipToParent') == 'subagent'
                or any(item.get('type') == 'secret_request' and item.get('runId') == source['id']
                       and item.get('secretStatus') in {'pending', 'cancelled'} for item in detail.get('turnItems', []))
                or any(request.get('status') in {'cancelled', 'expired'}
                       and (request.get('responseCapability') or {}).get('type') == 'not_resumable'
                       for request in detail.get('runtimeRequests', []))):
            raise ReleaseHeld('Delegation or security hold requires native guarded recovery')
        return dict(type='message.dispatch', commandId='command:restart-continuation:' + source['id'],
                    threadId=thread['id'], messageId='message:restart-continuation:' + source['id'],
                    text=config['continuationText'], attachments=[], createdBy='agent', creationSource='server',
                    dispatchMode=dict(type='start_immediately'), modelSelection=source['modelSelection'],
                    restartContinuationOfRunId=source['id'])
    ident = str(uuid.uuid5(uuid.NAMESPACE_URL, 't3-release:' + config['releaseId']))
    # Completed/cancelled release owners cannot use the interrupted-only manual-resume command.
    return dict(type='message.dispatch', commandId=ident, threadId=thread['id'],
                messageId=ident + '-message', text=config['continuationText'], attachments=[],
                createdBy='system', creationSource='server', dispatchMode=dict(type='start_immediately'))


def runtime(config, root):
    sys.path.insert(0, config['runtimeAdapterDirectory'])
    from t3_runtime import T3Runtime
    return T3Runtime(ledger_path=root / 'continuation-ledger.json')


def is_lane(thread, first_message):
    return (thread.get('createdBy') == 'agent' and thread.get('creationSource') == 'server'
            and ('otis-infrastructure' in (thread.get('tags') or [])
                 or re.search(r'/wanda-lanes-\d{8}/LANE-[A-Z][A-Z0-9]*\.md\b', first_message) is not None))


def capture_host(config, root):
    check_stops(Path(config['stopDirectory']), config['automationId'])
    rt = runtime(config, root)
    rt._verify_environment()
    captured_at = dt.datetime.now(dt.timezone.utc).isoformat()
    with sqlite3.connect((rt.state_dir / 'statev2.sqlite').as_uri() + '?mode=ro', uri=True) as db:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        threads = {t['id']: t for (raw,) in db.execute('SELECT payload_json FROM orchestration_v2_projection_threads') for t in [json.loads(raw)]}
        protected = {}
        if config.get('nativeRecovery') is True:
            keys = ('id', 'title', 'projectId', 'sectionId', 'sectionManualOverride',
                    'activeOrderKey', 'pinOrderKey', 'pinnedAt', 'archivedAt', 'deletedAt',
                    'settledAt', 'settledOverride', 'autoSettleDisabledAt')
            protected = dict(
                sidebar=[{key: thread.get(key) for key in keys} for thread in threads.values()],
                projects=db.execute('SELECT project_id,title,workspace_root,sections_json,unsorted_section_collapsed,pinned_at,archived_at,deleted_at FROM projection_projects ORDER BY project_id').fetchall(),
                completedItems={json.loads(raw)['id']: hashlib.sha256(raw.encode()).hexdigest()
                    for (raw,) in db.execute("SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE status='completed'")},
                stoppedRunIds=[row[0] for row in db.execute("SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items WHERE type='run_interrupt_request' AND run_id IS NOT NULL")])
        runs = [r for (raw,) in db.execute('SELECT payload_json FROM orchestration_v2_projection_runs') for r in [json.loads(raw)] if r.get('status') in ACTIVE]
        captured = []
        for run in runs:
            thread = threads[run['threadId']]
            launched = thread.get('createdBy') == 'agent' and thread.get('creationSource') == 'server'
            first_row = db.execute("SELECT substr(json_extract(payload_json,'$.text'),1,100000) FROM orchestration_v2_projection_messages WHERE thread_id=? AND role='user' ORDER BY created_at,message_id LIMIT 1", (thread['id'],)).fetchone() if launched else None
            first = first_row[0] or '' if first_row else ''
            human_ids = [row[0] for row in db.execute("SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id=? AND role='user' ORDER BY created_at,message_id", (thread['id'],))]
            captured.append(dict(threadId=thread['id'], projectId=thread['projectId'], runId=run['id'],
                                 status=run['status'],
                                 title=thread['title'], owner=dict(providerInstanceId=run.get('providerInstanceId'), createdBy=thread.get('createdBy'), creationSource=thread.get('creationSource')),
                                 lane=is_lane(thread, first), userMessageIds=human_ids))
    value = dict(releaseId=config['releaseId'], environmentId=(rt.state_dir / 'environment-id').read_text().strip(),
                 capturedAt=captured_at, runs=captured, **protected)
    write_once(root / 'host-running-before.json', value)
    if config.get('nativeRecovery') is True:
        # The outgoing binary cannot journal the new recovery field. Fence only
        # this release's shutdown, including runs begun after this inventory.
        fence_path = rt.state_dir.parent / 'runtime/update-checkpoint.json'
        fence = json.loads(fence_path.read_text())
        if fence.get('version') != 1 or fence.get('active') is not True:
            raise ReleaseHeld('A fresh active checkpoint is required before the cut')
        fence.update(restartRecoverySince=captured_at,
                     restartRecoveryReleaseId=config['releaseId'],
                     restartRecoveryInProgress=True)
        temporary = fence_path.with_suffix('.capture')
        with temporary.open('x') as stream:
            os.chmod(temporary, 0o600)
            json.dump(fence, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, fence_path)
    print(json.dumps(dict(capturedRuns=len(captured), lanes=sum(r['lane'] for r in captured))))


def recover_running(config, captured, rt, root):
    folder = root / 'lane-recovery'
    folder.mkdir(mode=0o700, exist_ok=True)
    results = []
    for row in captured['runs']:
        key = hashlib.sha256((row['threadId'] + ':' + row['runId']).encode()).hexdigest()[:24]
        receipt_path = folder / (key + '.json')
        if receipt_path.exists():
            results.append(json.loads(receipt_path.read_text()))
            continue
        result = dict(threadId=row['threadId'], runId=row['runId'], title=row['title'], owner=row['owner'])
        try:
            check_stops(Path(config['stopDirectory']), config['automationId'])
            if row['threadId'] == config['threadId']:
                raise ReleaseHeld('Owning thread uses its existing stable continuation identity')
            detail = rt._detail(row['threadId'])
            existing = [run for run in detail['runs'] if run.get('restartContinuationOfRunId') == row['runId']]
            if existing:
                latest = max(existing, key=lambda run: run.get('ordinal', 0))
                result.update(status='observed', continuationRunId=latest['id'], continuationStatus=latest['status'])
                write_once(receipt_path, result)
                results.append(result)
                continue
            if config.get('nativeRecovery') is True:
                # Observe only. Native durable restart identities own every wake.
                result.update(status='pending', reason='Native recovery has not accepted a provider turn yet')
                results.append(result)
                continue
            source = next((r for r in detail['runs'] if r['id'] == row['runId']), None)
            if source is None or source.get('status') not in {'cancelled', 'interrupted'} or not source.get('completedAt'):
                raise ReleaseHeld('Source was not cancelled by this release')
            cancelled = dt.datetime.fromisoformat(source['completedAt'].replace('Z', '+00:00'))
            if cancelled < dt.datetime.fromisoformat(captured['capturedAt'].replace('Z', '+00:00')):
                raise ReleaseHeld('Source cancellation predates this release snapshot')
            for message in detail.get('messages', []):
                if message.get('role') == 'user' and message['id'] not in row.get('userMessageIds', []):
                    if not message.get('createdAt') or dt.datetime.fromisoformat(message['createdAt'].replace('Z', '+00:00')) >= cancelled:
                        raise ReleaseHeld('Human message after cancellation; leave the thread alone')
            fence_path = rt.state_dir.parent / 'runtime/update-checkpoint.json'
            fence = json.loads(fence_path.read_text())
            if (fence.get('version') != 1 or row['runId'] in fence.get('heldRunIds', [])
                    or row['runId'] not in fence.get('authorizedRunIds', [])):
                raise ReleaseHeld('Source checkpoint is held or not authorized; reconcile before continuing')
            owner = row.get('owner')
            if isinstance(owner, dict) and source.get('providerInstanceId') != owner.get('providerInstanceId'):
                raise ReleaseHeld('Captured source account changed')
            lane_config = dict(config, threadId=row['threadId'], projectId=row['projectId'], sourceRunId=row['runId'],
                               userMessageIds=row.get('userMessageIds', []), restartSource=True,
                               releaseId=config['releaseId'] + ':' + row['threadId'] + ':' + row['runId'],
                               continuationText='Continue from your checkpoint; you were cancelled by a T3 release, not by a decision. This is the same task with no new authority. Read your current checkpoint, receipts and holds first. Reconcile any uncertain action before continuing; never replay confirmed saves, sends or other writes. Preserve STOP controls and all existing client and security limits.')
            command = continuation(lane_config, detail)
            check_stops(Path(config['stopDirectory']), config['automationId'])
            receipt = rt._dispatch_once(command, 'release-lane-' + lane_config['releaseId'])
            result.update(status='acknowledged', receipt=receipt)
        except Exception as error:
            result.update(status='held', reason=str(error))
        write_once(receipt_path, result)
        results.append(result)
    return results


def recover_host(config, root):
    check_stops(Path(config['stopDirectory']), config['automationId'])
    captured = json.loads((root / 'host-running-before.json').read_text())
    rt = runtime(config, root)
    rt._verify_environment()
    if ((rt.state_dir / 'environment-id').read_text().strip() != captured['environmentId']
            or captured['releaseId'] != config['releaseId']
            or rt._request('GET', '/api/auth/session').get('authenticated') is not True):
        raise ReleaseHeld('Release host identity or authenticated health differs')
    results = recover_running(config, captured, rt, root)
    if rt.auth_cleanup_failed:
        raise ReleaseHeld('Recovery scoped session cleanup is unverified')
    target = root / 'host-recovery-result.json'
    if not target.exists():
        write_once(target, dict(environmentId=captured['environmentId'], runs=results))
    print(json.dumps(dict(recorded=len(results), continued=sum(r['status'] == 'acknowledged' for r in results))))


def mark_health(config, root):
    captured = json.loads((root / 'host-running-before.json').read_text())
    if captured['releaseId'] != config['releaseId']:
        raise ReleaseHeld('Health signal does not belong to this release')
    path = root / 'health-ready.json'
    if not path.exists():
        prepared = root / 'health-ready-prepared.json'
        write_once(prepared, dict(releaseId=config['releaseId'], environmentId=captured['environmentId'],
                                 healthPassedAt=time.time()))
        os.link(prepared, path)


def wait_health(config, root):
    # The switch emits this before rollback hashing; old pre-switch health cannot satisfy it.
    while not (root / 'health-ready.json').exists():
        check_stops(Path(config['stopDirectory']), config['automationId'])
        time.sleep(0.25)
    signal = json.loads((root / 'health-ready.json').read_text())
    rt = runtime(config, root)
    rt._verify_environment()
    if (signal['releaseId'] != config['releaseId']
            or signal['environmentId'] != (rt.state_dir / 'environment-id').read_text().strip()
            or rt._request('GET', '/api/auth/session').get('authenticated') is not True
            or rt.auth_cleanup_failed):
        raise ReleaseHeld('Early recovery requires fresh authenticated host health')
    print(json.dumps(signal), flush=True)


def recover_and_continue(config, root):
    check_stops(Path(config['stopDirectory']), config['automationId'])
    if not (root / 'host-recovery-command.json').exists():
        command = config.get('laneRecoveryCommand', [sys.executable, str(Path(__file__).resolve()), 'recover-host', str(root / 'manifest.json')])
        with (root / 'host-recovery.log').open('xb') as log:
            recovered = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        write_once(root / 'host-recovery-command.json', dict(exit=recovered.returncode))
    if config.get('nativeRecovery') is True:
        return
    if (root / 'continuation.json').exists() or (root / 'continuation-held.json').exists():
        return
    rt = runtime(config, root)
    try:
        command = continuation(config, rt._detail(config['threadId']))
        receipt = rt._dispatch_once(command, 'release-continuation-' + config['releaseId'])
        write_once(root / 'continuation.json', dict(dispatched=True, receipt=receipt))
    except ReleaseHeld as error:
        write_once(root / 'continuation-held.json', dict(dispatched=False, reason=str(error)))


def run_release(config, root, env, config_path):
    ready_command = config.get('healthReadyCommand', [sys.executable, str(Path(__file__).resolve()), 'wait-health', str(config_path)])
    with (root / 'release.log').open('xb') as log, (root / 'early-health.log').open('xb') as health_log:
        release = subprocess.Popen(config['releaseCommand'], cwd=config['sourceRoot'], env=env,
                                   stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        ready = subprocess.Popen(ready_command, env=env, stdin=subprocess.DEVNULL,
                                 stdout=health_log, stderr=subprocess.STDOUT)
        try:
            while True:
                released = release.poll()
                health_status = ready.poll()
                if released is not None and health_status is None:
                    try:
                        ready.wait(timeout=90)
                        health_status = ready.returncode
                    except subprocess.TimeoutExpired:
                        write_once(root / 'early-recovery.json', dict(held=True, healthWaitTimedOut=True))
                if health_status is not None and not (root / 'early-recovery.json').exists():
                    if ready.returncode == 0:
                        started = time.time()
                        signal = json.loads((root / 'early-health.log').read_text().strip().splitlines()[-1])
                        try:
                            recover_and_continue(config, root)
                            finished = time.time()
                            write_once(root / 'early-recovery.json', dict(startedAt=started, finishedAt=finished,
                                healthPassedAt=signal['healthPassedAt'], withinTwoMinutes=finished - signal['healthPassedAt'] <= 120,
                                beforeReleaseReturned=released is None))
                        except Exception as error:
                            write_once(root / 'early-recovery.json', dict(held=True, reason=str(error)))
                    else:
                        write_once(root / 'early-recovery.json', dict(held=True, healthWaitExit=ready.returncode))
                if released is not None:
                    break
                time.sleep(0.25)
            return release.wait()
        finally:
            # This observer only reads health. Never terminate the release or a dispatch on timeout.
            if ready.poll() is None:
                ready.terminate()
            ready.wait()


def launch(config_path):
    config = json.loads(config_path.read_text())
    root = config_path.parent
    if (root / 'release-intent.json').exists() or (root / 'launch.json').exists():
        raise ReleaseHeld('Existing launch or release intent must be reconciled, never replayed')
    check_stops(Path(config['stopDirectory']), config['automationId'])
    detail = runtime(config, root)._detail(config['threadId'])
    active = [r for r in detail.get('runs', []) if r.get('status') in ACTIVE]
    if len(active) != 1 or active[0]['id'] != config['sourceRunId']:
        raise ReleaseHeld('Release no longer belongs to the captured active run')
    if human_messages(detail) != config['userMessageIds']:
        raise ReleaseHeld('New human instruction before launch')
    label = 'com.t3code.release.' + hashlib.sha256(config['releaseId'].encode()).hexdigest()[:16]
    plist = root / 'supervisor.plist'
    with plist.open('xb') as stream:
        plistlib.dump(dict(Label=label, RunAtLoad=True, KeepAlive=False,
                           ProgramArguments=[sys.executable, str(Path(__file__).resolve()), 'execute', str(config_path)],
                           StandardOutPath=str(root / 'supervisor.log'), StandardErrorPath=str(root / 'supervisor.log'),
                           WorkingDirectory=str(root), ProcessType='Standard',
                           EnvironmentVariables=dict(PATH=os.environ.get('PATH', '/usr/bin:/bin'))), stream)
    write_once(root / 'launch.json', dict(label=label, manifestSha256=hashlib.sha256(config_path.read_bytes()).hexdigest(),
                                          at=time.time(), sourceRunId=config['sourceRunId']))
    subprocess.run(['launchctl', 'bootstrap', 'gui/' + str(os.getuid()), str(plist)], check=True)
    print(json.dumps(dict(launched=True, label=label, result=str(root / 'release-result.json'))))


def execute(config_path):
    if os.getppid() != 1:
        raise ReleaseHeld('Release worker must be launchd-owned outside the T3 process tree')
    root = config_path.parent
    config = json.loads(config_path.read_text())
    launch_receipt = json.loads((root / 'launch.json').read_text())
    if hashlib.sha256(config_path.read_bytes()).hexdigest() != launch_receipt['manifestSha256']:
        raise ReleaseHeld('Prepared release manifest changed')
    with (root / 'supervisor.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        check_stops(Path(config['stopDirectory']), config['automationId'])
        if not (root / 'release-result.json').exists():
            write_once(root / 'release-intent.json', dict(at=time.time(), pid=os.getpid(), parentPid=os.getppid(),
                                                        command=config['releaseCommand']))
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith(('T3CODE_', 'T3_NIGHTLY_', 'VITE_'))
                   and k not in {'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'}}
            env.update(config.get('releaseEnvironment', {}))
            env.setdefault('T3CODE_RELEASE_RECOVERY_MANIFEST', str(config_path))
            release_exit = run_release(config, root, env, config_path)
            with (root / 'verify.log').open('xb') as log:
                verified = subprocess.run(config['verifyCommand'], env=env, stdin=subprocess.DEVNULL,
                                          stdout=log, stderr=subprocess.STDOUT)
            readback = json.loads(Path(config['verifyReceipt']).read_text()) if verified.returncode == 0 else {}
            healthy = verified.returncode == 0 and readback.get('liveHealthy') is True
            target_installed = readback.get('installedCommit') == config['targetInstalledCommit']
            write_once(root / 'release-result.json', dict(at=time.time(), releaseExit=release_exit,
                                                         liveHealthy=healthy, targetInstalled=target_installed,
                                                         readback=readback))
        result = json.loads((root / 'release-result.json').read_text())
        if not result['liveHealthy']:
            raise ReleaseHeld('No verified healthy target or rollback; read existing result')
        recover_and_continue(config, root)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['launch', 'execute', 'capture-host', 'recover-host', 'mark-health', 'wait-health'])
    parser.add_argument('manifest', type=Path)
    args = parser.parse_args()
    try:
        path = args.manifest.resolve()
        actions = {'capture-host': capture_host, 'recover-host': recover_host, 'mark-health': mark_health, 'wait-health': wait_health}
        if args.action in actions:
            actions[args.action](json.loads(path.read_text()), path.parent)
        else:
            (launch if args.action == 'launch' else execute)(path)
    except Exception as error:
        # API transport errors are already redacted; never log credentials or a raw subprocess environment.
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
        sys.exit(1)
