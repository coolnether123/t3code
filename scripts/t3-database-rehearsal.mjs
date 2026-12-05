import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
// oxlint-disable-next-line t3code/no-global-process-runtime -- The standalone rehearsal spawns a native process with paths for the actual host.
const hostPlatform = process.platform;
export const databaseName = "statev2.sqlite";

export async function copyDatabase(source, destination) {
  const exists = NodeFS.existsSync(destination);
  if (!NodeFS.lstatSync(source).isFile() || (exists && !NodeFS.lstatSync(destination).isFile())) {
    throw new Error("Expected regular files at both SQLite copy paths");
  }
  const db = new NodeSqlite.DatabaseSync(source, { readOnly: true });
  try {
    await NodeSqlite.backup(db, destination);
  } finally {
    db.close();
  }
  if (!exists) {
    // A newly created copy is self-contained and can be held without WAL sidecars.
    const copy = new NodeSqlite.DatabaseSync(destination);
    try {
      if (copy.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete") {
        throw new Error("Could not finalize the standalone SQLite copy");
      }
    } finally {
      copy.close();
    }
  }
}

export function checkDatabase(file) {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const results = db.prepare("PRAGMA quick_check").all();
    if (results.length !== 1 || results[0].quick_check !== "ok") {
      throw new Error("SQLite quick_check failed");
    }
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'");
    const ledger = hasTable.get("effect_sql_migrations")
      ? db
          .prepare(
            "SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id DESC LIMIT 1",
          )
          .get()
      : undefined;
    const archived = hasTable.get("t3_fork_v2_migration_history")
      ? db.prepare("SELECT count(*) AS n FROM t3_fork_v2_migration_history").get().n
      : 0;
    const macFork = hasTable.get("t3_mac_fork_migrations")
      ? db.prepare("SELECT count(*) AS n FROM t3_mac_fork_migrations").get().n
      : 0;
    return { ledger, archived, macFork };
  } finally {
    db.close();
  }
}

const forkDataQueries = {
  projectSections: `SELECT project_id, sections_json, unsorted_section_collapsed,
    section_history_json, section_sort_order FROM projection_projects ORDER BY project_id`,
  taskSections: "SELECT task_id, section_id FROM scheduled_tasks ORDER BY task_id",
  feedbackEvents: `SELECT sequence, request_id, thread_id, message_id, run_id, payload_json
    FROM message_feedback_events ORDER BY sequence`,
  feedbackCurrent: `SELECT thread_id, message_id, run_id, sequence, payload_json
    FROM message_feedback_current ORDER BY thread_id, message_id`,
};

function forkData(file) {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(
      Object.entries(forkDataQueries).map(([name, query]) => {
        const digest = NodeCrypto.createHash("sha256");
        let count = 0;
        for (const row of db.prepare(query).iterate()) {
          digest.update(JSON.stringify(row) + "\n");
          count++;
        }
        return [name, { count, sha256: digest.digest("hex") }];
      }),
    );
  } finally {
    db.close();
  }
}

export async function rehearseDatabase({ node, server, backup, electron = false }) {
  const root = NodeFS.realpathSync(backup);
  const original = NodePath.join(root, databaseName);
  const home = NodePath.join(root, "rehearsal");
  const data = NodePath.join(home, "userdata");
  const copy = NodePath.join(data, databaseName);
  NodeFS.mkdirSync(data, { recursive: true, mode: 0o700 });
  if (NodeFS.realpathSync(data) !== data || !NodeFS.lstatSync(original).isFile()) {
    throw new Error("Rehearsal must use a regular database copy inside the backup directory");
  }
  if (!NodeFS.existsSync(copy)) {
    if (hostPlatform === "darwin") {
      NodeFS.copyFileSync(
        original,
        copy,
        NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE_FORCE,
      );
    } else {
      await copyDatabase(original, copy);
    }
  }
  const source = NodeFS.statSync(original);
  const target = NodeFS.statSync(copy);
  if (
    !NodeFS.lstatSync(copy).isFile() ||
    (source.dev === target.dev && source.ino === target.ino)
  ) {
    throw new Error("Rehearsal and backup databases must be separate files");
  }
  const before = checkDatabase(copy);
  const previous = checkDatabase(original);
  const oldMac = before.ledger?.id === 101 && before.ledger.name === "RepairStaleTitleRegeneration";
  const hasForkData = oldMac || before.macFork === 5;
  if (
    !before.ledger ||
    before.ledger.id !== previous.ledger?.id ||
    before.ledger.name !== previous.ledger.name ||
    before.archived !== previous.archived ||
    before.macFork !== previous.macFork
  ) {
    throw new Error("Rehearsal ledger differs from its backup before startup");
  }
  const originalForkData = hasForkData ? forkData(original) : undefined;
  if (hasForkData && JSON.stringify(forkData(copy)) !== JSON.stringify(originalForkData)) {
    throw new Error("Rehearsal copy differs from the backup in fork-only data");
  }
  const profile = NodePath.join(home, "profile");
  NodeFS.mkdirSync(profile, { mode: 0o700, recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, ".t3-database-rehearsal"), "", { mode: 0o600 });
  // The child receives neither the login's credentials nor provider configuration.
  const env = {
    PATH: hostPlatform === "win32" ? `${process.env.SystemRoot}\\System32` : "/usr/bin:/bin",
    ...(hostPlatform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile,
    XDG_DATA_HOME: profile,
    XDG_CACHE_HOME: profile,
    TEMP: profile,
    TMPDIR: profile,
    CODEX_HOME: NodePath.join(profile, "codex"),
    CLAUDE_CONFIG_DIR: NodePath.join(profile, "claude"),
    ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
  const log = NodeFS.openSync(NodePath.join(home, "startup.log"), "wx", 0o600);
  let child;
  try {
    child = NodeChildProcess.spawn(
      node,
      [server, "serve", "--base-dir", home, "--host", "127.0.0.1", "--no-browser"],
      {
        cwd: profile,
        env: { ...env, T3CODE_DATABASE_REHEARSAL: "true" },
        stdio: ["ignore", log, log],
        windowsHide: true,
      },
    );
  } finally {
    NodeFS.closeSync(log);
  }
  let exited = false;
  let startupError;
  const closed = new Promise((resolve) => {
    child.once("close", (code) => {
      exited = true;
      resolve(code);
    });
    child.once("error", (error) => {
      startupError = error;
    });
  });
  let proof;
  try {
    const runtimeFile = NodePath.join(data, "server-runtime.json");
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      if (exited) break;
      if (NodeFS.existsSync(runtimeFile)) {
        try {
          const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8"));
          if (runtime.pid === child.pid) {
            const { stdout } = await execFile(
              node,
              [server, "agent", "snapshot", "--base-dir", home],
              { cwd: profile, env, windowsHide: true, timeout: 20_000 },
            );
            const result = JSON.parse(stdout);
            if (
              result.runtime?.pid === child.pid &&
              Number.isSafeInteger(result.snapshotSequence)
            ) {
              proof = { pid: child.pid, threads: result.threadCount };
              break;
            }
          }
        } catch {
          // Runtime publication can precede HTTP command readiness.
        }
      }
      await NodeTimersPromises.setTimeout(1_000);
    }
    if (!proof) {
      throw new Error("Database rehearsal never reached authenticated projection readiness", {
        cause: startupError,
      });
    }
  } finally {
    if (!exited) {
      child.kill();
      await Promise.race([
        closed,
        NodeTimersPromises.setTimeout(10_000, undefined, { ref: false }),
      ]);
      if (!exited) child.kill("SIGKILL");
    }
    await closed;
  }
  const after = checkDatabase(copy);
  if (
    !after.ledger ||
    after.ledger.id < before.ledger.id ||
    (oldMac && after.archived !== 21) ||
    (!oldMac && after.archived !== before.archived) ||
    (hasForkData && after.macFork !== 5)
  ) {
    throw new Error("Database rehearsal did not finish the expected migration history");
  }
  if (hasForkData && JSON.stringify(forkData(copy)) !== JSON.stringify(originalForkData)) {
    throw new Error("The nightly startup altered fork-only data");
  }
  const result = {
    ...proof,
    before,
    after,
    quickCheck: "ok",
    ...(originalForkData ? { forkData: originalForkData } : {}),
  };
  NodeFS.writeFileSync(NodePath.join(home, "receipt.json"), JSON.stringify(result) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const [mode, first, second, third] = process.argv.slice(2);
  if (mode === "backup" && first && second) {
    if (NodeFS.existsSync(second)) throw new Error("Backup destination already exists");
    await copyDatabase(first, second);
    console.log(JSON.stringify(checkDatabase(second)));
  } else if (mode === "restore" && first && second) {
    const previous = checkDatabase(first);
    if (!previous.ledger || !NodeFS.lstatSync(second).isFile()) {
      throw new Error("Restore requires a verified backup and the existing live SQLite file");
    }
    await copyDatabase(first, second);
    const restored = checkDatabase(second);
    if (JSON.stringify(restored) !== JSON.stringify(previous)) {
      throw new Error("Restored SQLite ledger differs from its backup");
    }
    console.log(JSON.stringify(restored));
  } else if (mode === "electron" && first && second && third) {
    console.log(
      JSON.stringify(
        await rehearseDatabase({
          node: first,
          server: second,
          backup: third,
          electron: true,
        }),
      ),
    );
  } else if (mode && first && !second) {
    console.log(
      JSON.stringify(
        await rehearseDatabase({
          node: process.execPath,
          server: mode,
          backup: first,
        }),
      ),
    );
  } else {
    throw new Error(
      "Expected SERVER_BIN BACKUP_DIR, electron EXEC SERVER_BIN BACKUP_DIR, or backup/restore SOURCE DESTINATION",
    );
  }
}
