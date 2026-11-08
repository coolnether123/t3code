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
