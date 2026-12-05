import * as ChildProcess from "node:child_process";
import { createHash } from "node:crypto";
import * as FS from "node:fs";
import * as Path from "node:path";
import * as Sqlite from "node:sqlite";
import * as Timers from "node:timers/promises";
import { promisify } from "node:util";

const execFile = promisify(ChildProcess.execFile);
export const databaseName = "statev2.sqlite";

export async function copyDatabase(source, destination) {
  const exists = FS.existsSync(destination);
  if (!FS.lstatSync(source).isFile() || (exists && !FS.lstatSync(destination).isFile())) {
    throw new Error("Expected regular files at both SQLite copy paths");
  }
  const db = new Sqlite.DatabaseSync(source, { readOnly: true });
  try {
    await Sqlite.backup(db, destination);
  } finally {
    db.close();
  }
  if (!exists) {
    // A newly created copy is self-contained and can be held without WAL sidecars.
    const copy = new Sqlite.DatabaseSync(destination);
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
  const db = new Sqlite.DatabaseSync(file, { readOnly: true });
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
  const db = new Sqlite.DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(
      Object.entries(forkDataQueries).map(([name, query]) => {
        const digest = createHash("sha256");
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
  const root = FS.realpathSync(backup);
  const original = Path.join(root, databaseName);
  const home = Path.join(root, "rehearsal");
  const data = Path.join(home, "userdata");
  const copy = Path.join(data, databaseName);
  FS.mkdirSync(data, { recursive: true, mode: 0o700 });
  if (FS.realpathSync(data) !== data || !FS.lstatSync(original).isFile()) {
    throw new Error("Rehearsal must use a regular database copy inside the backup directory");
  }
  if (!FS.existsSync(copy)) {
    if (process.platform === "darwin") {
      FS.copyFileSync(
        original,
        copy,
        FS.constants.COPYFILE_EXCL | FS.constants.COPYFILE_FICLONE_FORCE,
      );
    } else {
      await copyDatabase(original, copy);
    }
  }
  const source = FS.statSync(original);
  const target = FS.statSync(copy);
  if (!FS.lstatSync(copy).isFile() || (source.dev === target.dev && source.ino === target.ino)) {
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
  const profile = Path.join(home, "profile");
  FS.mkdirSync(profile, { mode: 0o700, recursive: true });
  FS.writeFileSync(Path.join(home, ".t3-database-rehearsal"), "", { mode: 0o600 });
  // The child receives neither the login's credentials nor provider configuration.
  const env = {
    PATH: process.platform === "win32" ? `${process.env.SystemRoot}\\System32` : "/usr/bin:/bin",
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile,
    XDG_DATA_HOME: profile,
    XDG_CACHE_HOME: profile,
    TEMP: profile,
    TMPDIR: profile,
    CODEX_HOME: Path.join(profile, "codex"),
    CLAUDE_CONFIG_DIR: Path.join(profile, "claude"),
    ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
  const log = FS.openSync(Path.join(home, "startup.log"), "wx", 0o600);
  let child;
  try {
    child = ChildProcess.spawn(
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
    FS.closeSync(log);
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
    const runtimeFile = Path.join(data, "server-runtime.json");
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline && !exited) {
      if (FS.existsSync(runtimeFile)) {
        try {
          const runtime = JSON.parse(FS.readFileSync(runtimeFile, "utf8"));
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
      await Timers.setTimeout(1_000);
    }
    if (!proof) {
      throw new Error("Database rehearsal never reached authenticated projection readiness", {
        cause: startupError,
      });
    }
  } finally {
    if (!exited) {
      child.kill();
      await Promise.race([closed, Timers.setTimeout(10_000, undefined, { ref: false })]);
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
  FS.writeFileSync(Path.join(home, "receipt.json"), JSON.stringify(result) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const [mode, first, second, third] = process.argv.slice(2);
  if (mode === "backup" && first && second) {
    if (FS.existsSync(second)) throw new Error("Backup destination already exists");
    await copyDatabase(first, second);
    console.log(JSON.stringify(checkDatabase(second)));
  } else if (mode === "restore" && first && second) {
    const previous = checkDatabase(first);
    if (!previous.ledger || !FS.lstatSync(second).isFile()) {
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
