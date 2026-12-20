import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
export const databaseName = "statev2.sqlite";

export async function copyDatabase(source, destination) {
  const exists = NodeFS.existsSync(destination);
  if (!NodeFS.lstatSync(source).isFile() || (exists && !NodeFS.lstatSync(destination).isFile())) {
    throw new Error("Expected regular files at both SQLite copy paths");
  }
  const db = new NodeSqlite.DatabaseSync(source, { readOnly: true });
  try {
    // Copy the entire WAL snapshot in one sqlite3_backup_step call (INT32_MAX pages).
    // Smaller multi-step rates restart from page 1 whenever live writes land between steps,
    // livelocking online rehearsal backups of multi-GB active databases.
    await NodeSqlite.backup(db, destination, { rate: 0x7fffffff });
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
    return { ledger, archived };
  } finally {
    db.close();
  }
}

async function checkRehearsalDatabase(file) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone release tooling has no Effect runtime.
  if (NodeOS.platform() === "win32") {
    // Prefetch the private snapshot sequentially before SQLite's random page reads.
    const handle = await NodeFS.promises.open(file, "r");
    try {
      const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
      while ((await handle.read(buffer)).bytesRead > 0) {
        // Keep each read bounded even for large databases.
      }
    } finally {
      await handle.close();
    }
  }
  return checkDatabase(file);
}

export async function rehearseDatabase({ node, server, backup, sourceDatabase }) {
  const root = NodeFS.realpathSync(backup);
  const original = NodePath.join(root, databaseName);
  const home = NodePath.join(root, "rehearsal");
  const data = NodePath.join(home, "userdata");
  const copy = NodePath.join(data, databaseName);
  NodeFS.mkdirSync(data, { recursive: true, mode: 0o700 });
  const sourceFile = sourceDatabase ?? original;
  if (NodeFS.realpathSync(data) !== data || !NodeFS.lstatSync(sourceFile).isFile()) {
    throw new Error("Rehearsal must use a regular database copy inside the backup directory");
  }
  if (sourceDatabase && NodeFS.existsSync(copy)) throw new Error("Rehearsal copy already exists");
  if (!NodeFS.existsSync(copy)) await copyDatabase(sourceFile, copy);
  const source = NodeFS.statSync(sourceFile);
  const target = NodeFS.statSync(copy);
  if (
    !NodeFS.lstatSync(copy).isFile() ||
    (source.dev === target.dev && source.ino === target.ino)
  ) {
    throw new Error("Rehearsal and backup databases must be separate files");
  }
  const before = await checkRehearsalDatabase(copy);
  const previous = sourceDatabase ? before : await checkRehearsalDatabase(original);
  if (
    !before.ledger ||
    before.ledger.id !== previous.ledger?.id ||
    before.ledger.name !== previous.ledger.name
  ) {
    throw new Error("Rehearsal ledger differs from its backup before startup");
  }
  const profile = NodePath.join(home, "profile");
  NodeFS.mkdirSync(profile, { mode: 0o700, recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, ".t3-database-rehearsal"), "", { mode: 0o600 });
  // The child receives neither the login's credentials nor provider configuration.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone script runs outside the T3 Effect runtime.
  const isWindows = NodeOS.platform() === "win32";
  const env = {
    PATH: isWindows ? `${process.env.SystemRoot}\\System32` : "/usr/bin:/bin",
    ...(isWindows ? { SystemRoot: process.env.SystemRoot } : {}),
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
  let phase = "waiting for runtime publication";
  try {
    const runtimeFile = NodePath.join(data, "server-runtime.json");
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      if (exited) break;
      if (NodeFS.existsSync(runtimeFile)) {
        try {
          const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8"));
          phase = "runtime PID differs from spawned server";
          if (runtime.pid === child.pid) {
            phase = "waiting for authenticated snapshot";
            const { stdout } = await execFile(
              node,
              [server, "agent", "snapshot", "--base-dir", home],
              { cwd: profile, env, windowsHide: true, timeout: 20_000 },
            );
            phase = "decoding snapshot";
            const result = JSON.parse(stdout);
            phase = "checking snapshot PID and sequence";
            if (
              result.runtime?.pid === child.pid &&
              Number.isSafeInteger(result.snapshotSequence)
            ) {
              proof = { pid: child.pid, threads: result.threadCount };
              break;
            }
          }
        } catch (error) {
          if (error?.killed) phase = "snapshot command timed out";
          else if (Number.isInteger(error?.code)) {
            const reasons = [
              "No running server is recorded",
              "Cannot read the selected environment identity",
              "Server descriptor does not match",
              "Could not issue a short-lived agent session",
              "Resolved auth storage differs",
              "Live server request failed",
              "Output exceeds 192 KiB",
              "Invalid agent request",
              "Agent CLI requires a bare loopback HTTP server origin",
              "ERR_MODULE_NOT_FOUND",
              "ERR_SQLITE_ERROR",
            ];
            const diagnostic = reasons.find((reason) => error.stderr?.includes(reason));
            phase += ` (command exit ${error.code}${diagnostic ? ", " + diagnostic : ""})`;
          }
        }
      }
      await NodeTimersPromises.setTimeout(1_000);
    }
    if (!proof) {
      throw new Error(
        `Database rehearsal never reached authenticated projection readiness (${phase})`,
        {
          cause: startupError,
        },
      );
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
  const after = await checkRehearsalDatabase(copy);
  if (
    !after.ledger ||
    after.ledger.id < before.ledger.id ||
    (before.ledger.id === 101 &&
      before.ledger.name === "RepairStaleTitleRegeneration" &&
      after.archived !== 21)
  ) {
    throw new Error("Database rehearsal did not finish the expected migration history");
  }
  const result = { ...proof, before, after, quickCheck: "ok" };
  NodeFS.writeFileSync(NodePath.join(home, "receipt.json"), JSON.stringify(result) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const [server, backup] = process.argv.slice(2);
  if (!server || !backup)
    throw new Error("Usage: node t3-database-rehearsal.mjs SERVER_BIN BACKUP_DIR");
  console.log(JSON.stringify(await rehearseDatabase({ node: process.execPath, server, backup })));
}
