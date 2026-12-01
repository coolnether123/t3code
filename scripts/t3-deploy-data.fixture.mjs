import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import { productionAdapter } from "./t3-deploy.mjs";
import {
  initializeReleaseState,
  readReleaseState,
  ReleaseTransaction,
} from "./t3-release-state.mjs";

NodeTest.test(
  "offline rollback restores a real SQLite schema and retains the failed candidate data",
  async (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-offline-sqlite-synthetic-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const baseDir = NodePath.join(root, "synthetic-home");
    const userdata = NodePath.join(baseDir, "userdata");
    NodeFS.mkdirSync(userdata, { recursive: true });
    const dbPath = NodePath.join(userdata, "statev2.sqlite");
    const original = new NodeSqlite.DatabaseSync(dbPath);
    original.exec(
      "CREATE TABLE records(value TEXT); INSERT INTO records VALUES ('old'); PRAGMA user_version=1;",
    );
    original.close();
    const adapter = productionAdapter(
      { baseDir, backupRoot: NodePath.join(root, "backups") },
      {
        owners: async () => ["server", "web"].map((mode) => ({ mode, paused: true, pid: null })),
        observe: (operation) => operation(),
      },
    );
    await adapter.stop();
    const backup = await adapter.backup("synthetic-backup");
    const candidate = new NodeSqlite.DatabaseSync(dbPath);
    candidate.exec(
      "CREATE TABLE candidate_only(value TEXT); INSERT INTO records VALUES ('candidate'); PRAGMA user_version=2;",
    );
    candidate.close();
    const marker = NodePath.join(backup, "snapshot.json");
    const manifest = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
    NodeFS.writeFileSync(marker, JSON.stringify({ ...manifest, offline: false }));
    await NodeAssert.rejects(adapter.restore(backup), /identity mismatch/);
    NodeFS.writeFileSync(marker, JSON.stringify(manifest));
    await NodeAssert.rejects(adapter.restore(backup, "different-transaction"), /identity mismatch/);
    await adapter.restore(backup);
    const restored = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    NodeAssert.equal(restored.prepare("PRAGMA user_version").get().user_version, 1);
    NodeAssert.deepEqual(
      restored
        .prepare("SELECT value FROM records")
        .all()
        .map((row) => row.value),
      ["old"],
    );
    NodeAssert.deepEqual(
      restored
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row) => row.name),
      ["records"],
    );
    restored.close();
    const failed = NodeFS.readdirSync(baseDir).find((name) => name.startsWith("userdata.failed-"));
    NodeAssert.ok(failed);
    const retained = new NodeSqlite.DatabaseSync(NodePath.join(baseDir, failed, "statev2.sqlite"), {
      readOnly: true,
    });
    NodeAssert.equal(retained.prepare("PRAGMA user_version").get().user_version, 2);
    retained.close();
  },
);

NodeTest.test("space admission leaves live data and existing backups intact", async (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-snapshot-space-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const baseDir = NodePath.join(root, "home");
  const backupRoot = NodePath.join(root, "backups");
  const data = NodePath.join(baseDir, "userdata", "store");
  NodeFS.mkdirSync(NodePath.dirname(data), { recursive: true });
  NodeFS.mkdirSync(backupRoot);
  NodeFS.writeFileSync(data, "live");
  NodeFS.writeFileSync(NodePath.join(backupRoot, "old-backup"), "preserved");
  const config = { baseDir, backupRoot };
  const id = "12345678-1234-1234-1234-123456789012";
  await NodeAssert.rejects(
    productionAdapter(config, { freeBytes: () => 0n }).backup(id),
    /Snapshot needs/,
  );
  const adapter = productionAdapter(config, {
    freeBytes: (path) => (path === baseDir ? 0n : 1000000n),
  });
  await NodeAssert.rejects(adapter.backup(id), /Restore needs/);
  NodeAssert.deepEqual(NodeFS.readdirSync(backupRoot), ["old-backup"]);
  const abandoned = NodePath.join(backupRoot, `.snapshot-${id}`);
  NodeFS.mkdirSync(abandoned);
  NodeFS.writeFileSync(NodePath.join(abandoned, "partial"), "interrupted");
  adapter.discardInterruptedBackup(id);
  NodeAssert.deepEqual(NodeFS.readdirSync(backupRoot), ["old-backup"]);
  NodeAssert.equal(NodeFS.readFileSync(data, "utf8"), "live");
});

NodeTest.test(
  "recovery waits for scheduled shutdown before restoring and restarts before health",
  async (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-scheduled-recovery-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const baseDir = NodePath.join(root, "home");
    const userdata = NodePath.join(baseDir, "userdata");
    const data = NodePath.join(userdata, "store");
    NodeFS.mkdirSync(userdata, { recursive: true });
    NodeFS.writeFileSync(data, "old-schema");
    initializeReleaseState(root, "old");
    const calls = [];
    let stopped = false;
    const adapter = productionAdapter(
      { baseDir, releaseRoot: root, backupRoot: NodePath.join(root, "backups") },
      {
        owners: async () => NodeAssert.fail("Recovery tried to contact the supervisor pipe"),
        async tasks(operation) {
          calls.push(operation);
          if (operation === "Offline") {
            NodeAssert.equal(NodeFS.readFileSync(data, "utf8"), "candidate-schema");
            if (stopped) return "offline";
            stopped = true;
            return "";
          }
          if (operation === "Start") {
            NodeAssert.equal(NodeFS.readFileSync(data, "utf8"), "old-schema");
            NodeAssert.equal(readReleaseState(root).current, "old");
          }
        },
        async observe(operation) {
          NodeAssert.equal(await operation(), false);
          return operation();
        },
      },
    );
    const backup = await adapter.backup("interrupted");
    NodeFS.writeFileSync(data, "candidate-schema");
    const transaction = new ReleaseTransaction(root, {
      ...adapter,
      async health(release) {
        calls.push(`Health:${release}`);
        return { ok: true };
      },
    });
    transaction.save({
      version: 1,
      current: "candidate",
      good: ["old"],
      pending: { id: "interrupted", previous: "old", phase: "switching", backup },
    });
    NodeAssert.equal((await transaction.recover()).ok, true);
    NodeAssert.equal(readReleaseState(root).pending, null);
    NodeAssert.deepEqual(calls, ["Stop", "Offline", "Offline", "Start", "Health:old"]);
  },
);
