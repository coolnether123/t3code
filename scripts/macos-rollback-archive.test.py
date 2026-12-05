import contextlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('archive', Path(__file__).with_name('macos-rollback-archive.py'))
archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive)


class ArchiveBoundaryTests(unittest.TestCase):
    def test_release_archive_never_prunes_other_receipts(self):
        with tempfile.TemporaryDirectory(prefix='t3-archive-boundary-') as directory:
            root = Path(directory)
            older = root / 'older-payload'
            older.write_bytes(b'preserve the original')
            target = root / 'verified-target'
            with patch.object(archive, '_archive', return_value=target) as save, \
                    patch.object(archive, 'retention_lock', return_value=contextlib.nullcontext()) as lock, \
                    patch.object(archive, '_prune', side_effect=AssertionError('release must not permanently prune')):
                self.assertEqual(archive.archive(root / 'source', 'elora', '20261108-120000-1', archive_root=root), target)
            save.assert_called_once()
            lock.assert_called_once_with(root)
            self.assertEqual(older.read_bytes(), b'preserve the original')

    def test_archive_failure_stays_failed_without_cleanup(self):
        with patch.object(archive, '_archive', side_effect=RuntimeError('incomplete archive')), \
                patch.object(archive, 'retention_lock', return_value=contextlib.nullcontext()), \
                patch.object(archive, '_prune') as prune:
            with self.assertRaisesRegex(RuntimeError, 'incomplete archive'):
                archive.archive(Path('/synthetic/source'), 'millie', '20261108120000000-123456abcdef')
            prune.assert_not_called()


if __name__ == '__main__':
    unittest.main()
