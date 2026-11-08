import importlib.util
from pathlib import Path
import tempfile
import unittest
import json
import sqlite3
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location('supervisor', Path(__file__).with_name('macos-release-supervisor.py'))
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


class ContinuationTests(unittest.TestCase):
    def test_quick_release_still_recovers_before_slow_final_verification(self):
        release = Mock(returncode=0)
        release.poll.return_value = 0
        release.wait.return_value = 0
        ready = Mock(returncode=0)
        ready.poll.side_effect = [None, 0]
        ready.wait.return_value = 0
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = dict(sourceRoot=directory, releaseCommand=['release'], healthReadyCommand=['wait-health'])
            def spawn(command, **_):
                if command == ['wait-health']:
                    (root / 'early-health.log').write_text(json.dumps(dict(healthPassedAt=1000)))
                    return ready
                return release
            with unittest.mock.patch.object(supervisor.subprocess, 'Popen', side_effect=spawn), \
                    unittest.mock.patch.object(supervisor, 'recover_and_continue') as recover, \
                    unittest.mock.patch.object(supervisor.time, 'time', side_effect=[1001, 1002]):
                self.assertEqual(supervisor.run_release(config, root, {}, root / 'manifest.json'), 0)
                recover.assert_called_once()
            self.assertTrue(json.loads((root / 'early-recovery.json').read_text())['withinTwoMinutes'])
            self.assertFalse((root / 'release-result.json').exists())

    def test_health_signal_is_release_bound_write_once_and_requires_fresh_authenticated_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = dict(releaseId='release', stopDirectory=directory, automationId='test')
            supervisor.write_once(root / 'host-running-before.json', dict(releaseId='release', environmentId='env'))
            supervisor.mark_health(config, root)
            first = (root / 'health-ready.json').read_bytes()
            supervisor.mark_health(config, root)
            self.assertEqual(first, (root / 'health-ready.json').read_bytes())
            (root / 'environment-id').write_text('env')
            rt = Mock(state_dir=root, auth_cleanup_failed=False)
            rt._request.return_value = dict(authenticated=True)
            with unittest.mock.patch.object(supervisor, 'runtime', return_value=rt):
                supervisor.wait_health(config, root)
                rt._request.return_value = dict(authenticated=False)
                with self.assertRaises(supervisor.ReleaseHeld):
                    supervisor.wait_health(config, root)
                rt._request.return_value = dict(authenticated=True)
                with self.assertRaises(supervisor.ReleaseHeld):
                    supervisor.wait_health(dict(config, releaseId='other'), root)
            rt._dispatch_once.assert_not_called()

    def test_health_continuation_does_not_wait_for_slow_archive_or_final_verification(self):
        events = []
        release = Mock()
        release.poll.side_effect = [None, 0]
        release.wait.return_value = 0
        ready = Mock()
        ready.poll.return_value = 0
        ready.returncode = 0
        ready.wait.return_value = 0
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = dict(sourceRoot=directory, releaseCommand=['release'],
                          healthReadyCommand=['wait-health'])
            def recover(*_):
                events.append('continue')
                self.assertFalse((root / 'release-result.json').exists())
            def spawn(command, **_):
                events.append(command[0])
                if command == ['wait-health']:
                    (root / 'early-health.log').write_text(json.dumps(dict(healthPassedAt=1000)))
                return release if command == ['release'] else ready
            with unittest.mock.patch.object(supervisor.subprocess, 'Popen', side_effect=spawn), \
                    unittest.mock.patch.object(supervisor, 'recover_and_continue', side_effect=recover), \
                    unittest.mock.patch.object(supervisor.time, 'sleep'), \
                    unittest.mock.patch.object(supervisor.time, 'time', side_effect=[1001, 1002]):
                self.assertEqual(supervisor.run_release(config, root, {}, root / 'manifest.json'), 0)
            self.assertEqual(events, ['release', 'wait-health', 'continue'])
            self.assertTrue(json.loads((root / 'early-recovery.json').read_text())['beforeReleaseReturned'])
            self.assertTrue(json.loads((root / 'early-recovery.json').read_text())['withinTwoMinutes'])

    def detail(self, status='completed'):
        return dict(thread=dict(id='thread', projectId='project'),
                    messages=[dict(id='human', role='user', createdBy='user')],
                    runs=[dict(id='source', ordinal=1, status=status)],
                    runtimeRequests=[], turnItems=[], providerThreads=[], providerTurns=[])

    def test_completed_switch_can_continue_without_manual_interrupted_run_contract(self):
        config = dict(threadId='thread', projectId='project', sourceRunId='source', userMessageIds=['human'],
                      releaseId='release', continuationText='Continue from checkpoint.')
        for status in ('completed', 'interrupted', 'cancelled'):
            with self.subTest(status=status):
                command = supervisor.continuation(config, self.detail(status))
                self.assertEqual(command['threadId'], 'thread')
                self.assertEqual(command['createdBy'], 'system')
                self.assertNotIn('manualContinuationOfRunId', command)
                self.assertEqual(command, supervisor.continuation(config, self.detail(status)))
        for change in ('new-human', 'agent-attributed-message', 'stop', 'paused', 'settled', 'pending', 'new-run', 'background'):
            detail = self.detail()
            if change == 'new-human':
                detail['messages'].append(dict(id='new', role='user', createdBy='user'))
            elif change == 'agent-attributed-message':
                detail['messages'].append(dict(id='new', role='user', createdBy='agent'))
            elif change == 'stop':
                detail['turnItems'].append(dict(type='run_interrupt_request', runId='source'))
            elif change == 'paused':
                detail['thread']['paused'] = True
            elif change == 'settled':
                detail['thread']['settledOverride'] = 'settled'
            elif change == 'pending':
                detail['runtimeRequests'].append(dict(status='pending'))
            elif change == 'new-run':
                detail['runs'].append(dict(id='other', ordinal=2, status='completed'))
            else:
                detail['providerThreads'].append(dict(pendingBackgroundTasks=True))
            with self.subTest(change=change), self.assertRaises(supervisor.ReleaseHeld):
                supervisor.continuation(config, detail)
        with self.assertRaises(supervisor.ReleaseHeld):
            supervisor.continuation(config, self.detail('running'))

    def test_existing_intent_is_never_reexecuted_and_stop_symlinks_count(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            supervisor.write_once(root / 'intent.json', dict(started=True))
            with self.assertRaises(FileExistsError):
                supervisor.write_once(root / 'intent.json', dict(started=True))
            (root / 'STOP-ALL').symlink_to(root / 'absent')
            with self.assertRaises(supervisor.ReleaseHeld):
                supervisor.check_stops(root, 'TREL6')

    def test_release_recovers_other_lanes_once_but_never_human_or_changed_threads(self):
        config = dict(threadId='owner', releaseId='release', automationId='test')
        captured = dict(capturedAt='2026-11-08T12:00:00+00:00', runs=[])
        details = {}
        for name in ('lane', 'human', 'new-run', 'new-human', 'agent-attributed-message', 'stop', 'archive', 'settled', 'completed'):
            detail = self.detail('cancelled')
            detail['thread'].update(id=name, createdBy='agent', creationSource='server', tags=['otis-infrastructure'])
            detail['runs'][0]['completedAt'] = '2026-11-08T12:01:00+00:00'
            captured['runs'].append(dict(threadId=name, projectId='project', runId='source',
                                         lane=name != 'human', title=name, owner='agent', userMessageIds=['human']))
            if name == 'human':
                detail['thread']['createdBy'] = 'user'
            elif name == 'new-run':
                detail['runs'].append(dict(id='newer', ordinal=2, status='completed'))
            elif name == 'new-human':
                detail['messages'].append(dict(id='new', role='user', createdBy='user', createdAt='2026-11-08T12:02:00+00:00'))
            elif name == 'agent-attributed-message':
                detail['messages'].append(dict(id='new', role='user', createdBy='agent', createdAt='2026-11-08T12:02:00+00:00'))
            elif name == 'stop':
                detail['turnItems'].append(dict(type='run_interrupt_request', runId='source'))
            elif name == 'archive':
                detail['thread']['archivedAt'] = '2026-11-08T12:02:00+00:00'
            elif name == 'settled':
                detail['thread']['settledOverride'] = 'settled'
            elif name == 'completed':
                detail['runs'][0]['status'] = 'completed'
            details[name] = detail
        rt = Mock()
        rt._detail.side_effect = lambda thread: details[thread]
        rt._dispatch_once.return_value = dict(status='acknowledged')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first = supervisor.recover_running(config, captured, rt, root)
            self.assertEqual([r['threadId'] for r in first if r['status'] == 'acknowledged'], ['lane'])
            self.assertEqual(rt._dispatch_once.call_count, 1)
            command = rt._dispatch_once.call_args.args[0]
            self.assertIn('cancelled by a T3 release, not by a decision', command['text'])
            self.assertEqual(command['threadId'], 'lane')
            supervisor.recover_running(config, captured, rt, root)
            self.assertEqual(rt._dispatch_once.call_count, 1)

    def test_lane_identity_requires_agent_launcher_provenance_not_title(self):
        thread = dict(createdBy='agent', creationSource='server', tags=[])
        self.assertFalse(supervisor.is_lane(thread, 'ordinary business task'))
        self.assertTrue(supervisor.is_lane(thread, 'Read /private/wanda-lanes-20261104/LANE-GCL.md first.'))
        thread.update(createdBy='user', tags=['otis-infrastructure'])
        self.assertFalse(supervisor.is_lane(thread, 'LANE-GCL.md'))

    def test_pre_switch_inventory_records_all_running_runs_including_non_lanes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'environment-id').write_text('environment')
            with sqlite3.connect(root / 'statev2.sqlite') as db:
                db.executescript('CREATE TABLE orchestration_v2_projection_threads(payload_json); CREATE TABLE orchestration_v2_projection_runs(payload_json); CREATE TABLE orchestration_v2_projection_messages(thread_id, role, created_at, message_id, payload_json);')
                for name, owner in (('lane', 'agent'), ('human', 'user')):
                    thread = dict(id=name, projectId='project', title=name, createdBy=owner, creationSource='server', tags=['otis-infrastructure'])
                    db.execute('INSERT INTO orchestration_v2_projection_threads VALUES (?)', (json.dumps(thread),))
                    db.execute('INSERT INTO orchestration_v2_projection_runs VALUES (?)', (json.dumps(dict(id=name + '-run', threadId=name, status='running', providerInstanceId='account')),))
                db.execute('INSERT INTO orchestration_v2_projection_runs VALUES (?)', (json.dumps(dict(id='old-run', threadId='lane', status='completed')),))
                db.execute('INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,?,?)', ('lane', 'user', '2026-11-08', 'steering', json.dumps(dict(id='steering', role='user', createdBy='agent'))))
            rt = Mock(state_dir=root)
            with unittest.mock.patch.object(supervisor, 'runtime', return_value=rt):
                supervisor.capture_host(dict(releaseId='release', stopDirectory=str(root), automationId='test'), root)
            captured = json.loads((root / 'host-running-before.json').read_text())
            self.assertEqual([(r['threadId'], r['runId'], r['title'], r['lane']) for r in captured['runs']], [('lane', 'lane-run', 'lane', True), ('human', 'human-run', 'human', False)])
            self.assertEqual(captured['runs'][0]['owner']['providerInstanceId'], 'account')
            self.assertEqual(captured['runs'][0]['userMessageIds'], ['steering'])


if __name__ == '__main__':
    unittest.main()
