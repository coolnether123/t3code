import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import {
  applyStoragePlan,
  deployStoragePlan,
  measure,
  nightlyStoragePlan,
} from "./t3-storage-policy.mjs";
import { cleanWorktrees, inspectWorktrees } from "./t3-worktree-upkeep.mjs";
import { footprint, storageTable } from "./t3-storage-report.mjs";

function space(t) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-storage-fixture-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  return root;
}

function json(file, value) {
  NodeFS.writeFileSync(file, JSON.stringify(value));
}

NodeTest.test(
  "deploy retention protects the running release, rollback pair, live data and unknown files",
  (t) => {
    const root = space(t);
    const releaseRoot = NodePath.join(root, "releases");
    const backupRoot = NodePath.join(root, "backups");
    const baseDir = NodePath.join(root, "live");
    const legacyRoot = NodePath.join(root, "old-backups");
    const config = { releaseRoot, baseDir, backupRoot: legacyRoot };
    for (const directory of [releaseRoot, backupRoot, baseDir, legacyRoot])
      NodeFS.mkdirSync(directory);
    const live = NodePath.join(baseDir, "statev2.sqlite");
    NodeFS.writeFileSync(live, "synthetic live state");
    const release = (letter) => {
      const commit = letter.repeat(40);
      const directory = NodePath.join(releaseRoot, commit);
      NodeFS.mkdirSync(directory);
      json(NodePath.join(directory, "release.json"), { commit });
      return directory;
    };
    const [current, previous, older, prepared] = ["a", "b", "c", "d"].map(release);
    const id = (n) => `12345678-1234-4321-8765-00000000000${n}`;
    const snapshot = (kind, n) => {
      const directory = `${kind}-2026-12-01T133337001Z-${id(n)}`;
      const target = NodePath.join(backupRoot, directory);
      NodeFS.mkdirSync(target);
      json(NodePath.join(target, "snapshot.json"), {
        directory,
        source: baseDir,
        offline: true,
        database: "statev2.sqlite",
      });
      return target;
    };
    const backup = snapshot("rollback", 1);
    const obsolete = snapshot("rollback", 2);
    const rehearsal = snapshot("rehearsal", 1);
    const unknown = snapshot("rollback", 4);
    const last = {
      id: id(1),
      result: "healthy",
      candidate: current,
      previous,
      backup,
      finishedAt: "2026-12-02T00:00:00Z",
    };
    const old = {
      id: id(2),
      result: "healthy",
      candidate: previous,
      previous: older,
      backup: obsolete,
      finishedAt: "2026-12-01T00:00:00Z",
    };
    const legacy = (n, previousRelease) => {
      const folder = NodePath.join(legacyRoot, id(n));
      NodeFS.mkdirSync(folder);
      json(NodePath.join(folder, "snapshot.json"), { id: id(n), source: baseDir, offline: true });
      json(NodePath.join(releaseRoot, `receipt-${id(n)}.json`), {
        id: id(n),
        result: "healthy",
        candidate: previous,
        previous: previousRelease,
        finishedAt: "2026-12-01T00:00:00Z",
      });
      return folder;
    };
    const fullUserdataBackup = legacy(3, older);
    const rollbackReleaseLegacy = legacy(5, previous);
    const stateFile = NodePath.join(releaseRoot, "state.json");
    const state = { current, good: [current, previous], pending: null };
    json(stateFile, state);
    json(NodePath.join(releaseRoot, "last-deploy.json"), last);
    for (const receipt of [last, old])
      json(NodePath.join(releaseRoot, `receipt-${receipt.id}.json`), receipt);
    const building = (letter) => {
      const directory = NodePath.join(
        releaseRoot,
        `.building-${letter.repeat(40)}-${letter.repeat(32)}`,
      );
      NodeFS.mkdirSync(directory);
      return directory;
    };
    const failed = building("e");
    const inFlight = building("f");
    NodeFS.writeFileSync(NodePath.join(failed, ".t3-build-failed"), "");
    NodeFS.symlinkSync(baseDir, NodePath.join(older, "outside"), "junction");
    NodeFS.symlinkSync(baseDir, NodePath.join(releaseRoot, "e".repeat(40)), "junction");

    NodeAssert.equal(measure(older).linksSkipped, 1);
    NodeAssert.equal(measure(NodePath.join(older, "outside", "statev2.sqlite")).present, false);
    json(stateFile, { ...state, pending: { backup: obsolete } });
    NodeAssert.deepEqual(deployStoragePlan(config, backupRoot), []);
    json(stateFile, state);
    const manifest = NodePath.join(obsolete, "snapshot.json");
    const expectedManifest = NodeFS.readFileSync(manifest);
    json(manifest, { offline: true, source: current });
    NodeAssert.equal(
      deployStoragePlan(config, backupRoot).some((item) => item.path === obsolete),
      false,
    );
    NodeFS.writeFileSync(manifest, expectedManifest);

    const plan = deployStoragePlan(config, backupRoot);
    NodeAssert.deepEqual(
      new Set(plan.map((item) => item.path)),
      new Set([older, obsolete, rehearsal, failed]),
    );
    const log = NodePath.join(root, "removed.jsonl");
    const result = applyStoragePlan(plan, log);
    NodeAssert.deepEqual(result.skipped, []);
    NodeAssert.equal(result.removed.length, 4);
    NodeAssert.equal(NodeFS.readFileSync(log, "utf8").trim().split("\n").length, 4);
    for (const target of [
      current,
      previous,
      backup,
      prepared,
      inFlight,
      unknown,
      fullUserdataBackup,
      rollbackReleaseLegacy,
    ])
      NodeAssert.ok(NodeFS.existsSync(target));
    NodeAssert.equal(NodeFS.readFileSync(live, "utf8"), "synthetic live state");
    NodeAssert.deepEqual(deployStoragePlan(config, backupRoot), []);
  },
);

NodeTest.test(
  "nightly upkeep keeps receipts, failed checks and the newest passing run's logs",
  (t) => {
    const root = space(t);
    function createRun(day, result, exit) {
      const name = `2026-12-0${day}`;
      const run = NodePath.join(root, `nightly-${name}-12345678-1234-4321-8765-000000000001`);
      const candidate = NodePath.join(run, "candidate");
      NodeFS.mkdirSync(candidate, { recursive: true });
      json(NodePath.join(run, "result.json"), {
        artifact: run,
        finishedAt: `${name}T00:00:00Z`,
        result,
      });
      json(NodePath.join(candidate, "checks.json"), [{ exit, classified: true }]);
      NodeFS.writeFileSync(NodePath.join(candidate, "tests-0.json"), "raw output");
      NodeFS.writeFileSync(NodePath.join(candidate, "unknown.log"), "unknown output");
      return run;
    }
    const old = createRun(1, "deployed", 0);
    const newer = createRun(2, "published", 0);
    const failed = createRun(3, "deployed", 1);
    NodeAssert.deepEqual(nightlyStoragePlan(root, newer), []);
    const raw = (run) => NodePath.join(run, "candidate", "tests-0.json");
    const result = applyStoragePlan(nightlyStoragePlan(root), NodePath.join(root, "removed.jsonl"));
    NodeAssert.deepEqual(
      result.removed.map((row) => row.path),
      [raw(old)],
    );
    for (const run of [old, newer, failed]) {
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(run, "result.json")));
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(run, "candidate", "checks.json")));
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(run, "candidate", "unknown.log")));
    }
    for (const run of [newer, failed]) NodeAssert.ok(NodeFS.existsSync(raw(run)));
  },
);

NodeTest.test("inventory discovers configured write roots and skips junction targets", (t) => {
  const root = space(t);
  const store = NodePath.join(root, "new-writer");
  NodeFS.mkdirSync(store);
  NodeFS.writeFileSync(NodePath.join(store, "cache"), "local");
  const outside = NodePath.join(root, "other");
  NodeFS.mkdirSync(outside);
  NodeFS.writeFileSync(NodePath.join(outside, "keep"), "must stay outside the inventory");
  NodeFS.symlinkSync(outside, NodePath.join(store, "link"), "junction");
  const config = NodePath.join(root, "config.json");
  json(config, { newWriterRoot: store });
  const report = footprint([config]);
  NodeAssert.deepEqual(report.removals, []);
  NodeAssert.equal(report.places.length, 1);
  NodeAssert.equal(report.places[0].bytes, 5);
  NodeAssert.equal(report.places[0].files, 1);
  NodeAssert.equal(report.places[0].linksSkipped, 1);
  NodeAssert.ok(storageTable(report).includes(store));
});

NodeTest.test(
  "worktree upkeep removes published clean builds and preserves private, active and dirty trees",
  (t) => {
    const root = space(t);
    const repo = NodePath.join(root, "repo");
    const run = (cwd, ...args) => {
      const result = NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        windowsHide: true,
      });
      NodeAssert.equal(result.status, 0, result.stderr);
    };
    NodeFS.mkdirSync(repo);
    run(repo, "init");
    NodeFS.writeFileSync(NodePath.join(repo, ".gitignore"), "dist/\n.t3/\n");
    run(repo, "add", ".gitignore");
    run(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "fixture",
    );
    const trees = [
      "t3-sync-published",
      "t3-mac",
      "t3-sync-dirty",
      "t3-sync-private",
      "t3-sync-locked",
    ].map((name) => NodePath.join(root, name));
    for (const tree of trees) run(repo, "worktree", "add", "--detach", tree);
    const [eligible, mac, dirty, privateTree, locked] = trees;
    NodeFS.mkdirSync(NodePath.join(eligible, "dist"));
    NodeFS.writeFileSync(NodePath.join(eligible, "dist", "output"), "regenerable");
    const outside = NodePath.join(root, "external");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "keep"), "external content");
    NodeFS.symlinkSync(outside, NodePath.join(eligible, "dist", "linked"), "junction");
    NodeFS.writeFileSync(NodePath.join(dirty, "new-file"), "new work");
    NodeFS.mkdirSync(NodePath.join(privateTree, ".t3"));
    NodeFS.writeFileSync(NodePath.join(privateTree, ".t3", "state"), "user data");
    run(repo, "worktree", "lock", locked);
    NodeAssert.deepEqual(inspectWorktrees(root, { remoteHeads: () => undefined }).candidates, []);
    const options = { remoteHeads: () => "origin/published" };
    const inspection = inspectWorktrees(root, options);
    NodeAssert.deepEqual(
      inspection.candidates.map((item) => item.path),
      [eligible],
      JSON.stringify(inspection.kept),
    );
    const result = cleanWorktrees(root, NodePath.join(root, "removed.jsonl"), options);
    NodeAssert.deepEqual(
      result.removed.map((item) => item.path),
      [eligible],
    );
    for (const tree of [mac, dirty, privateTree, locked]) NodeAssert.ok(NodeFS.existsSync(tree));
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(outside, "keep"), "utf8"),
      "external content",
    );
  },
);
