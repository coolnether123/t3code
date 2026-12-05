// @effect-diagnostics nodeBuiltinImport:off - verifies a real shell dry-run and filesystem no-write contract.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "vite-plus/test";

const scriptPath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "launch-t3-code-macos.sh",
);

const source = NodeFS.readFileSync(scriptPath, "utf8");
const bash = NodeOS.type() === "Windows_NT" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";

describe("launch-t3-code-macos", () => {
  it("uses the reviewed operator recovery helper when the app source is older", () => {
    const recovery = source.match(/release_recovery\(\) \{[\s\S]*?\n\}/)?.[0];
    assert.isString(recovery);
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-operator-recovery-"));
    try {
      NodeFS.mkdirSync(NodePath.join(directory, "scripts"));
      NodeFS.writeFileSync(
        NodePath.join(directory, "scripts/macos-release-supervisor.py"),
        "import sys\nprint(':'.join(sys.argv[1:]))\n",
      );
      const output = NodeChildProcess.execFileSync(
        bash,
        [
          "-c",
          `ROOT='${directory}'; SOURCE_ROOT=/missing-old-source\n${recovery}\nrelease_recovery capture-host manifest`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(output.trim(), "capture-host:manifest");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
  it.each(["graceful", "forced", "stubborn"])(
    "returns the actual captured-process stop result: %s",
    (mode) => {
      const stop = source.match(/stop_tree\(\) \{[\s\S]*?\n\}(?=\nstop_existing\(\))/)?.[0];
      assert.isString(stop);
      const program = [
        "set -euo pipefail",
        "OWNED_PIDS=(100); DRY_RUN=0; stopped=0; SECONDS=120; LIVE_HEALTH_DEADLINE=60",
        "plan() { :; }; sleep() { :; }; fail() { exit 5; }",
        `kill() { [[ "$LIVE_HEALTH_DEADLINE" -gt "$SECONDS" ]] || exit 7; if [[ "$1" == -KILL || '${mode}' == graceful ]]; then stopped=1; fi; return 0; }`,
        `alive() { [[ '${mode}' == stubborn || "$stopped" == 0 ]]; }`,
        stop,
        "stop_tree; printf stop-confirmed",
      ].join("\n");
      const result = NodeChildProcess.spawnSync(bash, ["-c", program], { encoding: "utf8" });
      assert.equal(result.status, mode === "stubborn" ? 5 : 0, result.stderr);
      if (mode !== "stubborn") assert.include(result.stdout, "stop-confirmed");
    },
  );
  it("does not pass the agent harness Node mode into the desktop launch", () => {
    const launch = source.match(/launch_verify\(\) \{[\s\S]*?\n\}(?=\nlaunch_previous\(\))/)?.[0];
    assert.isString(launch);
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-env-"));
    try {
      const open = NodePath.join(directory, "open");
      NodeFS.writeFileSync(
        open,
        '#!/bin/sh\n[ -z "${ELECTRON_RUN_AS_NODE+x}" ] && [ -z "${NODE_OPTIONS+x}" ] && [ -z "${T3CODE_BOOTSTRAP_FD+x}" ] && [ -z "${T3CODE_PARENT_PID+x}" ]\n',
        { mode: 0o700 },
      );
      const program = [
        "set -euo pipefail",
        `export PATH='${directory}':"$PATH" ELECTRON_RUN_AS_NODE=1 NODE_OPTIONS=--inspect=0 T3CODE_BOOTSTRAP_FD=3 T3CODE_PARENT_PID=10`,
        `WAIT_SECONDS=15; LIVE_HEALTH_DEADLINE=0; APP_PATH=unused; RUN_DIR='${directory}'; T3_HOME='${directory}'; SERVER_PORT=3773; DRY_RUN=0; EXPECTED_ENVIRONMENT_ID=expected`,
        'validate_app() { printf unused; }; plan() { :; }; root() { printf 100; }; capture_tree() { :; }; check_listeners() { :; }; curl() { printf \'{"environmentId":"expected"}\'; }',
        source.match(/environment_id_from_json\(\) \{[\s\S]*?\n\}/)?.[0] ?? "",
        launch,
        "launch_verify",
      ].join("\n");
      const result = NodeChildProcess.spawnSync(bash, ["-c", program], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.include(result.stdout, "health passed");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
  it("restores the exact backup and serves it even when the stopped listener guard refuses", () => {
    const rollback = source.match(/rollback\(\) \{[\s\S]*?\n\}(?=\ndeploy\(\))/)?.[0];
    assert.isString(rollback);
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-failed-release-"));
    const app = NodePath.join(directory, "T3.app");
    const previous = NodePath.join(directory, "previous.app");
    const run = NodePath.join(directory, "run");
    for (const path of [app, previous]) {
      NodeFS.mkdirSync(NodePath.join(path, "Contents/Resources"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(path, "Contents/Resources/app.asar"),
        path === app ? "failed-candidate" : "known-good",
      );
    }
    NodeFS.mkdirSync(NodePath.join(run, "installed-app"), { recursive: true });
    const fixture = NodePath.join(directory, "serve.cjs");
    const fifo = NodePath.join(directory, "ready");
    NodeFS.writeFileSync(
      fixture,
      `const fs=require('node:fs');const server=require('node:http').createServer((req,res)=>res.end(fs.readFileSync(process.argv[2])));server.listen(0,'127.0.0.1',()=>fs.writeFileSync(process.argv[3],String(server.address().port)+'\\n'));`,
    );
    let serverPid: number | undefined;
    try {
      const program = [
        "set -euo pipefail",
        `APP_PATH='${app}'; PREVIOUS_APP='${previous}'; RUN_DIR='${run}'; STATE_PATH='${directory}/state'; FIRST_V2_START=0; LOG_PATH=/dev/null`,
        `shasum -a 256 '${previous}/Contents/Resources/app.asar' > '${run}/installed-app/app.asar.sha256'`,
        `mkfifo '${fifo}'`,
        "idle_gate() { exit 88; }; bundle_exec() { printf fixture; }; root() { :; }; write_state() { :; }; fail() { printf '%s\\n' \"$*\" >&2; exit 5; }",
        `launch_previous() { '${process.execPath}' '${fixture}' "$APP_PATH/Contents/Resources/app.asar" '${fifo}' >/dev/null 2>&1 & echo $! > '${directory}/server.pid'; read -r port < '${fifo}'; curl --fail --silent "http://127.0.0.1:$port/api/health"; }`,
        source.match(/verify_restored_app\(\) \{[\s\S]*?\n\}/)?.[0] ?? "",
        rollback,
        "rollback",
      ].join("\n");
      const result = NodeChildProcess.spawnSync(bash, ["-c", program], { encoding: "utf8" });
      const pidPath = NodePath.join(directory, "server.pid");
      if (NodeFS.existsSync(pidPath)) serverPid = Number(NodeFS.readFileSync(pidPath, "utf8"));
      assert.equal(result.status, 0, result.stderr);
      assert.include(result.stdout, "known-good");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(app, "Contents/Resources/app.asar"), "utf8"),
        "known-good",
      );
      assert.equal(
        NodeFS.readFileSync(
          NodePath.join(run, "failed-candidate-T3.app/Contents/Resources/app.asar"),
          "utf8",
        ),
        "failed-candidate",
      );
    } finally {
      if (serverPid !== undefined) process.kill(serverPid, "SIGTERM");
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
  it("finishes accepted retirement without stopping or rolling back the installed app", () => {
    const recover = source.match(/recover\(\) \{[\s\S]*?\n\}(?=\nextract_app\(\))/)?.[0];
    assert.isString(recover);
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-accepted-retirement-"));
    try {
      const state = NodePath.join(directory, "state");
      NodeFS.writeFileSync(state, "accepted");
      const program = [
        "set -e",
        `STATE_PATH='${state}'; DRY_RUN=0; APP_PATH='/Applications/T3.app'; BACKUP_ROOT='${directory}'; LOG_PATH=/dev/null`,
        `state_value() { case "$1" in app_path) printf /Applications/T3.app;; staged_app) printf '/Applications/.T3.new.1.app';; previous_app) printf '/Applications/.T3.previous.1.app';; run_dir) printf '${directory}/run';; phase) printf accepted;; esac; }`,
        "real_dir() { :; }; storage() { printf '%s\\n' retired; }; plan() { :; }; fail() { exit 5; }",
        "record_environment_identity() { exit 7; }; idle_gate() { exit 8; }; stop_tree() { exit 9; }",
        recover,
        "recover",
      ].join("\n");
      NodeChildProcess.execFileSync(bash, ["-c", program], { encoding: "utf8" });
      assert.isFalse(NodeFS.existsSync(state));
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
  it("recognizes a recovered headless backend without claiming desktop children", () => {
    const roots = source.match(/roots\(\) \{[\s\S]*?\n\}(?=\nroot\(\))/)?.[0];
    assert.isString(roots);
    const app = "/Applications/T3 Code (Alpha).app";
    const exe = `${app}/Contents/MacOS/T3 Code (Alpha)`;
    const entry = `${app}/Contents/Resources/app.asar/apps/server/dist/bin.mjs`;
    const rows = [
      `100 ${exe}`,
      `101 ${exe} ${entry} --bootstrap-fd 3`,
      `102 ${exe} --type=renderer`,
      `200 ${exe} ${entry} serve --mode web --base-dir /Users/test/.t3 --host 127.0.0.1 --port 3773 --no-browser`,
      `201 ${exe} ${entry} serve --mode web --base-dir /Users/other/.t3 --host 127.0.0.1 --port 3773 --no-browser`,
    ];
    const program = [
      `APP_PATH='${app}'; T3_HOME=/Users/test/.t3; SERVER_PORT=3773`,
      `ps() { printf '%s\\n' ${rows.map((row) => `'${row}'`).join(" ")}; }`,
      roots,
      `roots '${exe}'`,
    ].join("\n");
    const result = NodeChildProcess.execFileSync(bash, ["-c", program], { encoding: "utf8" });
    assert.deepEqual(result.trim().split(/\r?\n/), ["100", "200"]);
  });

  const snapshotState = (thread: Record<string, unknown>) => {
    const parser = source.match(/\| node -e '([\s\S]*?)'\)/)?.[1];
    assert.isString(parser);
    return NodeChildProcess.execFileSync(process.execPath, ["-e", parser!], {
      input: JSON.stringify({
        environmentId: "synthetic",
        threadCount: 1,
        listPage: { nextOffset: null },
        threads: [thread],
      }),
      encoding: "utf8",
    });
  };
  const request = { id: "request", kind: "user_input", createdAt: "2026-11-17T08:26:11.616Z" };

  it.each(["preparing", "queued", "starting", "running", "waiting", "completed", "failed"])(
    "checks %s snapshot state even without an active run ID",
    (status) => {
      assert.equal(
        snapshotState({ status, activeRunId: null, pendingRuntimeRequest: null }),
        ["completed", "failed"].includes(status)
          ? "synthetic||idle"
          : "synthetic||busy:active run or pending request",
      );
    },
  );

  it.each([
    { pending: { ...request, blocking: false }, state: "idle" },
    { pending: { ...request, blocking: true }, state: "busy:active run or pending request" },
    {
      pending: { ...request, kind: "approval", blocking: true },
      state: "busy:active run or pending request",
    },
    { pending: request, state: "busy:active run or pending request" },
  ])(
    "restarts past a pending request only when it is answered by message: $pending",
    ({ pending, state }) => {
      assert.equal(
        snapshotState({ status: "completed", activeRunId: null, pendingRuntimeRequest: pending }),
        `synthetic||${state}`,
      );
    },
  );

  it("keeps a running thread busy even when its question is answered by message", () => {
    assert.equal(
      snapshotState({
        status: "running",
        activeRunId: "run",
        pendingRuntimeRequest: { ...request, blocking: false },
      }),
      "synthetic||busy:active run or pending request",
    );
  });

  it("is valid bash without executing the deployment", () => {
    NodeChildProcess.execFileSync("/bin/bash", ["-n", scriptPath]);
  });

  it("requires a pinned source and explicit backup boundary", () => {
    assert.include(source, "--expected-commit");
    assert.include(source, "--backup-root");
    assert.include(source, "source commit is $actual, expected $EXPECTED_COMMIT");
    assert.include(source, "source checkout has uncommitted changes");
    assert.include(source, "t3codeCommitHash");
    assert.include(source, "cut -c1-12");
    assert.include(source, "grep -Eo");
    assert.notInclude(source, 'grep -Fq "$EXPECTED_COMMIT"');
    assert.include(source, "backup root is inside source checkout");
    assert.include(source, "source checkout is inside backup root");
  });

  it("uses scoped process ownership and consistent SQLite backup", () => {
    assert.include(source, "ps -axo pid=,command=");
    assert.include(source, 'row="${row#"${row%%[![:space:]]*}"}"');
    assert.include(source, "ps -axo pid=,ppid=");
    assert.include(source, "lsof -nP -t -iTCP:");
    assert.notInclude(source, "VACUUM INTO");
    assert.include(source, 'storage checkpoint "$T3_HOME/userdata/state.sqlite"');
    assert.include(source, 'storage verify "$RUN_DIR/t3-home/userdata/state.sqlite"');
    assert.include(source, 'storage snapshot "$db" "$out"');
    assert.include(source, "T3_HOME");
    assert.include(source, "APP_SUPPORT_PATH");
    assert.notMatch(source, /\b(?:pkill|pgrep|killall)\b/);
  });

  it("has recoverable app swap and API health gates", () => {
    assert.include(source, '"${T3CODE_PRESERVE_PENDING_REQUESTS:-0}" == 1');
    assert.include(source, "Pending preservation requires the exact pre-stop fingerprint guard");
    assert.include(source, "write_state ready-to-swap");
    assert.include(source, "write_state old-moved");
    assert.include(source, "write_state new-installed");
    assert.include(source, 'new="$app_parent/.$app_name.new.$RUN_ID.app"');
    assert.include(source, "failed-candidate-");
    assert.include(source, "/.well-known/t3/environment");
    assert.include(source, "/api/auth/session");
    assert.include(source, "t3 agent snapshot");
    assert.include(source, "projection_thread_sessions");
    assert.include(source, "projection_pending_approvals");
    assert.include(source, "pending_user_input_count");
    assert.include(source, '[[ ! -e "$db-wal" && ! -e "$db-shm" ]]');
    assert.include(source, '"file:$uri?immutable=1"');
    assert.include(source, "EXPECTED_ENVIRONMENT_ID");
    assert.include(source, "dry run complete: no files, processes, app/data");
    assert.include(source, '[[ -f "$STATE_PATH" ]] || return 0');
  });

  it("sets aside only the current database a failed first start created", () => {
    const helper = source.match(/set_aside_first_start_database\(\) \{[\s\S]*?\n\}/)?.[0];
    assert.isString(helper);
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-first-start-"));
    try {
      const userdata = NodePath.join(root, "userdata");
      NodeFS.mkdirSync(NodePath.join(userdata, ".v2-import-x"), { recursive: true });
      for (const name of [
        "state.sqlite",
        "state.sqlite-wal",
        "statev2.sqlite",
        "statev2.sqlite-wal",
        "statev2.sqlite-shm",
      ])
        NodeFS.writeFileSync(NodePath.join(userdata, name), name);
      const program = [
        "set -euo pipefail",
        helper,
        'set_aside_first_start_database "$1" "$2"',
        'printf "|"; set_aside_first_start_database "$1" "$2-again"',
      ].join("\n");
      const output = NodeChildProcess.execFileSync(
        bash,
        [
          "-c",
          program,
          "test",
          userdata.replaceAll("\\", "/"),
          NodePath.join(root, "aside").replaceAll("\\", "/"),
        ],
        { encoding: "utf8" },
      );
      assert.equal(output, "statev2.sqlite statev2.sqlite-wal statev2.sqlite-shm .v2-import-x |");
      assert.deepEqual(NodeFS.readdirSync(userdata).toSorted(), [
        "state.sqlite",
        "state.sqlite-wal",
      ]);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(root, "aside/statev2.sqlite"), "utf8"),
        "statev2.sqlite",
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("follows first-start migration progress through the database files", () => {
    const helper = source.match(/first_start_signature\(\) \{[\s\S]*?\n\}/)?.[0];
    assert.isString(helper);
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-first-start-"));
    const signature = () =>
      NodeChildProcess.execFileSync(
        bash,
        ["-c", `${helper}\nfirst_start_signature "$1"`, "test", root.replaceAll("\\", "/")],
        {
          encoding: "utf8",
        },
      );
    try {
      assert.equal(signature(), "");
      NodeFS.writeFileSync(NodePath.join(root, "statev2.sqlite"), "db");
      NodeFS.writeFileSync(NodePath.join(root, "statev2.sqlite-wal"), "w");
      const migrating = signature();
      assert.notEqual(migrating, "");
      assert.equal(signature(), migrating);
      NodeFS.appendFileSync(NodePath.join(root, "statev2.sqlite-wal"), "more");
      assert.notEqual(signature(), migrating);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds live downtime even for a first start and rolls that database aside", () => {
    assert.include(source, '[[ -e "$T3_HOME/userdata/statev2.sqlite" ]] || FIRST_V2_START=1');
    assert.include(source, 'if ! launch_verify "$first_mode"; then');
    assert.include(source, "(( limit <= 90 )) || limit=90");
    assert.include(source, "local deadline=$((SECONDS + limit))");
    assert.include(source, "LIVE_HEALTH_DEADLINE=$((SECONDS + 60))");
    const stage = source.indexOf('validate_app "$prepared" 1');
    const stop = source.indexOf('stop_existing "$old"');
    assert.isAbove(stage, 0);
    assert.isBelow(stage, stop);
    assert.isAbove(source.indexOf('mv "$prepared" "$new"'), stop);
    const storage = source.match(/storage\(\) \{[\s\S]*?\n\}/)?.[0];
    assert.isString(storage);
    const expired = NodeChildProcess.spawnSync(
      bash,
      [
        "-c",
        [
          "set -eu",
          storage,
          "SECONDS=10; LIVE_HEALTH_DEADLINE=9; STORAGE_HELPER=/must-not-run",
          "if storage capacity /unused; then exit 9; fi",
        ].join("\n"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(expired.status, 0, expired.stderr);
    assert.notInclude(expired.stderr, "/must-not-run");
    assert.include(source, '"$RUN_DIR/failed-first-start-database"');
    assert.match(source, /launch_previous\(\) \{[\s\S]*?\n    launch_verify\n/);
    assert.isBelow(
      source.indexOf('macos-release-preflight.py" --app'),
      source.indexOf('stop_existing "$old"'),
    );
  });

  it("launches through LaunchServices so saved connections stay readable", () => {
    assert.include(source, 'open -g -n -a "$APP_PATH" --env "T3CODE_HOME=$T3_HOME"');
    assert.notInclude(source, 'T3CODE_PORT="$SERVER_PORT" "$exe"');
  });

  it("executes a real dry-run without creating output or deployment state", () => {
    // The launcher is intentionally macOS-only. Run this integration check on
    // the target platform; static tests above still protect the contract on CI.
    if (NodeOS.type() !== "Darwin") return;

    const sourceRoot = NodePath.resolve(NodePath.dirname(scriptPath), "..");
    const temporaryRoot = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-macos-dry-run-"),
    );
    const backupRoot = NodePath.join(temporaryRoot, "backup-root");
    const artifactDir = NodePath.join(temporaryRoot, "artifact-output");
    const git = (args: string[]) =>
      NodeChildProcess.execFileSync("git", ["-C", sourceRoot, ...args], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      }).trim();
    const beforeStatus = git(["status", "--porcelain", "--untracked-files=normal"]);

    try {
      const result = NodeChildProcess.spawnSync(
        "/bin/bash",
        [
          scriptPath,
          "--dry-run",
          "--source-root",
          sourceRoot,
          "--expected-branch",
          git(["rev-parse", "--abbrev-ref", "HEAD"]),
          "--expected-commit",
          git(["rev-parse", "HEAD"]),
          "--backup-root",
          backupRoot,
          "--artifact-dir",
          artifactDir,
        ],
        { encoding: "utf8" },
      );

      if (beforeStatus.length === 0) {
        assert.equal(result.status, 0, result.stderr);
        assert.include(result.stdout, "dry run complete");
      } else {
        assert.notEqual(result.status, 0);
        assert.include(result.stderr, "source checkout has uncommitted changes");
      }
      assert.isFalse(NodeFS.existsSync(backupRoot));
      assert.isFalse(NodeFS.existsSync(artifactDir));
      assert.equal(git(["status", "--porcelain", "--untracked-files=normal"]), beforeStatus);
    } finally {
      NodeFS.rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });
});
