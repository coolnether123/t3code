import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { restoreOfflineUserdata } from "./t3-restore-userdata.mjs";
import { productionAdapter } from "./t3-deploy.mjs";

NodeTest.test(
  "a dead restorer resumes installation using the complete stage even on a full volume",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restore-crash-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const target = NodePath.join(root, "userdata");
    const source = NodePath.join(root, "backup", "userdata");
    NodeFS.mkdirSync(target);
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(target, "candidate"), "preserve");
    NodeFS.writeFileSync(NodePath.join(source, "database"), "backup");
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import {renameSync} from 'node:fs';
    import {restoreOfflineUserdata} from ${JSON.stringify(new URL("./t3-restore-userdata.mjs", import.meta.url).href)};
    restoreOfflineUserdata(...process.argv.slice(1), {rename(from,to) {
      renameSync(from,to);
      process.exit(71);
    }});
  `,
        source,
        target,
      ],
      { windowsHide: true },
    );
    NodeAssert.equal(child.status, 71, child.stderr?.toString());
    const result = restoreOfflineUserdata(source, target, { freeBytes: () => 0n });
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(target, "database"), "utf8"), "backup");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(result.preserved, "candidate"), "utf8"),
      "preserve",
    );
  },
);
NodeTest.test(
  "a process exit mid-copy leaves live data intact and discards the partial copy",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restore-copy-crash-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const target = NodePath.join(root, "userdata");
    const source = NodePath.join(root, "backups", "snapshot", "userdata");
    NodeFS.mkdirSync(target);
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(target, "database"), "candidate");
    NodeFS.writeFileSync(NodePath.join(source, "database"), "complete backup");
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {restoreOfflineUserdata} from ${JSON.stringify(new URL("./t3-restore-userdata.mjs", import.meta.url).href)};
    fs.cpSync = (_source, destination) => {
      fs.writeFileSync(destination, "part");
      process.exit(72);
    };
    syncBuiltinESMExports();
    restoreOfflineUserdata(...process.argv.slice(1));
  `,
        source,
        target,
      ],
      { windowsHide: true },
    );
    NodeAssert.equal(child.status, 72, child.stderr?.toString());
    const journal = JSON.parse(
      NodeFS.readFileSync(NodePath.join(source, "..", "restore-state.json"), "utf8"),
    );
    NodeAssert.equal(journal.phase, "staging");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(journal.staged + ".copying", "database"), "utf8"),
      "part",
    );
    NodeAssert.equal(NodeFS.existsSync(journal.staged), false);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(target, "database"), "utf8"), "candidate");
    const result = restoreOfflineUserdata(source, target);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(target, "database"), "utf8"),
      "complete backup",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(result.preserved, "database"), "utf8"),
      "candidate",
    );
    NodeAssert.equal(NodeFS.existsSync(journal.staged + ".copying"), false);
  },
);
NodeTest.test("a legacy restart rebuilds an unverified stage after a partial copy", (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restore-legacy-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const snapshot = NodePath.join(root, "backups", "snapshot");
  const source = NodePath.join(snapshot, "userdata");
  const target = NodePath.join(root, "userdata");
  NodeFS.mkdirSync(source, { recursive: true });
  NodeFS.mkdirSync(target);
  const id = NodeCrypto.randomUUID();
  const staged = `${NodeFS.realpathSync(target)}.restore-${id}`;
  const failed = `${NodeFS.realpathSync(target)}.failed-${id}`;
  NodeFS.mkdirSync(staged);
  NodeFS.mkdirSync(failed);
  NodeFS.writeFileSync(NodePath.join(source, "database"), "complete backed-up database");
  NodeFS.writeFileSync(NodePath.join(staged, "database"), "part");
  NodeFS.writeFileSync(NodePath.join(failed, "database"), "preserved candidate");
  NodeFS.writeFileSync(
    NodePath.join(snapshot, "restore-state.json"),
    JSON.stringify({
      version: 1,
      phase: "installing",
      source: NodeFS.realpathSync(source),
      data: NodeFS.realpathSync(target),
      staged,
      failed,
    }),
  );
  restoreOfflineUserdata(source, target);
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(target, "database"), "utf8"),
    "complete backed-up database",
  );
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(failed, "database"), "utf8"),
    "preserved candidate",
  );
});
NodeTest.test("restores database and WAL together without replacing held userdata or logs", (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restore-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const source = NodePath.join(root, "backup"),
    target = NodePath.join(root, "userdata");
  NodeFS.mkdirSync(source);
  NodeFS.mkdirSync(target);
  NodeFS.mkdirSync(NodePath.join(target, "logs"));
  NodeFS.writeFileSync(NodePath.join(target, "logs", "owner.log"), "retained owner log");
  NodeFS.writeFileSync(NodePath.join(target, "statev2.sqlite"), "candidate database");
  NodeFS.writeFileSync(NodePath.join(target, "statev2.sqlite-wal"), "candidate WAL");
  NodeFS.writeFileSync(NodePath.join(target, "candidate-only.sqlite"), "candidate-only database");
  NodeFS.writeFileSync(NodePath.join(source, "statev2.sqlite"), "previous database");
  NodeFS.writeFileSync(NodePath.join(source, "statev2.sqlite-wal"), "previous WAL");
  NodeFS.mkdirSync(NodePath.join(source, "logs"));
  NodeFS.writeFileSync(NodePath.join(source, "logs", "owner.log"), "old log");
  const identity = NodeFS.statSync(target).ino;
  const result = restoreOfflineUserdata(source, target);
  NodeAssert.equal(NodeFS.statSync(target).ino, identity);
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(target, "statev2.sqlite"), "utf8"),
    "previous database",
  );
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(target, "statev2.sqlite-wal"), "utf8"),
    "previous WAL",
  );
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(target, "logs", "owner.log"), "utf8"),
    "retained owner log",
  );
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(target, "candidate-only.sqlite")), false);
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(result.preserved, "candidate-only.sqlite"), "utf8"),
    "candidate-only database",
  );
});

for (let boundary = 1; boundary <= 5; boundary++) {
  NodeTest.test(
    `resumes offline junction recovery after rename ${boundary} with a fresh adapter`,
    async (t) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restore-interrupted-"));
      t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
      const data = NodePath.join(root, "physical-userdata");
      const baseDir = NodePath.join(root, "home");
      const backupRoot = NodePath.join(root, "backups");
      const backup = NodePath.join(backupRoot, "snapshot-1");
      NodeFS.mkdirSync(data);
      NodeFS.mkdirSync(baseDir);
      NodeFS.symlinkSync(data, NodePath.join(baseDir, "userdata"), "junction");
      const source = NodePath.join(backup, "userdata");
      NodeFS.mkdirSync(source, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(backup, "snapshot.json"),
        JSON.stringify({ source: baseDir, offline: true, id: "snapshot-1" }),
      );
      for (const [name, value] of Object.entries({
        "statev2.sqlite": "snapshot database",
        "statev2.sqlite-wal": "snapshot WAL",
      })) {
        NodeFS.writeFileSync(NodePath.join(source, name), value);
        NodeFS.writeFileSync(NodePath.join(data, name), "failed " + value);
      }
      NodeFS.writeFileSync(NodePath.join(data, "candidate-only.sqlite"), "failed candidate only");
      const identity = NodeFS.statSync(data).ino;
      const config = { baseDir, backupRoot, releaseRoot: root };
      let renames = 0;
      const interrupted = productionAdapter(config, {
        renameUserdata: (from, to) => {
          NodeFS.renameSync(from, to);
          if (++renames === boundary) throw new Error("synthetic interruption");
        },
      });
      await NodeAssert.rejects(interrupted.restore(backup), /synthetic interruption/);
      const journal = JSON.parse(
        NodeFS.readFileSync(NodePath.join(backup, "restore-state.json"), "utf8"),
      );
      NodeAssert.equal(NodeFS.existsSync(journal.staged), true);
      NodeAssert.equal(journal.data, NodeFS.realpathSync(data));
      await productionAdapter(config).restore(backup);
      NodeAssert.equal(NodeFS.existsSync(journal.staged), false);
      NodeAssert.equal(
        NodeFS.realpathSync(NodePath.join(baseDir, "userdata")),
        NodeFS.realpathSync(data),
      );
      NodeAssert.equal(NodeFS.statSync(data).ino, identity);
      NodeAssert.equal(
        NodeFS.readFileSync(NodePath.join(data, "statev2.sqlite"), "utf8"),
        "snapshot database",
      );
      NodeAssert.equal(
        NodeFS.readFileSync(NodePath.join(data, "statev2.sqlite-wal"), "utf8"),
        "snapshot WAL",
      );
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(data, "candidate-only.sqlite")), false);
      for (const name of ["statev2.sqlite", "statev2.sqlite-wal", "candidate-only.sqlite"]) {
        NodeAssert.equal(
          NodeFS.readFileSync(NodePath.join(journal.failed, name), "utf8"),
          name === "candidate-only.sqlite"
            ? "failed candidate only"
            : "failed " + NodeFS.readFileSync(NodePath.join(source, name), "utf8"),
        );
      }
      NodeAssert.equal(
        JSON.parse(NodeFS.readFileSync(NodePath.join(backup, "restore-state.json"), "utf8")).phase,
        "complete",
      );
    },
  );
}

for (const interrupted of [false, true]) {
  NodeTest.test(`low SSD space restores next to the backup (interrupted: ${interrupted})`, (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restore-space-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const runtime = NodePath.join(root, "runtime");
    const data = NodePath.join(runtime, "userdata");
    const target = NodePath.join(root, "userdata");
    const backups = NodePath.join(root, "backups");
    const source = NodePath.join(backups, "snapshot", "userdata");
    NodeFS.mkdirSync(data, { recursive: true });
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.symlinkSync(data, target, "junction");
    NodeFS.writeFileSync(NodePath.join(data, "candidate"), "preserve");
    NodeFS.writeFileSync(NodePath.join(source, "statev2.sqlite"), "snapshot");
    const freeBytes = (directory) => (directory === runtime ? 0n : 1000000n);
    if (interrupted) {
      NodeAssert.throws(
        () =>
          restoreOfflineUserdata(source, target, {
            freeBytes,
            rename(from, to) {
              NodeFS.renameSync(from, to);
              throw new Error("interrupted after preserving the old junction");
            },
          }),
        /interrupted after preserving/,
      );
      NodeAssert.equal(NodeFS.existsSync(target), false);
      NodeAssert.equal(
        NodeFS.readdirSync(backups).filter((name) => name.startsWith(".userdata-restored-")).length,
        1,
      );
    }
    const result = restoreOfflineUserdata(source, target, { freeBytes });
    const live = NodeFS.realpathSync(target);
    NodeAssert.equal(NodePath.dirname(live), backups);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(live, "statev2.sqlite"), "utf8"),
      "snapshot",
    );
    NodeAssert.equal(NodeFS.realpathSync(result.preserved), data);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(data, "candidate"), "utf8"), "preserve");
    NodeAssert.equal(
      restoreOfflineUserdata(source, target, { freeBytes }).preserved,
      result.preserved,
    );
  });
}

NodeTest.test(
  "a blocked rename cleans its staging copy and leaves the backup and live data",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-restore-locked-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const target = NodePath.join(root, "userdata");
    const source = NodePath.join(root, "snapshot", "userdata");
    NodeFS.mkdirSync(target);
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(target, "providers"), "locked candidate");
    NodeFS.writeFileSync(NodePath.join(source, "providers"), "backup");
    NodeAssert.throws(
      () => restoreOfflineUserdata(source, target, { freeBytes: () => 0n }),
      /Restore needs .* bytes/,
    );
    NodeAssert.throws(
      () =>
        restoreOfflineUserdata(source, target, {
          rename() {
            throw Object.assign(new Error("providers is locked"), { code: "EPERM" });
          },
        }),
      { code: "EPERM" },
    );
    NodeAssert.equal(
      NodeFS.readdirSync(root).some((name) => name.startsWith("userdata.restore-")),
      false,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(target, "providers"), "utf8"),
      "locked candidate",
    );
    restoreOfflineUserdata(source, target);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(target, "providers"), "utf8"), "backup");
  },
);
