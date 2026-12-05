import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest


class RecoveryAuditTests(unittest.TestCase):
    def test_counts_only_infrastructure_cancellations_and_never_confuses_later_work_with_recovery(self):
        spec = importlib.util.spec_from_file_location('audit', Path(__file__).with_name('macos-recovery-audit.py'))
        audit = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(audit)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'statev2.sqlite'
            with sqlite3.connect(path) as db:
                db.executescript('CREATE TABLE orchestration_events(event_type,command_id,occurred_at,payload_json); CREATE TABLE orchestration_v2_projection_runs(payload_json); CREATE TABLE orchestration_v2_projection_turn_items(payload_json);')
                for name in ('resumed', 'later', 'held', 'user-stopped', 'manual'):
                    run = dict(id=name, threadId=name, ordinal=1, status='cancelled', startedAt='2026-11-08T10:00:00Z', completedAt='2026-11-08T11:00:00Z')
                    db.execute('INSERT INTO orchestration_v2_projection_runs VALUES (?)', (json.dumps(run),))
                    command = 'command:runtime-reconcile:shutdown:test' if name != 'manual' else 'command:user-stop'
                    for _ in range(2):
                        db.execute('INSERT INTO orchestration_events VALUES (?,?,?,?)', ('run.updated', command, run['completedAt'], json.dumps(run)))
                for name in ('resumed', 'later'):
                    run = dict(id=name+'-next', threadId=name, ordinal=2, status='completed')
                    if name == 'resumed':
                        run['restartContinuationOfRunId'] = name
                    db.execute('INSERT INTO orchestration_v2_projection_runs VALUES (?)', (json.dumps(run),))
                db.execute('INSERT INTO orchestration_v2_projection_turn_items VALUES (?)', (json.dumps(dict(type='run_interrupt_request', runId='user-stopped')),))
            before = path.read_bytes()
            result = audit.audit(path, '2026-11-08T00:00:00Z', '2026-11-09T00:00:00Z')
            self.assertEqual(result['infrastructureCancellations'], 4)
            self.assertEqual(result['cancelledRunHours'], 4.0)
            self.assertEqual(result['classificationCounts'], dict(linked_restart=1, later_run_unattributed=1, no_later_run=1, explicit_stop=1))
            self.assertEqual(result['continuationStatusCounts'], {'completed': 1})
            self.assertEqual(result['unresolvedRunIds'], ['held'])
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(audit.audit(path, '2026-11-09T00:00:00Z', '2026-11-10T00:00:00Z')['infrastructureCancellations'], 0)


if __name__ == '__main__':
    unittest.main()
