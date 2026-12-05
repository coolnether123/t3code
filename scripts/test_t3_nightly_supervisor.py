#!/usr/bin/env python3
import contextlib
import importlib.util
import json
import os
import signal
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("supervisor", Path(__file__).with_name("t3-nightly-macos-lock.py"))
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


class SupervisorTests(unittest.TestCase):
    def test_already_installed_and_late_crash_reconciliation(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            prior, current = root / "prior", root / "current"
            prior.mkdir()
            current.mkdir()
            receipt = dict(result="landed", commit="c" * 40, action="already-installed",
                           landedAt="2026-11-20T08:30:00Z")
            supervisor.finish(current, receipt)
            line = (root / "last-status.txt").read_text()
            self.assertIn("was already installed at 2026-11-20T08:30:00Z", line)
            supervisor.finish(prior, dict(result="failed", reason="host restarted",
                                          startedAt="2000-01-01T00:00:00Z"), recovered=True)
            self.assertEqual((root / "last-status.txt").read_text(), line)
            self.assertEqual(json.loads((prior / "result.json").read_text())["result"], "failed")

    def test_only_owner_holds_lock_across_exec(self):
        with tempfile.TemporaryDirectory() as folder:
            descriptor = supervisor.acquire(folder)
            try:
                self.assertFalse(os.get_inheritable(descriptor))
                with self.assertRaises(BlockingIOError):
                    supervisor.acquire(folder)
                probe = subprocess.run([sys.executable, "-c", "import os,sys; os.fstat(int(sys.argv[1]))",
                                        str(descriptor)], close_fds=False, capture_output=True)
                self.assertNotEqual(probe.returncode, 0)
            finally:
                os.close(descriptor)
            os.close(supervisor.acquire(folder))

    def test_missing_config_has_one_failed_receipt_and_plain_line(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            receipt = supervisor.nightly(root / "missing.json", root / "runs", root, "truth", "0" * 40)
            self.assertEqual(receipt["result"], "failed")
            self.assertIn("missing.json", receipt["reason"])
            self.assertNotIn("lock", receipt["reason"])
            self.assert_receipt(root / "runs", receipt)

    def assert_receipt(self, root, receipt):
        records = list(root.glob("run-*/result.json"))
        self.assertEqual(len(records), 1)
        self.assertEqual(json.loads(records[0].read_text()), receipt)
        lines = (root / "last-status.txt").read_text().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn(receipt["result"], lines[0])

    @contextlib.contextmanager
    def checkout(self, entrypoint):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            repo = root / "source"
            subprocess.run(["git", "init", "-q", "-b", "truth", str(repo)], check=True)
            scripts = repo / "scripts"
            scripts.mkdir()
            entry = scripts / "t3-nightly-sync.mjs"
            entry.write_text(entrypoint)
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "-c", "user.name=test", "-c", "user.email=test@example.com",
                            "-c", "commit.gpgsign=false", "commit", "-qm", "base"], check=True)
            sha = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()
            entry.write_text("live checkout has a pending merge")
            (repo / "node_modules").mkdir()
            runs = root / "runs"
            config = root / "nightly.json"
            config.write_text(json.dumps(dict(node=sys.executable, repository=str(repo), branch="truth", artifactRoot=str(runs))))
            config.chmod(0o600)
            yield config, runs, repo, sha

    def test_pinned_worktree_and_controller_cleanup_even_on_failure(self):
        with self.checkout("""import json, os
from pathlib import Path
run = os.environ['T3_NIGHTLY_RUN_ID']
tree = Path(os.environ['T3_NIGHTLY_WORKTREE'])
assert tree == Path.cwd()
assert not (tree / 'node_modules').exists()
assert (tree / 'scripts/t3-nightly-sync.mjs').read_text() == Path(__file__).read_text()
(tree / 'scripts/t3-nightly-sync.mjs').write_text('modified during merge')
assert Path(__file__).read_text() != 'modified during merge'
for name in ('artifact', 'candidate', 'activation', 'unpacked'):
    (tree.parent / name).mkdir()
(tree.parent / 'quiet-baseline.json').write_text('{}')
(tree / 'node_modules').mkdir()
raise SystemExit(17)
""") as (config, runs, repo, sha):
            git_dir = repo / ".git"
            config.write_text(json.dumps(dict(json.loads(config.read_text()), deployTarget="elora", repository=str(git_dir))))
            stages = []
            monitor = supervisor.monitor
            def observed(worker, directory):
                owner = json.loads((directory / "supervisor.json").read_text())
                self.assertEqual(owner["group"], worker.pid)
                stages.append(owner["stage"])
                return monitor(worker, directory)
            with patch.object(supervisor, "monitor", side_effect=observed):
                receipt = supervisor.nightly(config, runs, git_dir, "truth", sha)
            self.assertIn("git worktree add", stages)
            self.assertIn("git worktree remove", stages)
            self.assertIn("remove nightly build files", stages)
            folder = Path(receipt["directory"])
            for name in ("artifact", "candidate", "activation", "unpacked"):
                self.assertFalse((folder / name).exists())
            self.assertTrue((folder / "quiet-baseline.json").exists())
            self.assertEqual(receipt["result"], "failed")
            self.assertIn("17", receipt["reason"])
            self.assert_receipt(runs, receipt)
            self.assertEqual((repo / "scripts/t3-nightly-sync.mjs").read_text(), "live checkout has a pending merge")
            registered = subprocess.check_output(["git", "-C", str(repo), "worktree", "list", "--porcelain"], text=True)
            self.assertEqual(registered.count("worktree "), 1)
            self.assertFalse(list(runs.glob("run-*/control-source")))
            self.assertFalse(list(runs.glob("run-*/worktree*")))

    def test_interruption_inside_checkout_hook(self):
        with self.checkout("raise SystemExit(99)") as (config, runs, repo, sha):
            ready = config.parent / "ready"
            os.mkfifo(ready)
            hooks = config.parent / "hooks"
            hooks.mkdir()
            hook = hooks / "post-checkout"
            hook.write_text(f"""#!{sys.executable}
import json, os, signal
from pathlib import Path
owner = json.loads((Path.cwd().parent / "supervisor.json").read_text())
with Path({str(ready)!r}).open("w") as pipe:
    print(json.dumps([os.getpgrp(), owner.get("group")]), file=pipe)
if owner.get("group") == os.getpgrp():
    signal.pause()
""")
            hook.chmod(0o700)
            subprocess.run(["git", "-C", str(repo), "config", "core.hooksPath", str(hooks)], check=True)
            worker = subprocess.Popen([sys.executable, supervisor.__file__, str(config), str(runs),
                                       str(repo), "truth", sha], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            with ready.open() as pipe:
                group, captured = json.load(pipe)
            if group != captured:
                worker.communicate()
                self.fail("the checkout hook ran outside the recorded nightly group")
            worker.kill()
            _, errors = worker.communicate()
            self.assertEqual(errors, b"")
            self.assertEqual(supervisor.group_usage(group), ())
            receipt = json.loads(next(runs.glob("run-*/result.json")).read_text())
            self.assertEqual(receipt["result"], "failed")
            registered = subprocess.check_output(["git", "-C", str(repo), "worktree", "list", "--porcelain"], text=True)
            self.assertEqual(registered.count("worktree "), 1)
            self.assertFalse(list(runs.glob("run-*/worktree*")))

    def test_interrupted_partial_registration_is_cleaned_by_exact_owner(self):
        with self.checkout("") as (_, runs, repo, _):
            run_id = "681a3e78-982f-4c69-b38b-10c8370865ab"
            folder = runs / ("run-" + run_id)
            folder.mkdir(parents=True)
            owner = dict(runId=run_id, repository=str(repo), startedAt=supervisor.now(),
                         commonDirectory=str(repo / ".git"), cleanBuild=False)
            (folder / "OWNER").write_text(run_id)
            (folder / "supervisor.json").write_text(json.dumps(owner))
            tree = folder / ("worktree-" + run_id)
            tree.mkdir()
            slots = repo / ".git/worktrees"
            partial = slots / tree.name
            partial.mkdir(parents=True)
            (partial / "locked").write_text("initializing")
            neighbor = slots / "unrelated"
            neighbor.mkdir()
            prepared = folder / "artifact"
            prepared.mkdir()

            supervisor.recover(folder, repo)

            self.assertFalse(partial.exists())
            self.assertFalse(tree.exists())
            self.assertTrue(neighbor.is_dir())
            self.assertTrue(prepared.is_dir())
            self.assertEqual(json.loads((folder / "result.json").read_text())["result"], "failed")

    def test_stalled_checkout_hook_cannot_hold_next_run(self):
        with self.checkout("") as (config, runs, repo, sha):
            ready = config.parent / "ready"
            os.mkfifo(ready)
            hooks = config.parent / "hooks"
            hooks.mkdir()
            hook = hooks / "post-checkout"
            hook.write_text(f"""#!{sys.executable}
import os, signal
from pathlib import Path
with Path({str(ready)!r}).open("w") as pipe:
    print(os.getpgrp(), file=pipe)
signal.pause()
""")
            hook.chmod(0o700)
            subprocess.run(["git", "-C", str(repo), "config", "core.hooksPath", str(hooks)], check=True)
            monitor = supervisor.monitor

            def observe(worker, directory):
                if json.loads((directory / "supervisor.json").read_text())["stage"] != "git worktree add":
                    return monitor(worker, directory)
                with ready.open() as pipe:
                    self.assertEqual(int(pipe.read()), worker.pid)
                return monitor(worker, directory, sample=0.01)

            with patch.object(supervisor, "monitor", side_effect=observe):
                receipt = supervisor.nightly(config, runs, repo, "truth", sha)

            self.assertEqual(receipt["result"], "failed")
            self.assertIn("git worktree add made no progress", receipt["reason"])
            self.assertFalse(list(runs.glob("run-*/worktree*")))
            os.close(supervisor.acquire(runs))

    def test_killed_supervisor_reaps_its_worker_and_writes_receipt(self):
        entry = """import json, os, signal, sys
from pathlib import Path
root = Path(sys.argv[1]).parent
run = os.environ['T3_NIGHTLY_RUN_ID']
folder = Path(os.environ['T3_NIGHTLY_WORKTREE']).parent
(folder / 'journal.json').write_text(json.dumps(dict(runId=run, swaps={'elora': {'phase': 'attempting'}})))
with (root / 'ready').open('w') as stream:
    print(os.getpid(), file=stream)
signal.pause()
"""
        with self.checkout(entry) as (config, runs, repo, sha):
            ready = config.parent / "ready"
            os.mkfifo(ready)
            worker = subprocess.Popen([sys.executable, supervisor.__file__, str(config), str(runs),
                                       str(repo), "truth", sha], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            with ready.open() as pipe:
                group = int(pipe.readline())
            worker.send_signal(signal.SIGKILL)
            # The crash watcher holds these pipes until it has written its terminal receipt.
            output, errors = worker.communicate()
            self.assertEqual(worker.returncode, -signal.SIGKILL)
            self.assertEqual(errors, b"", errors)
            self.assertEqual(output, b"")
            self.assertEqual(supervisor.group_usage(group), ())
            receipt = json.loads(next(runs.glob("run-*/result.json")).read_text())
            self.assertEqual(receipt["result"], "failed")
            self.assertEqual(receipt["swaps"], {"elora": {"phase": "attempting"}})
            self.assert_receipt(runs, receipt)
            self.assertFalse(list(runs.glob("run-*/worktree*")))
            os.close(supervisor.acquire(runs))

    def test_loaded_plist_reports_absent_branch_and_uses_committed_wrapper(self):
        entry = """import json, os, sys
from pathlib import Path
folder = Path(os.environ["T3_NIGHTLY_WORKTREE"]).parent
(folder / "journal.json").write_text(json.dumps(dict(runId=os.environ["T3_NIGHTLY_RUN_ID"], result="held",
    finishedAt="2026-11-22T03:00:00Z", reason="active work")))
"""
        module = Path(supervisor.__file__).with_name("register-t3-nightly-macos.mjs").as_uri()
        js = ("import {nightlyPlist} from " + json.dumps(module) + ";"
              "process.stdout.write(nightlyPlist(JSON.parse(process.argv[1]),process.argv[2]));")
        with self.checkout(entry) as (config, runs, repo, _):
            runs.mkdir(mode=0o700)
            values = json.loads(config.read_text())
            values["vp"] = "/fixture/vp"

            def launch(branch):
                xml = subprocess.check_output(["node", "--input-type=module", "-e", js,
                                               json.dumps(dict(values, branch=branch)), str(config)])
                job = plistlib.loads(xml)
                self.assertEqual(job["ProcessType"], "Background")
                return subprocess.run(job["ProgramArguments"], capture_output=True)

            failed = launch("missing-branch")
            self.assertEqual(failed.returncode, 1, failed.stderr)
            receipt = json.loads(next(runs.glob("run-*/result.json")).read_text())
            self.assertIn("cannot load the nightly", receipt["reason"])
            self.assert_receipt(runs, receipt)

            wrapper = repo / "scripts/t3-nightly-macos-lock.py"
            wrapper.write_bytes(Path(supervisor.__file__).read_bytes())
            subprocess.run(["git", "-C", str(repo), "add", str(wrapper)], check=True)
            subprocess.run(["git", "-C", str(repo), "-c", "user.name=test", "-c", "user.email=test@example.com",
                            "-c", "commit.gpgsign=false", "commit", "-qm", "wrapper"], check=True)
            wrapper.write_text("raise RuntimeError('wrong mutable wrapper')")
            held = launch("truth")
            self.assertEqual(held.returncode, 0, held.stderr)
            self.assertEqual(len(list(runs.glob("run-*/result.json"))), 2)
            self.assertIn("T3 nightly held. active work", (runs / "last-status.txt").read_text())
            self.assertFalse(list(runs.glob("run-*/worktree*")))

    def test_no_elapsed_deadline_and_no_progress_cancels_only_owned_group(self):
        class Worker:
            pid = 123
            def __init__(self):
                self.ticks = 0
            def poll(self):
                return 143 if self.ticks > 8 else None
            def wait(self, timeout=None):
                self.ticks += 1
                if self.poll() is None:
                    raise subprocess.TimeoutExpired("worker", timeout)
                return self.poll()
        worker = Worker()
        snapshots = [(str(tick),) for tick in range(7)] + [("6",)] * 3
        with tempfile.TemporaryDirectory() as folder, patch.object(supervisor, "progress", side_effect=snapshots), patch.object(supervisor, "signal_group") as signal_group:
            with self.assertRaisesRegex(RuntimeError, "no progress"):
                supervisor.monitor(worker, Path(folder), sample=0)
            self.assertGreaterEqual(worker.ticks, 7)
            self.assertEqual(signal_group.call_args_list[0].args[0], worker.pid)


if __name__ == "__main__":
    unittest.main()
