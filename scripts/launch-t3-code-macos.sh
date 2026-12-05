#!/bin/bash
# Safe macOS deployment for the packaged T3 Code app.
# Dry-run, prepare-only, and build-only never stop processes or touch live data.
set -euo pipefail
IFS=$'\n\t'
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
SOURCE_ROOT="$ROOT"; APP_PATH="/Applications/T3 Code (Alpha).app"
T3_HOME="${T3CODE_HOME:-$HOME/.t3}"
APP_SUPPORT_PATH="${T3CODE_APP_SUPPORT:-$HOME/Library/Application Support/t3code}"
BACKUP_ROOT=""; ARTIFACT_DIR=""; EXPECTED_BRANCH="${T3CODE_EXPECTED_BRANCH:-feat/t3-workers-prototype}"
EXPECTED_COMMIT="${T3CODE_EXPECTED_COMMIT:-}"; SERVER_PORT="${T3CODE_PORT:-3773}"
ARCH="${T3CODE_DESKTOP_ARCH:-}"; WAIT_SECONDS=90
DRY_RUN=0; PREPARE_ONLY=0; BUILD_ONLY=0; SKIP_BUILD=0
HEADLESS_ROLLBACK=0; NIGHTLY_V2=0; ROLLBACK_RUN=""
RUN_ID=""; RUN_DIR=""; LOG_PATH=/dev/null; STATE_PATH=""; STAGED_APP=""; PREVIOUS_APP=""
EXPECTED_ENVIRONMENT_ID=""
VP_PATH=""; declare -a OWNED_PIDS=()
STORAGE_HELPER="$(dirname -- "${BASH_SOURCE[0]}")/macos-storage.py"
release_recovery() {
  /usr/bin/python3 "$ROOT/scripts/macos-release-supervisor.py" "$@"
}
RESTART_OLD_ON_FAILURE=0
ROLLBACK_REQUIRED=0
LIVE_HEALTH_DEADLINE=0
# The first start on a new current database copies and migrates it before serving.
FIRST_START_WAIT_SECONDS=1800; FIRST_START_STALL_SECONDS=600; FIRST_V2_START=0
first_start_signature() {
  local userdata="$1" path out=""
  for path in "$userdata/statev2.sqlite" "$userdata/statev2.sqlite-wal" "$userdata"/.v2-import-*/snapshot.sqlite; do
    if [[ -e "$path" ]]; then out+="$path:$(stat -c '%s:%Y' "$path" 2>/dev/null || stat -f '%z:%m' "$path")|"; fi
  done
  printf '%s' "$out"
}
set_aside_first_start_database() {
  local userdata="$1" destination="$2" path name moved=""
  for path in "$userdata/statev2.sqlite" "$userdata/statev2.sqlite-wal" "$userdata/statev2.sqlite-shm" "$userdata"/.v2-import-*; do
    if [[ -e "$path" ]]; then
      name="$(basename "$path")"; (umask 077 && mkdir -p "$destination") || return 1; mv "$path" "$destination/$name" || return 1; moved+="$name "
    fi
  done
  printf '%s' "$moved"
}
storage() {
  local remaining
  if (( LIVE_HEALTH_DEADLINE > 0 )); then
    remaining=$((LIVE_HEALTH_DEADLINE - SECONDS)); (( remaining > 0 )) || return 1
    /usr/bin/python3 -c 'import subprocess,sys
try:
    sys.exit(subprocess.run(sys.argv[2:], timeout=int(sys.argv[1])).returncode)
except subprocess.TimeoutExpired:
    print("storage operation exceeded live downtime budget", file=sys.stderr)
    sys.exit(1)' "$remaining" /usr/bin/python3 "$STORAGE_HELPER" "$@"
  else
    /usr/bin/python3 "$STORAGE_HELPER" "$@"
  fi
}
space_gate() { storage capacity "$1" --allocation "${2:-1048576}" || fail "T3 space guard refused step; 20 GiB reserve required"; }

usage() {
  cat <<'HELP'

Usage: launch-t3-code-macos.sh --expected-commit <full-sha> --backup-root <dir> [options]
  --dry-run                 Validate/print only; no writes, builds, or process stops.
  --prepare-only            Locked install, checks, and build; no app install.
  --build-only              Prepare and package macOS artifact; no app install/launch.
  --source-root <dir>       Source checkout (default: this repository).
  --expected-branch <name>  Exact branch (default: feat/t3-workers-prototype).
  --expected-commit <sha>   Required exact 40-character source commit.
  --backup-root <dir>       Explicit backup root (required for deployment).
  --app-path <path>         Installed app (default: /Applications/T3 Code (Alpha).app).
  --t3-home <dir>           T3 home to preserve (default: ~/.t3).
  --app-support <dir>       Electron support data to preserve.
  --artifact-dir <dir>      Artifact output (default: unique directory under /tmp).
  --arch <arm64|x64>        Package architecture (default: host architecture).
  --port <number>           Server loopback port (default: 3773).
  --wait-seconds <15..600>  Health timeout (default and live maximum: 90).
  --skip-build              Use existing desktop/server bundles.
  --headless-rollback       Recover the old backend without opening its desktop.
  --nightly-v2              Rehearse the current database and verify a live scratch reply.
  --rollback-nightly <id>   Restore the verified build and database for this deployment.
  --help                    Show this help.
Nightly deployment applies migrations after the SQLite rehearsal and backup pass.
Rollback restores SQLite into the existing database file.
HELP
}
fail() { printf 'launch-t3-code-macos.sh: %s\n' "$*" >&2; exit 1; }
plan() { [[ "$DRY_RUN" -eq 1 ]] && printf 'PLAN %s\n' "$*" || printf '%s\n' "$*"; }
need() { [[ -n "${2:-}" ]] || fail "$1 requires a value"; printf '%s' "$2"; }

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift;; --prepare-only) PREPARE_ONLY=1; shift;;
    --build-only) BUILD_ONLY=1; shift;; --skip-build) SKIP_BUILD=1; shift;;
    --headless-rollback) HEADLESS_ROLLBACK=1; shift;;
    --nightly-v2) NIGHTLY_V2=1; shift;;
    --rollback-nightly) ROLLBACK_RUN="$(need "$1" "${2:-}")"; NIGHTLY_V2=1; shift 2;;
    --source-root) SOURCE_ROOT="$(need "$1" "${2:-}")"; shift 2;;
    --expected-branch) EXPECTED_BRANCH="$(need "$1" "${2:-}")"; shift 2;;
    --expected-commit) EXPECTED_COMMIT="$(need "$1" "${2:-}")"; shift 2;;
    --backup-root) BACKUP_ROOT="$(need "$1" "${2:-}")"; shift 2;;
    --app-path) APP_PATH="$(need "$1" "${2:-}")"; shift 2;;
    --t3-home) T3_HOME="$(need "$1" "${2:-}")"; shift 2;;
    --app-support) APP_SUPPORT_PATH="$(need "$1" "${2:-}")"; shift 2;;
    --artifact-dir) ARTIFACT_DIR="$(need "$1" "${2:-}")"; shift 2;;
    --arch) ARCH="$(need "$1" "${2:-}")"; shift 2;;
    --port) SERVER_PORT="$(need "$1" "${2:-}")"; shift 2;;
    --wait-seconds) WAIT_SECONDS="$(need "$1" "${2:-}")"; shift 2;;
    --help|-h) usage; exit 0;; *) fail "unknown option: $1 (use --help)";;
  esac
done
if [[ -n "$ROLLBACK_RUN" ]]; then
  [[ "$ROLLBACK_RUN" =~ ^[0-9]{8}-[0-9]{6}-[0-9]+$ ]] || fail "invalid nightly rollback run ID"
  (( PREPARE_ONLY == 0 && BUILD_ONLY == 0 )) || fail "rollback requires deployment mode"
fi
[[ "$(uname -s)" == Darwin ]] || fail "this workflow only runs on macOS"
[[ "$PREPARE_ONLY" -eq 0 || "$BUILD_ONLY" -eq 0 ]] || fail "choose one of --prepare-only/--build-only"
[[ "$EXPECTED_COMMIT" =~ ^[0-9a-fA-F]{40}$ ]] || fail "--expected-commit must be an exact 40-character SHA"
[[ "$SERVER_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( SERVER_PORT <= 65535 )) || fail "invalid --port"
[[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]] && (( WAIT_SECONDS >= 15 && WAIT_SECONDS <= 600 )) || fail "invalid --wait-seconds"
if [[ -z "$ARCH" ]]; then case "$(uname -m)" in arm64|aarch64) ARCH=arm64;; x86_64|amd64) ARCH=x64;; *) fail "pass --arch";; esac; fi
[[ "$ARCH" == arm64 || "$ARCH" == x64 ]] || fail "--arch must be arm64 or x64"

abs() { [[ "$1" == /* ]] && printf '%s' "$1" || printf '%s/%s' "$PWD" "$1"; }
SOURCE_ROOT="$(abs "$SOURCE_ROOT")"; APP_PATH="$(abs "$APP_PATH")"; T3_HOME="$(abs "$T3_HOME")"; APP_SUPPORT_PATH="$(abs "$APP_SUPPORT_PATH")"
[[ -z "$BACKUP_ROOT" ]] || BACKUP_ROOT="$(abs "$BACKUP_ROOT")"; [[ -z "$ARTIFACT_DIR" ]] || ARTIFACT_DIR="$(abs "$ARTIFACT_DIR")"
broad() { case "$1" in ""|/|/Users|/Applications|/Library|/System|/tmp|"$HOME") fail "$2 is an unsafe broad path: $1";; esac; }
real_dir() { [[ -d "$1" && ! -L "$1" ]] || fail "$2 is not a real directory: $1"; }
real_file() { [[ -f "$1" && ! -L "$1" ]] || fail "$2 is not a real file: $1"; }
same_or_below() { [[ "$1" == "$2" || "$1" == "$2/"* ]]; }
git_text() { git -C "$SOURCE_ROOT" "$@" 2>/dev/null || fail "git $* failed"; }

validate() {
  real_dir "$SOURCE_ROOT" "source checkout"; broad "$SOURCE_ROOT" "source checkout"
  real_file "$SOURCE_ROOT/package.json" "package manifest"; real_file "$SOURCE_ROOT/pnpm-lock.yaml" "lockfile"
  real_file "$SOURCE_ROOT/pnpm-workspace.yaml" "workspace manifest"; real_file "$SOURCE_ROOT/scripts/build-desktop-artifact.ts" "artifact builder"
  local git_root; git_root="$(git_text rev-parse --show-toplevel)"
  [[ "$(cd "$git_root" && pwd -P)" == "$SOURCE_ROOT" ]] || fail "source is not Git root"
  [[ "$(git_text rev-parse --abbrev-ref HEAD)" == "$EXPECTED_BRANCH" ]] || fail "source branch is not $EXPECTED_BRANCH"
  local actual al el; actual="$(git_text rev-parse HEAD)"; al="$(printf '%s' "$actual"|tr A-Z a-z)"; el="$(printf '%s' "$EXPECTED_COMMIT"|tr A-Z a-z)"
  [[ "$al" == "$el" ]] || fail "source commit is $actual, expected $EXPECTED_COMMIT"
  [[ -z "$(git -C "$SOURCE_ROOT" status --porcelain --untracked-files=normal)" ]] || fail "source checkout has uncommitted changes"
  broad "$APP_PATH" "installed app path"; [[ "$APP_PATH" == *.app && "$(dirname "$APP_PATH")" == /Applications ]] || fail "app must be directly under /Applications"
  broad "$T3_HOME" "T3 home"; broad "$APP_SUPPORT_PATH" "Electron support path"
  if [[ -n "$BACKUP_ROOT" ]]; then
    broad "$BACKUP_ROOT" "backup root"
    same_or_below "$BACKUP_ROOT" "$APP_PATH" && fail "backup root is inside app path"
    same_or_below "$BACKUP_ROOT" "$T3_HOME" && fail "backup root is inside T3 home"
    same_or_below "$BACKUP_ROOT" "$APP_SUPPORT_PATH" && fail "backup root is inside Electron support path"
    same_or_below "$T3_HOME" "$BACKUP_ROOT" && fail "T3 home is inside backup root"
    same_or_below "$APP_SUPPORT_PATH" "$BACKUP_ROOT" && fail "Electron support path is inside backup root"
    [[ "$BACKUP_ROOT" != /Applications/* ]] || fail "backup root must not be under /Applications"
    [[ "$BACKUP_ROOT" != "$SOURCE_ROOT" ]] || fail "backup root is source checkout"
    [[ "$BACKUP_ROOT" != "$SOURCE_ROOT/"* ]] || fail "backup root is inside source checkout"
    [[ "$SOURCE_ROOT" != "$BACKUP_ROOT/"* ]] || fail "source checkout is inside backup root"
  fi
  if [[ "$PREPARE_ONLY" -eq 0 && "$BUILD_ONLY" -eq 0 ]]; then
    [[ -n "$BACKUP_ROOT" ]] || fail "deployment requires explicit --backup-root"
  fi
}

vp_run() {
  local label="$1"; shift; plan "RUN $label: (cd $SOURCE_ROOT && vp $*)"
  [[ "$DRY_RUN" -eq 1 ]] && return
  if [[ "$1" != install && -f "$SOURCE_ROOT/node_modules/vite-plus/bin/vp" ]]; then
    (cd "$SOURCE_ROOT" && node "$SOURCE_ROOT/node_modules/vite-plus/bin/vp" "$@") >>"$LOG_PATH" 2>&1 || fail "$label failed; see $LOG_PATH"
  else
    (cd "$SOURCE_ROOT" && "$VP_PATH" "$@") >>"$LOG_PATH" 2>&1 || fail "$label failed; see $LOG_PATH"
  fi
}
prepare() {
  export VITE_OTIS_ENABLED=false VITE_OTIS_CALL_ENABLED=false
  if [[ "$NIGHTLY_V2" == 1 && -z "$ROLLBACK_RUN" ]]; then
    local tag
    tag="$(git_text show -s '--format=%(trailers:key=Upstream-Nightly,valueonly)' "$EXPECTED_COMMIT")"
    [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+$ ]] || fail "source commit lacks its upstream nightly tag"
    export T3CODE_DESKTOP_VERSION="${tag#v}" APP_VERSION="${tag#v}"
  fi
  [[ "$SKIP_BUILD" -eq 1 ]] && { plan "Skipping locked install/check/build (--skip-build)."; return; }
  vp_run "frozen dependency install" install --frozen-lockfile
  vp_run "workspace typecheck" run typecheck; vp_run "repository checks" check; vp_run "desktop/server build" run build:desktop
}
dirs() {
  RUN_ID="$(date -u +%Y%m%d-%H%M%S)-$$"; [[ -n "$ARTIFACT_DIR" ]] || ARTIFACT_DIR="${TMPDIR:-/tmp}/t3code-macos-artifacts-$RUN_ID"
  [[ -n "$BACKUP_ROOT" ]] || BACKUP_ROOT="${TMPDIR:-/tmp}/t3code-macos-backups"
  RUN_DIR="$BACKUP_ROOT/$RUN_ID"; STATE_PATH="$BACKUP_ROOT/.t3code-macos-deployment-state"; LOG_PATH="$RUN_DIR/deployment.log"
  [[ "$DRY_RUN" -eq 1 ]] && { plan "Would create $ARTIFACT_DIR and backup $RUN_DIR"; return; }
  broad "$ARTIFACT_DIR" "artifact directory"; broad "$BACKUP_ROOT" "backup root"
  [[ ! -e "$ARTIFACT_DIR" ]] || fail "artifact directory already exists; pass a fresh --artifact-dir"
  [[ ! -L "$ARTIFACT_DIR" && ! -L "$BACKUP_ROOT" ]] || fail "artifact or backup root is a symlink"
  mkdir -p "$ARTIFACT_DIR" "$RUN_DIR"; chmod 700 "$RUN_DIR"
  [[ ! -L "$ARTIFACT_DIR" && ! -L "$BACKUP_ROOT" ]] || fail "artifact or backup root is a symlink"
  : >"$LOG_PATH"; chmod 600 "$LOG_PATH"
}

bundle_exec() {
  local app="$1" plist="$1/Contents/Info.plist" name; real_file "$plist" "Info.plist"
  name="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$plist" 2>/dev/null || true)"; [[ -n "$name" ]] || fail "CFBundleExecutable missing"
  real_file "$app/Contents/MacOS/$name" "app executable"; [[ -x "$app/Contents/MacOS/$name" ]] || fail "app executable is not executable"
  printf '%s' "$app/Contents/MacOS/$name"
}
validate_app() {
  local app="$1"; local require_hash="${2:-0}"; real_dir "$app" "T3 app bundle"; [[ "$app" == *.app ]] || fail "not an app bundle"
  local exe; exe="$(bundle_exec "$app")"; real_file "$app/Contents/Resources/app.asar" "app archive"
  if [[ "$require_hash" -eq 1 ]]; then
    local expected_short matches actual match_count
    expected_short="$(printf '%s' "$EXPECTED_COMMIT" | cut -c1-12 | tr 'A-Z' 'a-z')"
    matches="$(strings "$app/Contents/Resources/app.asar" | grep -Eo '"t3codeCommitHash"[[:space:]]*:[[:space:]]*"[0-9a-fA-F]{12}"' || true)"
    match_count="$(printf '%s\n' "$matches" | sed '/^$/d' | wc -l | tr -d ' ')"
    [[ "$match_count" == 1 ]] || fail "app.asar must contain exactly one t3codeCommitHash metadata entry"
    actual="$(printf '%s\n' "$matches" | sed -E 's/.*:[[:space:]]*"([0-9a-fA-F]{12})"$/\1/')"
    [[ "$actual" == "$expected_short" ]] || fail "app.asar source commit prefix is $actual, expected $expected_short"
  fi
  printf '%s' "$exe"
}
roots() {
  local exe="$1" row pid command
  ps -axo pid=,command= | while IFS= read -r row; do
    row="${row#"${row%%[![:space:]]*}"}"
    pid="${row%% *}"; command="${row#"$pid"}"; command="${command#"${command%%[![:space:]]*}"}"; [[ "$pid" =~ ^[0-9]+$ ]] || continue
    case "$command" in "$exe"|"$exe "*)
      if [[ "$command" == "$exe $APP_PATH/Contents/Resources/app.asar/apps/server/dist/bin.mjs serve --mode web --base-dir $T3_HOME --host 127.0.0.1 --port $SERVER_PORT --no-browser" ]]; then printf '%s\n' "$pid"; continue; fi
      [[ "$command" == *" --type="* || "$command" == *" --process-type="* || "$command" == *"apps/server/dist"* || "$command" == *"--bootstrap-fd"* ]] || printf '%s\n' "$pid";; esac
  done
}
root() { local p candidate="" count=0; while read -r p; do [[ -z "$p" ]] || { candidate="$p"; count=$((count + 1)); }; done < <(roots "$1"); [[ "$count" -le 1 ]] || fail "found $count exact T3 app roots; refusing to choose one"; printf '%s' "$candidate"; }
alive() { kill -0 "$1" 2>/dev/null; }
in_owned() { local n="$1" p; for p in "${OWNED_PIDS[@]}"; do [[ "$p" == "$n" ]] && return; done; return 1; }
capture_tree() {
  local r="$1" changed=1 pid ppid; OWNED_PIDS=("$r")
  while [[ "$changed" -eq 1 ]]; do
    changed=0; while IFS=' ' read -r pid ppid; do
      [[ "$pid" =~ ^[0-9]+$ && "$ppid" =~ ^[0-9]+$ ]] || continue
      if in_owned "$ppid" && ! in_owned "$pid"; then OWNED_PIDS+=("$pid"); changed=1; fi
    done < <(ps -axo pid=,ppid=)
  done
}
listeners() { lsof -nP -t -iTCP:"$SERVER_PORT" -sTCP:LISTEN 2>/dev/null | sort -u || true; }
check_listeners() { local p; while read -r p; do [[ -z "$p" ]] || in_owned "$p" || fail "port $SERVER_PORT held by unrelated PID $p"; done < <(listeners); }
stop_tree() {
  if [[ "${1:-}" != recovery && -n "${T3CODE_PRESTOP_GUARD:-}" ]]; then /usr/bin/python3 "$T3CODE_PRESTOP_GUARD" --gate-only || fail "overnight idle gate changed"; fi
  if [[ "${1:-}" != recovery && "$DRY_RUN" -eq 0 && -n "${T3CODE_RELEASE_RECOVERY_MANIFEST:-}" ]]; then
    release_recovery capture-host "$T3CODE_RELEASE_RECOVERY_MANIFEST" || fail "Release lane inventory could not be captured"
  fi
  local p i live; [[ "${#OWNED_PIDS[@]}" -gt 0 ]] || return 0; plan "Stopping captured T3 PID ${OWNED_PIDS[0]} and its descendants."
  # Inventory and ownership checks run while the old app is still healthy.
  if [[ "${1:-}" != recovery ]]; then
    RESTART_OLD_ON_FAILURE=1
    LIVE_HEALTH_DEADLINE=$((SECONDS + 60))
  fi
  [[ "$DRY_RUN" -eq 1 ]] && return; kill -TERM "${OWNED_PIDS[0]}" 2>/dev/null || true
  for i in {1..10}; do live=0; for p in "${OWNED_PIDS[@]}"; do alive "$p" && live=1; done; [[ "$live" -eq 0 ]] && return; sleep 1; done
  for (( i=${#OWNED_PIDS[@]}-1; i>=0; i-- )); do p="${OWNED_PIDS[i]}"; alive "$p" && kill -KILL "$p" 2>/dev/null || true; done
  sleep 1; for p in "${OWNED_PIDS[@]}"; do alive "$p" && fail "captured PID $p did not stop"; done
  return 0
}
stop_existing() {
  local exe="$1" r p; r="$(root "$exe")"
  if [[ -z "$r" ]]; then while read -r p; do [[ -z "$p" ]] || fail "port $SERVER_PORT has no exact T3 owner (PID $p)"; done < <(listeners); OWNED_PIDS=(); return; fi
  capture_tree "$r"; check_listeners; stop_tree; [[ -z "$(root "$exe")" ]] || fail "exact app root remains"; while read -r p; do [[ -z "$p" ]] || fail "port remains occupied by PID $p"; done < <(listeners)
}
backup() {
  real_dir "$T3_HOME" "T3 home"; real_dir "$T3_HOME/userdata" "T3 userdata"
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    real_file "$T3_HOME/userdata/statev2.sqlite" "live SQLite database"
    plan "Copying the stopped SQLite database to $RUN_DIR/statev2.sqlite."
    storage snapshot "$T3_HOME/userdata/statev2.sqlite" "$RUN_DIR/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "SQLite rollback copy failed"
    verify_backup
    return
  fi
  plan "Backing up T3 home to $RUN_DIR/t3-home; live data stays in place."
  if [[ "${T3CODE_DEPLOY_CODE_ONLY:-0}" == 1 ]]; then
    mkdir -p "$RUN_DIR/t3-home/userdata"
  else
    storage clone "$T3_HOME" "$RUN_DIR/t3-home" >>"$LOG_PATH" 2>&1 || fail "T3 home APFS clone failed"
  fi
  local db="$T3_HOME/userdata/state.sqlite" out="$RUN_DIR/t3-home/userdata/state.sqlite"
  real_file "$db" "live SQLite database"
  if [[ "${T3CODE_DEPLOY_CODE_ONLY:-0}" == 1 ]]; then
    storage snapshot "$db" "$out" >>"$LOG_PATH" 2>&1 || fail "SQLite APFS snapshot failed"
    if [[ -e "$T3_HOME/userdata/statev2.sqlite" ]]; then
      storage snapshot "$T3_HOME/userdata/statev2.sqlite" "$RUN_DIR/t3-home/userdata/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "current SQLite APFS snapshot failed"
    fi
  fi
  if [[ "${T3CODE_DEPLOY_CODE_ONLY:-0}" != 1 && -d "$APP_SUPPORT_PATH" ]]; then plan "Backing up Electron support data with APFS clones."; storage clone "$APP_SUPPORT_PATH" "$RUN_DIR/application-support" >>"$LOG_PATH" 2>&1 || fail "Electron support APFS clone failed"; fi
}
verify_backup() {
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    storage verify "$RUN_DIR/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "SQLite rollback integrity check failed"
    return
  fi
  storage verify "$RUN_DIR/t3-home/userdata/state.sqlite" >>"$LOG_PATH" 2>&1 || fail "backup SQLite integrity_check failed"
  if [[ -e "$RUN_DIR/t3-home/userdata/statev2.sqlite" ]]; then
    storage verify "$RUN_DIR/t3-home/userdata/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "current backup SQLite integrity_check failed"
  fi
}
record_environment_identity() {
  local identity_path="$T3_HOME/userdata/environment-id"
  real_file "$identity_path" "environment identity"
  EXPECTED_ENVIRONMENT_ID="$(tr -d '\r\n' <"$identity_path")"
  [[ -n "$EXPECTED_ENVIRONMENT_ID" && "$EXPECTED_ENVIRONMENT_ID" != *[[:space:]]* ]] || fail "environment identity is empty or malformed"
  printf 'environment_id=%s\nrecorded_at=%s\n' "$EXPECTED_ENVIRONMENT_ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$RUN_DIR/environment-identity"
  chmod 600 "$RUN_DIR/environment-identity"
  plan "Recorded environment identity before restart."
}
sqlite_query() {
  local db="$1" statement="$2" result uri
  if ! result="$(sqlite3 -readonly -batch -noheader -separator '|' "$db" "$statement" 2>>"$LOG_PATH")"; then
    # A stopped WAL-mode database may have no sidecars, which SQLite refuses
    # to reopen with -readonly. Never ignore a WAL that could hold newer work.
    [[ ! -e "$db-wal" && ! -e "$db-shm" ]] || fail "read-only SQLite idle check query failed with WAL sidecars present; refusing to restart"
    uri="${db//%/%25}"; uri="${uri//\?/%3F}"; uri="${uri//\#/%23}"
    if ! result="$(sqlite3 -readonly -batch -noheader -separator '|' "file:$uri?immutable=1" "$statement" 2>>"$LOG_PATH")"; then
      fail "immutable SQLite idle check query failed; refusing to restart"
    fi
  fi
  printf '%s' "$result"
}
sqlite_columns() {
  local db="$1" table="$2"
  sqlite_query "$db" "PRAGMA table_info($table);" | awk -F'|' '{print $2}'
}
require_sqlite_columns() {
  local db="$1" table="$2" columns column
  shift 2; columns="$(sqlite_columns "$db" "$table")"
  [[ -n "$columns" ]] || fail "SQLite idle check cannot inspect $table schema; refusing to restart"
  for column in "$@"; do
    printf '%s\n' "$columns" | grep -Fxq "$column" || fail "SQLite idle check requires $table.$column; refusing to restart"
  done
}
sqlite_count() {
  local db="$1" statement="$2" result
  result="$(sqlite_query "$db" "$statement")"
  [[ "$result" =~ ^[0-9]+$ ]] || fail "SQLite idle check returned an uncertain count; refusing to restart"
  printf '%s' "$result"
}
sqlite_idle_gate() {
  local v2_present v2_busy current="$T3_HOME/userdata/statev2.sqlite"
  if [[ -e "$current" || -L "$current" ]]; then
    real_file "$current" "current SQLite database"
    require_sqlite_columns "$current" orchestration_v2_projection_runs status
    v2_busy="$(sqlite_count "$current" "SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE status IS NULL OR status NOT IN ('completed','interrupted','failed','cancelled','rolled_back');")"
    [[ "$v2_busy" == 0 ]] || fail "T3 has active or unknown current orchestration runs; refusing to restart"
  fi
  v2_present="$(sqlite_count "$T3_HOME/userdata/state.sqlite" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='orchestration_v2_projection_runs';")"
  if [[ "$v2_present" != 0 ]]; then
    require_sqlite_columns "$T3_HOME/userdata/state.sqlite" orchestration_v2_projection_runs status
    v2_busy="$(sqlite_count "$T3_HOME/userdata/state.sqlite" "SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE status IS NULL OR status NOT IN ('completed','interrupted','failed','cancelled','rolled_back');")"
    [[ "$v2_busy" == 0 ]] || fail "T3 has active or unknown current orchestration runs; refusing to restart"
  fi
  local db="$T3_HOME/userdata/state.sqlite" busy_sessions pending_approvals pending_inputs unknown_sessions unknown_approvals invalid_inputs
  real_file "$db" "live SQLite database"
  command -v sqlite3 >/dev/null || fail "sqlite3 is required for the read-only idle fallback"
  require_sqlite_columns "$db" projection_thread_sessions thread_id status active_turn_id
  require_sqlite_columns "$db" projection_pending_approvals request_id thread_id status
  require_sqlite_columns "$db" projection_threads thread_id pending_user_input_count
  unknown_sessions="$(sqlite_count "$db" "SELECT COUNT(*) FROM projection_thread_sessions WHERE status IS NULL OR status NOT IN ('idle','starting','running','ready','interrupted','stopped','error');")"
  [[ "$unknown_sessions" == 0 ]] || fail "SQLite idle check found an unknown session status; refusing to restart"
  unknown_approvals="$(sqlite_count "$db" "SELECT COUNT(*) FROM projection_pending_approvals WHERE status IS NULL OR status NOT IN ('pending','resolved','stale');")"
  [[ "$unknown_approvals" == 0 ]] || fail "SQLite idle check found an unknown approval status; refusing to restart"
  invalid_inputs="$(sqlite_count "$db" "SELECT COUNT(*) FROM projection_threads WHERE pending_user_input_count IS NULL OR pending_user_input_count < 0;")"
  [[ "$invalid_inputs" == 0 ]] || fail "SQLite idle check found an invalid pending-input count; refusing to restart"
  busy_sessions="$(sqlite_count "$db" "SELECT COUNT(*) FROM projection_thread_sessions WHERE status IN ('starting','running') OR active_turn_id IS NOT NULL;")"
  pending_approvals="$(sqlite_count "$db" "SELECT COUNT(*) FROM projection_pending_approvals WHERE status = 'pending';")"
  pending_inputs="$(sqlite_count "$db" "SELECT COUNT(*) FROM projection_threads WHERE pending_user_input_count > 0;")"
  [[ "$busy_sessions" == 0 ]] || fail "T3 has active or starting turns; refusing to restart"
  [[ "$pending_approvals" == 0 ]] || fail "T3 has pending approvals; refusing to restart"
  [[ "$pending_inputs" == 0 ]] || fail "T3 has pending user input; refusing to restart"
  plan "Read-only SQLite idle check passed (sessions, approvals, and user input are clear)."
}
agent_snapshot() {
  local -a command_path=()
  local output parsed environment_id next_offset state offset=0 previous_offset=-1 stderr_path
  if ! command -v node >/dev/null 2>&1; then
    return 2
  elif command -v t3 >/dev/null 2>&1; then
    command_path=("$(command -v t3)" agent snapshot --base-dir "$T3_HOME")
  elif [[ -f "$SOURCE_ROOT/apps/server/src/bin.ts" ]] && command -v node >/dev/null 2>&1; then
    command_path=("$(command -v node)" "$SOURCE_ROOT/apps/server/src/bin.ts" agent snapshot --base-dir "$T3_HOME")
  else
    return 2
  fi
  while :; do
    stderr_path="$RUN_DIR/agent-snapshot-$offset.stderr"
    if ! output="$("${command_path[@]}" --offset "$offset" 2>"$stderr_path")"; then
      return 2
    fi
    if ! parsed="$(printf '%s' "$output" | node -e '
      const fs = require("node:fs");
      let snapshot;
      try { snapshot = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(2); }
      if (!snapshot || typeof snapshot.environmentId !== "string" || snapshot.environmentId.length === 0 ||
          !Array.isArray(snapshot.threads) || !snapshot.listPage ||
          typeof snapshot.threadCount !== "number" || snapshot.threadCount < 0) process.exit(2);
      const statuses = new Set(["idle", "starting", "running", "ready", "interrupted", "stopped", "error"]);
      let state = "idle";
      for (const thread of snapshot.threads) {
        if (!thread || typeof thread !== "object") process.exit(2);
        if ("activeRunId" in thread) {
          if (!["preparing", "queued", "starting", "running", "waiting", "idle", "completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(thread.status)) process.exit(2);
          // A question answered by a new message survives restart; a live request needs its process.
          if (["preparing", "queued", "starting", "running", "waiting"].includes(thread.status) ||
              thread.activeRunId !== null ||
              (thread.pendingRuntimeRequest !== null && thread.pendingRuntimeRequest.blocking !== false)) state = "busy:active run or pending request";
          continue;
        }
        if (thread.hasPendingApprovals !== true && thread.hasPendingApprovals !== false) process.exit(2);
        if (thread.hasPendingUserInput !== true && thread.hasPendingUserInput !== false) process.exit(2);
        if (thread.sessionStatus !== undefined && !statuses.has(thread.sessionStatus)) process.exit(2);
        if (thread.activeTurnId !== undefined && thread.activeTurnId !== null) state = "busy:active turn";
        if (thread.sessionStatus === "starting" || thread.sessionStatus === "running") state = "busy:session " + thread.sessionStatus;
        if (thread.latestTurn !== undefined && thread.latestTurn !== null) {
          if (!thread.latestTurn || typeof thread.latestTurn !== "object" ||
              !["running", "interrupted", "completed", "error"].includes(thread.latestTurn.state)) process.exit(2);
          if (thread.latestTurn.state === "running") state = "busy:running turn";
        }
        if (thread.hasPendingApprovals) state = "busy:pending approval";
        if (thread.hasPendingUserInput) state = "busy:pending user input";
      }
      const next = snapshot.listPage.nextOffset;
      if (next !== null && (!Number.isInteger(next) || next < 0)) process.exit(2);
      process.stdout.write(snapshot.environmentId + "|" + (next === null ? "" : String(next)) + "|" + state);
    ')"; then
      return 2
    fi
    environment_id="${parsed%%|*}"; parsed="${parsed#*|}"; next_offset="${parsed%%|*}"; state="${parsed#*|}"
    [[ "$environment_id" == "$EXPECTED_ENVIRONMENT_ID" ]] || return 3
    [[ "$state" == idle ]] || { printf 't3 agent snapshot reports %s\n' "$state" >&2; return 1; }
    [[ -z "$next_offset" ]] && { plan "t3 agent snapshot idle gate passed across all pages."; return 0; }
    [[ "$next_offset" =~ ^[0-9]+$ && "$next_offset" -gt "$offset" && "$next_offset" -gt "$previous_offset" ]] || return 2
    previous_offset="$offset"; offset="$next_offset"
  done
}
nightly_agent() {
  local action="$1" exe
  exe="$(bundle_exec "$APP_PATH")"
  node "$SOURCE_ROOT/scripts/t3-macos-nightly-gates.mjs" "$action" "$exe" \
    "$APP_PATH/Contents/Resources/app.asar/apps/server/dist/bin.mjs" "$T3_HOME" "$EXPECTED_ENVIRONMENT_ID"
}
restore_nightly_database() {
  node "$SOURCE_ROOT/scripts/t3-database-rehearsal.mjs" restore "$RUN_DIR/statev2.sqlite" \
    "$T3_HOME/userdata/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "SQLite rollback restore failed"
}
idle_gate() {
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    nightly_agent idle >>"$LOG_PATH" 2>&1 || fail "Authenticated T3 idle check failed"
    return
  fi
  if [[ -n "${T3CODE_GUARD_MANIFEST:-}" ]] && /usr/bin/python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("active_checkpoint") is True else 1)' "$T3CODE_GUARD_MANIFEST"; then
    /usr/bin/python3 "$SOURCE_ROOT/scripts/macos-activation-guard.py" --gate-only || fail "active checkpoint identity gate failed"
    return
  fi
  if [[ "${T3CODE_PRESERVE_PENDING_REQUESTS:-0}" == 1 ]]; then
    [[ -n "${T3CODE_PRESTOP_GUARD:-}" ]] || fail "Pending preservation requires the exact pre-stop fingerprint guard"
    /usr/bin/python3 "$T3CODE_PRESTOP_GUARD" --gate-only || fail "Current turn or pending fingerprint blocks restart"
    return 0
  fi
  local snapshot_status current="$T3_HOME/userdata/statev2.sqlite" busy
  while :; do
    if [[ "${T3CODE_WAIT_FOR_IDLE:-0}" == 1 && -f "$current" ]]; then
      busy="$(sqlite_count "$current" "SELECT (EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE status IS NULL OR status NOT IN ('completed','interrupted','failed','cancelled','rolled_back'))) OR (EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE status='pending' AND json_extract(payload_json,'$.responseCapability.type') IS NOT 'message'));")"
      if [[ "$busy" != 0 ]]; then sleep 20; continue; fi
    fi
    if agent_snapshot; then sqlite_idle_gate; return 0; else snapshot_status=$?; fi
    if [[ "$snapshot_status" == 1 && "${T3CODE_WAIT_FOR_IDLE:-0}" == 1 ]]; then sleep 20; continue; fi
    break
  done
  case "$snapshot_status" in
    1) fail "T3 is not idle; refusing to stop or restart the app";;
    3) fail "running T3 environment identity differs from the recorded identity; refusing to restart";;
    *) plan "t3 agent snapshot is unavailable or incompatible; using the documented read-only SQLite fallback."; sqlite_idle_gate;;
  esac
}
backup_app() {
  [[ -d "$APP_PATH" && ! -L "$APP_PATH" ]] || fail "installed app is absent or a symlink"; mkdir -p "$RUN_DIR/installed-app"
  plan "Backing up installed app with APFS clones"; mkdir -p "$RUN_DIR/installed-app"; storage clone "$APP_PATH" "$RUN_DIR/installed-app/$(basename "$APP_PATH")" >>"$LOG_PATH" 2>&1 || fail "app APFS clone failed"
  shasum -a 256 "$APP_PATH/Contents/Resources/app.asar" >"$RUN_DIR/installed-app/app.asar.sha256" || fail "app checksum failed"
}
write_state() {
  local phase="$1" tmp="$STATE_PATH.tmp.$$"; printf 'phase=%s\napp_path=%s\nstaged_app=%s\nprevious_app=%s\nrun_dir=%s\nnightly_v2=%s\n' "$phase" "$APP_PATH" "$STAGED_APP" "$PREVIOUS_APP" "$RUN_DIR" "$NIGHTLY_V2" >"$tmp"
  chmod 600 "$tmp"; mv -f "$tmp" "$STATE_PATH"; sync
}
state_value() { awk -F= -v key="$1" '$1 == key {sub(/^[^=]*=/, ""); print; exit}' "${2:-$STATE_PATH}"; }
recover() {
  [[ -f "$STATE_PATH" ]] || return 0; [[ "$DRY_RUN" -eq 0 ]] || { plan "Would recover $STATE_PATH"; return; }
  local a s p r phase exe rt app_parent app_name new_prefix previous_prefix
  a="$(state_value app_path)"; s="$(state_value staged_app)"; p="$(state_value previous_app)"; r="$(state_value run_dir)"; phase="$(state_value phase)"
  app_parent="$(dirname "$APP_PATH")"; app_name="$(basename "$APP_PATH" .app)"
  new_prefix="$app_parent/.$app_name.new."; previous_prefix="$app_parent/.$app_name.previous."
  [[ "$a" == "$APP_PATH" && "$s" == "$new_prefix"*.app && "$p" == "$previous_prefix"*.app && "$r" == "$BACKUP_ROOT/"* ]] || fail "deployment state is not for this exact app/backup"
  real_dir "$r" "deployment backup run directory"
  if [[ "$NIGHTLY_V2" == 1 && "$(state_value nightly_v2)" != 1 ]]; then
    fail "An existing deployment needs recovery before the copy-only nightly can start"
  fi
  if [[ "$phase" == accepted ]]; then
    if [[ "$(state_value nightly_v2)" == 1 ]]; then
      cp -p "$STATE_PATH" "$r/accepted-state"; rm -f "$STATE_PATH"
      plan "Previous app and SQLite rollback retained."; return
    fi
    storage retire "$r" "$p" --app "$APP_PATH" >>"$LOG_PATH" 2>&1 || fail "accepted rollback retirement remains held; app unchanged"
    rm -f "$STATE_PATH"; plan "Finished accepted rollback retirement; running app unchanged."; return
  fi
  record_environment_identity
  local current_run="$RUN_DIR" environment_body actual_environment_id preserve_database
  preserve_database="$(state_value preserve_database)"
  RUN_DIR="$r"
  if [[ -d "$APP_PATH" ]] && verify_restored_app && curl --fail --silent --max-time 3 "http://127.0.0.1:$SERVER_PORT/api/health" >/dev/null && environment_body="$(curl --fail --silent --max-time 3 "http://127.0.0.1:$SERVER_PORT/.well-known/t3/environment")" && actual_environment_id="$(environment_id_from_json "$environment_body")" && [[ "$actual_environment_id" == "$EXPECTED_ENVIRONMENT_ID" ]]; then
    RUN_DIR="$current_run"; rm -f "$STATE_PATH"; plan "Known-good backup is already restored and healthy; app unchanged."; return
  fi
  RUN_DIR="$current_run"
  if [[ -d "$APP_PATH" ]]; then exe="$(bundle_exec "$APP_PATH")"; else exe="$(bundle_exec "$p")"; fi
  rt="$(root "$exe")"
  if [[ -n "$rt" ]]; then
    if [[ "$(state_value nightly_v2)" == 1 ]]; then nightly_agent idle >>"$LOG_PATH" 2>&1 || fail "Current T3 is busy or its idle status is unavailable"; fi
    capture_tree "$rt"; check_listeners; stop_tree recovery
  fi
  if [[ "$(state_value nightly_v2)" == 1 && "$phase" == new-installed ]]; then
    if [[ -n "$preserve_database" && ! -e "$preserve_database" ]]; then
      [[ "$preserve_database" == "$BACKUP_ROOT/"*/statev2.sqlite ]] || fail "invalid rollback preservation path"
      real_dir "$(dirname "$preserve_database")" "rollback preservation run"
      if ! storage snapshot "$T3_HOME/userdata/statev2.sqlite" "$preserve_database" >>"$LOG_PATH" 2>&1; then
        if launch_verify >>"$LOG_PATH" 2>&1; then rm -f "$STATE_PATH"; fi
        fail "Could not save the latest database before restoring. See $LOG_PATH"
      fi
    fi
    if [[ -n "$preserve_database" ]]; then
      real_file "$preserve_database" "latest database copy"
      storage verify "$preserve_database" >>"$LOG_PATH" 2>&1 || fail "latest database copy failed verification"
    fi
    RUN_DIR="$r"; restore_nightly_database; RUN_DIR="$current_run"
  fi
  case "$phase" in
    ready-to-swap) if [[ ! -d "$APP_PATH" ]]; then [[ -d "$p" ]] || fail "target and previous app are missing"; mv "$p" "$APP_PATH"; fi;;
    old-moved|new-installed)
      if [[ -d "$APP_PATH" ]]; then mv "$APP_PATH" "$r/recovery-failed-$(basename "$APP_PATH")"; fi
      [[ -d "$p" ]] || fail "previous app missing"; mv "$p" "$APP_PATH";;
    rolled-back) [[ -d "$APP_PATH" ]] || { [[ -d "$p" ]] || fail "previous app missing"; mv "$p" "$APP_PATH"; };;
    *) fail "unknown deployment phase $phase";; esac
  RUN_DIR="$r"; verify_restored_app || fail "restored backup checksum differs"; launch_previous || fail "interrupted swap recovery health verification failed"; RUN_DIR="$current_run"
  rm -f "$STATE_PATH"; plan "Recovered interrupted swap; previous app restored and healthy."
}
extract_app() {
  local z="" p n=0 app="" apps=0; while read -r p; do [[ -z "$p" ]] || { z="$p"; n=$((n+1)); }; done < <(find "$ARTIFACT_DIR" -maxdepth 1 -type f -name '*.zip' -print)
  [[ "$n" -eq 1 ]] || fail "expected one artifact ZIP; found $n"; local x="$ARTIFACT_DIR/extracted" size
  size="$(/usr/bin/python3 -c 'import sys,zipfile; print(sum(x.file_size for x in zipfile.ZipFile(sys.argv[1]).infolist()))' "$z")"
  space_gate "$ARTIFACT_DIR" "$size"; mkdir -p "$x"; ditto -x -k "$z" "$x" >>"$LOG_PATH" 2>&1 || fail "artifact extraction failed"
  while read -r p; do [[ -z "$p" ]] || { app="$p"; apps=$((apps+1)); }; done < <(find "$x" -type d -name '*.app' -prune -print)
  [[ "$apps" -eq 1 ]] || fail "expected one app in ZIP; found $apps"; STAGED_APP="$app"; validate_app "$STAGED_APP" 1 >/dev/null
}
package_app() {
  if [[ -n "${T3CODE_PREPARED_APP:-}" ]]; then STAGED_APP="$T3CODE_PREPARED_APP"; validate_app "$STAGED_APP" 1 >/dev/null; return; fi
  if [[ "$DRY_RUN" -eq 1 ]]; then plan "Would create artifact directory $ARTIFACT_DIR"; vp_run "macOS DMG/ZIP packaging" run dist:desktop:artifact --platform mac --target dmg --arch "$ARCH" --output-dir "$ARTIFACT_DIR" --skip-build; return; fi
  mkdir -p "$ARTIFACT_DIR"; vp_run "macOS DMG/ZIP packaging" run dist:desktop:artifact --platform mac --target dmg --arch "$ARCH" --output-dir "$ARTIFACT_DIR" --skip-build; extract_app
}
environment_id_from_json() {
  local body="$1" identity
  identity="$(printf '%s' "$body" | tr -d '\r\n' | LC_ALL=C sed -nE 's/.*"environmentId"[[:space:]]*:[[:space:]]*"([^"\\]+)".*/\1/p')"
  [[ -n "$identity" && "$identity" != *[[:space:]]* ]] || return 1
  printf '%s' "$identity"
}
launch_verify() {
  local mode="${1:-}" limit="$WAIT_SECONDS" signature="" last_signature="" changed=0
  (( limit <= 90 )) || limit=90
  [[ "$mode" == first-start ]] && last_signature="$(first_start_signature "$T3_HOME/userdata")"
  local exe root_pid i log environment_body actual_environment_id session_body; exe="$(validate_app "$APP_PATH")"; log="$RUN_DIR/runtime-$(date -u +%Y%m%d-%H%M%S).log"; plan "Launching $exe with T3CODE_HOME=$T3_HOME and T3CODE_PORT=$SERVER_PORT."
  [[ "$DRY_RUN" -eq 1 ]] && return
  # Launch through LaunchServices so the app runs in the user's GUI session. A child of an SSH
  # shell cannot reach the login keychain, so Electron safeStorage fails to decrypt the saved
  # connection catalog and remote environments silently disappear until a manual relaunch.
  env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS -u T3CODE_BOOTSTRAP_FD -u T3CODE_DESKTOP_BOOTSTRAP_FD -u T3CODE_PARENT_PID -u VITE_DEV_SERVER_URL -u VITE_HTTP_URL -u VITE_WS_URL open -g -n -a "$APP_PATH" --env "T3CODE_HOME=$T3_HOME" --env "T3CODE_PORT=$SERVER_PORT" --env "T3CODE_BACKGROUND_LAUNCH=1" --stdout "$log" --stderr "$log" || { printf 'LaunchServices could not open %s\n' "$APP_PATH" >&2; return 1; }
  local started=$SECONDS
  local deadline=$((SECONDS + limit))
  if (( LIVE_HEALTH_DEADLINE > 0 && LIVE_HEALTH_DEADLINE < deadline )); then deadline="$LIVE_HEALTH_DEADLINE"; fi
  for ((i=0; SECONDS<deadline; i++)); do root_pid="$(root "$exe")"
    if [[ -n "$root_pid" ]]; then
      capture_tree "$root_pid"; check_listeners
      if environment_body="$(curl --fail --silent --show-error --max-time 5 "http://127.0.0.1:$SERVER_PORT/.well-known/t3/environment" 2>>"$log")" && actual_environment_id="$(environment_id_from_json "$environment_body")"; then
        if [[ "$actual_environment_id" == "$EXPECTED_ENVIRONMENT_ID" ]] && session_body="$(curl --fail --silent --show-error --max-time 5 "http://127.0.0.1:$SERVER_PORT/api/auth/session" 2>>"$log")" && [[ -n "$session_body" ]] && curl --fail --silent --max-time 5 "http://127.0.0.1:$SERVER_PORT/api/health" >/dev/null; then
          check_listeners; printf 'health passed: PID %s, environment identity and auth/session APIs on 127.0.0.1:%s\n' "$root_pid" "$SERVER_PORT"
          if [[ -n "${T3CODE_RELEASE_RECOVERY_MANIFEST:-}" ]]; then
            release_recovery mark-health "$T3CODE_RELEASE_RECOVERY_MANIFEST" || printf 'early recovery health signal held; final recovery remains pending\n' >&2
          fi
          return 0
        fi
      fi
    fi
    if [[ "$mode" == first-start ]]; then
      signature="$(first_start_signature "$T3_HOME/userdata")"
      if [[ "$signature" != "$last_signature" ]]; then last_signature="$signature"; changed="$i"
      elif (( i - changed >= FIRST_START_STALL_SECONDS )); then
        printf 'first start stopped making database progress after %s seconds; see %s\n' "$i" "$log" >&2; return 1
      fi
    fi
    sleep 1
  done; printf 'app did not pass API health after %s seconds (effective budget %s seconds); see %s\n' "$((SECONDS - started))" "$((deadline - started))" "$log" >&2; return 1
}
launch_previous() {
  LIVE_HEALTH_DEADLINE=0; WAIT_SECONDS=30
  if [[ "$HEADLESS_ROLLBACK" -eq 1 ]]; then
    local exe; exe="$(validate_app "$APP_PATH")"
    /usr/bin/python3 "$SOURCE_ROOT/scripts/macos-headless-backend.py" --executable "$exe" \
      --entry "$APP_PATH/Contents/Resources/app.asar/apps/server/dist/bin.mjs" \
      --home "$T3_HOME" --port "$SERVER_PORT" --environment-id "$EXPECTED_ENVIRONMENT_ID" \
      --wait-seconds "$WAIT_SECONDS" || return $?
    if [[ -n "${T3CODE_RELEASE_RECOVERY_MANIFEST:-}" ]]; then
      release_recovery mark-health "$T3CODE_RELEASE_RECOVERY_MANIFEST" || printf 'early recovery health signal held; final recovery remains pending\n' >&2
    fi
  else
    launch_verify
  fi
}
verify_restored_app() {
  local expected actual
  expected="$(awk '{print $1}' "$RUN_DIR/installed-app/app.asar.sha256")"
  actual="$(shasum -a 256 "$APP_PATH/Contents/Resources/app.asar" | awk '{print $1}')"
  [[ -n "$expected" && "$actual" == "$expected" ]]
}
rollback() {
  # The old listener is already stopped. Its admission fingerprint cannot gate recovery.
  local exe rt failed aside_failed=0; WAIT_SECONDS=30; LIVE_HEALTH_DEADLINE=0
  if [[ -d "$APP_PATH" ]]; then
    exe="$(bundle_exec "$APP_PATH")"; rt="$(root "$exe")"
    if [[ -n "$rt" ]]; then
      if [[ "$NIGHTLY_V2" == 1 && "$(state_value phase)" == new-installed ]]; then
        nightly_agent idle >>"$LOG_PATH" 2>&1 || fail "Current T3 is busy or its idle status is unavailable"
      fi
      capture_tree "$rt"; check_listeners; stop_tree recovery
    fi
  fi
  if [[ "$NIGHTLY_V2" == 1 && "$(state_value phase)" == new-installed ]]; then
    restore_nightly_database
  fi
  # The old app keeps writing state.sqlite, so a later first start must copy it afresh.
  if [[ "$NIGHTLY_V2" == 0 && "$FIRST_V2_START" == 1 ]]; then
    local moved
    if moved="$(set_aside_first_start_database "$T3_HOME/userdata" "$RUN_DIR/failed-first-start-database")"; then
      printf 'set aside failed first-start database: %s\n' "$moved" >>"$LOG_PATH"
    else aside_failed=1; fi
  fi
  failed="$RUN_DIR/failed-candidate-$(basename "$APP_PATH")"; [[ ! -e "$failed" ]] || fail "rollback destination exists"
  if [[ -d "$PREVIOUS_APP" ]]; then
    [[ ! -d "$APP_PATH" ]] || mv "$APP_PATH" "$failed"
    mv "$PREVIOUS_APP" "$APP_PATH"
  elif ! verify_restored_app; then
    [[ ! -d "$APP_PATH" ]] || mv "$APP_PATH" "$failed"
    ditto "$RUN_DIR/installed-app/$(basename "$APP_PATH")" "$APP_PATH" || fail "backup app restoration failed"
  fi
  verify_restored_app || fail "restored app checksum differs from known-good backup"
  write_state rolled-back; launch_previous || fail "rollback health verification failed"; rm -f "$STATE_PATH"; ROLLBACK_REQUIRED=0; printf 'rollback passed; failed candidate retained at %s\n' "$failed"
  [[ "$aside_failed" == 0 ]] || fail "could not set aside the failed first-start database; reconcile $T3_HOME/userdata"
}
deployment_exit() {
  local status=$?
  trap - EXIT
  if [[ "$ROLLBACK_REQUIRED" == 1 ]]; then
    rollback >>"$LOG_PATH" 2>&1 || { printf 'backup recovery failed; see %s\n' "$LOG_PATH" >&2; return 1; }
  elif [[ "$RESTART_OLD_ON_FAILURE" == 1 ]]; then
    launch_previous >>"$LOG_PATH" 2>&1 || { printf 'old backend recovery failed; see %s\n' "$LOG_PATH" >&2; return 1; }
  fi
  return "$status"
}
deploy() {
  [[ -d "$APP_PATH" ]] || fail "installed app missing; refusing deployment"; local old new app_parent app_name
  storage startup "$T3_HOME/userdata" >>"$LOG_PATH" 2>&1 || fail "first-launch database copy would cross the 20 GiB floor"
  old="$(validate_app "$APP_PATH")"; record_environment_identity; space_gate "$T3_HOME"
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    real_file "$T3_HOME/userdata/statev2.sqlite" "current SQLite database"
    local database_bytes wal_bytes=0
    database_bytes="$(stat -f %z "$T3_HOME/userdata/statev2.sqlite")"
    if [[ -e "$T3_HOME/userdata/statev2.sqlite-wal" ]]; then
      real_file "$T3_HOME/userdata/statev2.sqlite-wal" "current SQLite write-ahead log"
      wal_bytes="$(stat -f %z "$T3_HOME/userdata/statev2.sqlite-wal")"
    fi
    space_gate "$RUN_DIR" "$((database_bytes + wal_bytes))"
    mkdir -m 700 "$RUN_DIR/preflight"
    node "$SOURCE_ROOT/scripts/t3-database-rehearsal.mjs" backup "$T3_HOME/userdata/statev2.sqlite" "$RUN_DIR/preflight/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "online SQLite backup failed"
    node "$SOURCE_ROOT/scripts/t3-database-rehearsal.mjs" electron "$(bundle_exec "$STAGED_APP")" \
      "$STAGED_APP/Contents/Resources/app.asar/apps/server/dist/bin.mjs" "$RUN_DIR/preflight" >>"$LOG_PATH" 2>&1 || fail "candidate SQLite rehearsal failed"
    space_gate "$RUN_DIR"
  else
    /usr/bin/python3 "$SOURCE_ROOT/scripts/macos-release-preflight.py" --app "$STAGED_APP" --home "$T3_HOME" --output "$RUN_DIR/preflight" || fail "candidate preflight failed; live app unchanged"
  fi
  # Prepare immutable bundle bytes while the old app still serves requests. The
  # private stage stays with this run on an idle refusal or interrupted prep.
  local prepared="$RUN_DIR/staged/$(basename "$APP_PATH")"
  app_parent="$(dirname "$APP_PATH")"; app_name="$(basename "$APP_PATH" .app)"
  PREVIOUS_APP="$app_parent/.$app_name.previous.$RUN_ID.app"; new="$app_parent/.$app_name.new.$RUN_ID.app"
  [[ ! -e "$PREVIOUS_APP" && ! -e "$new" ]] || fail "app staging path exists"
  [[ "$(stat -f %d "$RUN_DIR")" == "$(stat -f %d "$app_parent")" ]] || fail "candidate stage must share the installed app volume"
  mkdir -m 700 "$RUN_DIR/staged"
  storage clone "$STAGED_APP" "$prepared" >>"$LOG_PATH" 2>&1 || fail "candidate staging APFS clone failed"
  validate_app "$prepared" 1 >/dev/null
  idle_gate; backup_app; idle_gate
  trap deployment_exit EXIT
  storage startup "$T3_HOME/userdata" >>"$LOG_PATH" 2>&1 || fail "first-launch database copy would cross the 20 GiB floor"
  if [[ "$NIGHTLY_V2" == 0 && -n "${T3CODE_GUARD_MANIFEST:-}" ]]; then
    /usr/bin/python3 "$SOURCE_ROOT/scripts/macos-active-checkpoint.py" --prepare >>"$LOG_PATH" 2>&1 || fail "active checkpoint preparation failed"
  fi
  stop_existing "$old"
  if [[ "$NIGHTLY_V2" == 0 && "${T3CODE_DEPLOY_CODE_ONLY:-0}" != 1 ]]; then
    storage checkpoint "$T3_HOME/userdata/state.sqlite" >>"$LOG_PATH" 2>&1 || fail "quiescent SQLite checkpoint failed"
    if [[ -e "$T3_HOME/userdata/statev2.sqlite" ]]; then
      storage checkpoint "$T3_HOME/userdata/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "current quiescent SQLite checkpoint failed"
    fi
  fi
  backup; space_gate "$T3_HOME"
  [[ ! -e "$PREVIOUS_APP" && ! -e "$new" ]] || fail "app staging path exists"
  mv "$prepared" "$new"; STAGED_APP="$new"; write_state ready-to-swap
  RESTART_OLD_ON_FAILURE=0; ROLLBACK_REQUIRED=1
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    real_file "$T3_HOME/userdata/statev2.sqlite" "live SQLite database"
  else
    [[ -e "$T3_HOME/userdata/statev2.sqlite" ]] || FIRST_V2_START=1
  fi
  mv "$APP_PATH" "$PREVIOUS_APP"; write_state old-moved; mv "$STAGED_APP" "$APP_PATH"; write_state new-installed
  local first_mode=""; [[ "$FIRST_V2_START" == 1 ]] && first_mode=first-start
  if ! launch_verify "$first_mode"; then printf 'new app health failed; rolling back\n' >&2; fail "candidate health failed; restoring backup"; fi
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    LIVE_HEALTH_DEADLINE=0
    nightly_agent verify >"$RUN_DIR/live-verification.json" 2>>"$LOG_PATH" || fail "live thread, scratch reply or provider verification failed"
  fi
  if [[ -n "${T3CODE_POSTINSTALL_GUARD:-}" ]]; then
    /usr/bin/python3 "$T3CODE_POSTINSTALL_GUARD" --verify-installed || fail "installed readback failed; restoring backup"
  fi
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    shasum -a 256 "$APP_PATH/Contents/Resources/app.asar" >"$RUN_DIR/candidate.asar.sha256"
  fi
  write_state accepted; ROLLBACK_REQUIRED=0; LIVE_HEALTH_DEADLINE=0
  verify_backup
  if [[ "$NIGHTLY_V2" == 1 ]]; then
    cp -p "$STATE_PATH" "$RUN_DIR/accepted-state"
  fi
  if [[ "$NIGHTLY_V2" == 0 ]]; then
    storage retire "$RUN_DIR" "$PREVIOUS_APP" --app "$APP_PATH" >>"$LOG_PATH" 2>&1 || fail "accepted rollback retirement failed; current rollback retained"
  fi
  rm -f "$STATE_PATH"; printf 'deployment ready: %s\nbackup: %s\nprevious app retained: %s\n' "$APP_PATH" "$RUN_DIR" "$PREVIOUS_APP"
}
rollback_accepted_nightly() {
  local accepted="$BACKUP_ROOT/$ROLLBACK_RUN" receipt installed_hash previous_hash previous tmp
  receipt="$accepted/accepted-state"
  real_dir "$accepted" "accepted rollback run"
  real_file "$receipt" "accepted rollback receipt"
  [[ ! -e "$STATE_PATH" ]] || fail "an interrupted deployment requires recovery first"
  [[ "$(state_value phase "$receipt")" == accepted && "$(state_value nightly_v2 "$receipt")" == 1 &&
    "$(state_value run_dir "$receipt")" == "$accepted" && "$(state_value app_path "$receipt")" == "$APP_PATH" ]] || fail "receipt is for a different deployment"
  validate_app "$APP_PATH" 1 >/dev/null
  installed_hash="$(shasum -a 256 "$APP_PATH/Contents/Resources/app.asar" | awk '{print $1}')"
  [[ "$installed_hash" == "$(awk '{print $1}' "$accepted/candidate.asar.sha256")" ]] || fail "running app differs from the accepted release"
  previous="$(state_value previous_app "$receipt")"
  [[ "$previous" == "$(dirname "$APP_PATH")/.$(basename "$APP_PATH" .app).previous.$ROLLBACK_RUN.app" ]] || fail "invalid previous app path"
  real_dir "$previous" "previous app"
  previous_hash="$(shasum -a 256 "$previous/Contents/Resources/app.asar" | awk '{print $1}')"
  [[ "$previous_hash" == "$(awk '{print $1}' "$accepted/installed-app/app.asar.sha256")" ]] || fail "previous app differs from its recorded checksum"
  real_file "$accepted/statev2.sqlite" "rollback database"
  storage verify "$accepted/statev2.sqlite" >>"$LOG_PATH" 2>&1 || fail "rollback database failed verification"
  [[ "$DRY_RUN" == 0 ]] || { plan "Would restore $previous and $accepted/statev2.sqlite"; return; }
  record_environment_identity
  [[ "$EXPECTED_ENVIRONMENT_ID" == "$(state_value environment_id "$accepted/environment-identity")" ]] || fail "receipt is for a different T3 environment"
  idle_gate
  space_gate "$T3_HOME" "$(stat -f %z "$T3_HOME/userdata/statev2.sqlite")"
  tmp="$STATE_PATH.tmp.$$"
  sed 's/^phase=accepted$/phase=new-installed/' "$receipt" >"$tmp"
  printf 'preserve_database=%s/statev2.sqlite\n' "$RUN_DIR" >>"$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$STATE_PATH"; sync
  recover
  printf 'Latest database copy retained at %s/statev2.sqlite\n' "$RUN_DIR"
}
main() {
  if [[ -n "$ROLLBACK_RUN" ]]; then validate; dirs; rollback_accepted_nightly; return; fi
  validate; if [[ "$DRY_RUN" -eq 0 ]]; then command -v vp >/dev/null || fail "vp is required"; VP_PATH="$(command -v vp)"; else VP_PATH=vp; fi
  dirs; [[ "$DRY_RUN" -eq 0 && "$PREPARE_ONLY" -eq 0 && "$BUILD_ONLY" -eq 0 ]] && recover; prepare
  [[ "$PREPARE_ONLY" -eq 1 ]] && { printf 'prepared: app and live data unchanged\n'; return; }; package_app
  [[ "$BUILD_ONLY" -eq 1 ]] && { printf 'built: macOS %s artifact in %s; app and live data unchanged\n' "$ARCH" "$ARTIFACT_DIR"; return; }
  [[ "$DRY_RUN" -eq 1 ]] && { printf 'dry run complete: no files, processes, app/data, launchd, or Tailscale state changed\n'; return; }; deploy
}
main "$@"
