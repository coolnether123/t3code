from contextlib import closing
import importlib.util
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('preflight', Path(__file__).with_name('macos-release-preflight.py'))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


class PreflightTests(unittest.TestCase):
    def test_clone_includes_committed_wal_and_keeps_later_changes_separate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source/userdata'
            source.mkdir(parents=True)
            with closing(sqlite3.connect(source / 'statev2.sqlite')) as writer:
                writer.execute('PRAGMA journal_mode=WAL')
                writer.execute('PRAGMA wal_autocheckpoint=0')
                writer.execute('CREATE TABLE history(id INTEGER PRIMARY KEY)')
                writer.execute('INSERT INTO history VALUES (1)')
                writer.commit()
                writer.execute('INSERT INTO history VALUES (2)')
                storage = preflight.runpy.run_path(str(Path(__file__).with_name('macos-storage.py')))
                clone_files = storage['clone_database_files']
                with patch.dict(clone_files.__globals__, {'clone': shutil.copyfile, 'require_capacity': lambda *_: None}), \
                     patch.object(preflight.runpy, 'run_path', return_value=storage), \
                     patch.object(preflight, 'compact_database', side_effect=AssertionError):
                    preflight.snapshot(source.parent, root / 'copy', apfs_clone=True)
                writer.commit()
            with closing(sqlite3.connect(root / 'copy/userdata/statev2.sqlite')) as copied:
                self.assertEqual(copied.execute('SELECT id FROM history').fetchall(), [(1,)])
                self.assertEqual(copied.execute('PRAGMA integrity_check').fetchone(), ('ok',))

    def test_clone_rejects_a_concurrent_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / 'statev2.sqlite'
            with closing(sqlite3.connect(database)) as writer:
                writer.executescript('PRAGMA journal_mode=WAL; CREATE TABLE history(id);')

                def racing_clone(_source, _target):
                    writer.execute('INSERT INTO history VALUES (1)')
                    writer.commit()

                with patch.object(preflight.runpy, 'run_path', return_value={'clone_database_files': racing_clone}):
                    with self.assertRaisesRegex(RuntimeError, 'committed during the clone'):
                        preflight.clone_database(database, database.with_name('copy.sqlite'))

    def test_compact_snapshot_preserves_history_without_allocating_free_pages(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source/userdata'
            source.mkdir(parents=True)
            database = source / 'statev2.sqlite'
            with closing(sqlite3.connect(database)) as db, db:
                db.executescript('CREATE TABLE history (id INTEGER PRIMARY KEY, payload BLOB); PRAGMA user_version=17;')
                db.executemany('INSERT INTO history VALUES (?, zeroblob(1048576))', [(n,) for n in range(80)])
                db.execute('DELETE FROM history WHERE id<>79')
            before = hashlib.sha256(database.read_bytes()).hexdigest()
            with patch.object(preflight.shutil, 'disk_usage') as usage:
                usage.return_value.free = 20 * 1024**3 + 70 * 1024**2
                size = preflight.snapshot(source.parent, root / 'copy')
            self.assertLess(size, 2 * 1024**2)
            with closing(sqlite3.connect(root / 'copy/userdata/statev2.sqlite')) as db:
                self.assertEqual(db.execute('PRAGMA user_version').fetchone()[0], 17)
                self.assertEqual(db.execute('SELECT id,length(payload) FROM history').fetchall(), [(79,1048576)])
                self.assertEqual(db.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
            self.assertEqual(hashlib.sha256(database.read_bytes()).hexdigest(), before)
            with patch.object(preflight.shutil, 'disk_usage') as usage:
                usage.side_effect = [SimpleNamespace(free=20 * 1024**3 + 70 * 1024**2),
                                     SimpleNamespace(free=20 * 1024**3 + 63 * 1024**2)]
                with self.assertRaisesRegex(RuntimeError, '20 GiB reserve'):
                    preflight.snapshot(source.parent, root / 'reserve-lost')
            self.assertEqual(hashlib.sha256(database.read_bytes()).hexdigest(), before)

    def test_keeps_real_history_but_cannot_replay_copied_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source/userdata'
            source.mkdir(parents=True)
            database = source / 'statev2.sqlite'
            with closing(sqlite3.connect(database)) as db, db:
                db.executescript("""
                    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT, payload_json TEXT);
                    INSERT INTO orchestration_v2_projection_threads VALUES ('real-history', NULL, '{"title":"kept","worktreePath":"/real/worktree"}');
                    CREATE TABLE orchestration_v2_projection_checkpoint_scopes (scope_id TEXT, payload_json TEXT);
                    INSERT INTO orchestration_v2_projection_checkpoint_scopes VALUES ('scope', '{"cwd":"/real/repo"}');
                    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
                    INSERT INTO projection_projects VALUES ('project', '/real/repo');
                    CREATE TABLE scheduled_tasks (id TEXT);
                    INSERT INTO scheduled_tasks VALUES ('must-not-run');
                    CREATE TABLE orchestration_v2_effect_outbox (id TEXT);
                    INSERT INTO orchestration_v2_effect_outbox VALUES ('must-not-replay');
                """)
            (source / 'environment-id').write_text('known-environment')
            (source / 'connection-catalog.json').write_text('do-not-copy')
            (source / 'secrets').mkdir()
            destination = root / 'isolated'
            with patch.object(preflight.shutil, 'disk_usage') as usage:
                usage.return_value.free = 30 * 1024**3
                preflight.snapshot(source.parent, destination)
            with closing(sqlite3.connect(destination / 'userdata/statev2.sqlite')) as db:
                row = db.execute('SELECT thread_id, deleted_at, payload_json FROM orchestration_v2_projection_threads').fetchone()
                self.assertEqual(row[0], 'real-history')
                self.assertIsNotNone(row[1])
                self.assertEqual(json.loads(row[2]), {'title': 'kept', 'worktreePath': None})
                # Startup cleanup on the copy must not reach real repositories' checkpoint refs.
                detached = str(destination / 'detached-workspaces')
                self.assertEqual(db.execute('SELECT workspace_root FROM projection_projects').fetchone()[0], detached + '/project')
                cwd = json.loads(db.execute('SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes').fetchone()[0])['cwd']
                self.assertEqual(cwd, detached)
                self.assertEqual(db.execute('SELECT count(*) FROM scheduled_tasks').fetchone()[0], 0)
                self.assertEqual(db.execute('SELECT count(*) FROM orchestration_v2_effect_outbox').fetchone()[0], 0)
            with closing(sqlite3.connect(database)) as db, db:
                self.assertIsNone(db.execute('SELECT deleted_at FROM orchestration_v2_projection_threads').fetchone()[0])
                self.assertEqual(db.execute('SELECT workspace_root FROM projection_projects').fetchone()[0], '/real/repo')
                self.assertEqual(db.execute('SELECT count(*) FROM scheduled_tasks').fetchone()[0], 1)
            self.assertFalse((destination / 'userdata/connection-catalog.json').exists())
            self.assertFalse((destination / 'userdata/secrets').exists())
            with patch.object(preflight.shutil, 'disk_usage') as usage:
                usage.return_value.free = 19 * 1024**3
                with self.assertRaisesRegex(RuntimeError, '20 GiB reserve'):
                    preflight.snapshot(source.parent, root / 'refused')
            self.assertFalse((root / 'refused/userdata/statev2.sqlite').exists())

    def test_desktop_drops_harness_bootstrap_and_node_mode(self):
        self.assertEqual(preflight.desktop_environment(dict(ELECTRON_RUN_AS_NODE='1', NODE_OPTIONS='bad', T3CODE_BOOTSTRAP_FD='3', T3CODE_PARENT_PID='10', PATH='kept')), {'PATH': 'kept'})


if __name__ == '__main__':
    unittest.main()
