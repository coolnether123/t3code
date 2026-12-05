import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { selectNightly } from "./t3-nightly-sync.mjs";

const [configFile] = process.argv.slice(2);
// oxlint-disable-next-line t3code/no-global-process-runtime -- The standalone launcher validates the actual deployment host before using launchd.
if (process.platform !== "darwin" || process.env.T3_NIGHTLY_LOCKED !== "1" || !configFile) {
  throw new Error("Start the macOS release through t3-nightly-macos-lock.py --upstream-nightly.");
}

const config = JSON.parse(NodeFS.readFileSync(configFile, "utf8"));
const { role, repository, artifactRoot, backupRoot, baseDir, lockRoot, node, vp, forkRef, taskId } =
  config;
for (const value of [repository, artifactRoot, backupRoot, baseDir, lockRoot, node, vp]) {
  if (typeof value !== "string" || !NodePath.isAbsolute(value))
    throw new Error("Expected absolute release paths.");
}
if (
  !["backend", "desktop"].includes(role) ||
  typeof forkRef !== "string" ||
  !forkRef.startsWith("refs/") ||
  typeof taskId !== "string" ||
  !/^agenda-task:[a-f0-9]{32}$/.test(taskId)
)
  throw new Error("Expected a Mac release role, qualified fork ref, and task ID.");

const env = {
  ...process.env,
  PATH: `${NodePath.dirname(node)}:${NodePath.dirname(vp)}:${process.env.PATH}`,
  GCM_INTERACTIVE: "never",
  GIT_TERMINAL_PROMPT: "0",
  VITE_OTIS_ENABLED: "false",
  VITE_OTIS_CALL_ENABLED: "false",
};
function run(command, args, cwd, capture = false) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${NodePath.basename(command)} ${args[0]} failed (${result.status ?? result.signal})`,
      {
        cause: result.error,
      },
    );
  }
  return result.stdout?.trim();
}
const git = (...args) => run("git", ["-C", repository, ...args], repository, true);
const tags = git("ls-remote", "--tags", "--refs", "upstream", "v*-nightly.*")
  .split("\n")
  .map((line) => line.split("\t"));
const tag = selectNightly(tags.map(([, ref]) => ref?.replace(/^refs\/tags\//, "") ?? ""));
if (!tag) throw new Error("Upstream advertised no nightly release tag.");
const fetched = `refs/t3-sync/upstream/${tag}`;
git("fetch", "--no-tags", "upstream", `refs/tags/${tag}:${fetched}`);
if (git("rev-parse", fetched) !== tags.find(([, ref]) => ref === `refs/tags/${tag}`)?.[0]) {
  throw new Error("Upstream nightly tag changed while fetching.");
}

git("fetch", "--no-tags", "origin");
const upstream = git("rev-parse", `${fetched}^{commit}`);
const branch = `nightly/mac/${role}/${tag}`;
const stateFile = NodePath.join(lockRoot, `upstream-nightly-${role}.json`);
let deployed;
try {
  deployed = JSON.parse(NodeFS.readFileSync(stateFile, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (deployed && (deployed.repository !== repository || !/^[a-f0-9]{40}$/.test(deployed.commit))) {
  throw new Error("Previous nightly receipt does not match this repository.");
}
const published = git("ls-remote", "--heads", "origin", `refs/heads/${branch}`).split("\t")[0];
if (published) {
  const ref = `refs/t3-sync/mac/${role}/${tag}`;
  git("fetch", "--no-tags", "origin", `refs/heads/${branch}:${ref}`);
  if (
    git("rev-parse", ref) !== published ||
    git("show", "-s", "--format=%(trailers:key=Otis-Task,valueonly)", published) !== taskId
  ) {
    throw new Error("Published release changed or belongs to a different task.");
  }
}
const fork = git("rev-parse", `${published || deployed?.commit || forkRef}^{commit}`);
const previousTag = git("show", "-s", "--format=%(trailers:key=Upstream-Nightly,valueonly)", fork);
const pinned = previousTag === tag;
if (pinned && git("merge-base", upstream, fork) !== upstream) {
  throw new Error("Reviewed fork identifies the nightly but has a different upstream base.");
}

run(
  "/usr/bin/python3",
  [NodePath.join(import.meta.dirname, "macos-storage.py"), "capacity", artifactRoot],
  repository,
);
const directory = NodeFS.mkdtempSync(NodePath.join(artifactRoot, `${tag}-`));
const checkout = NodePath.join(directory, "source");
git("worktree", "add", "--detach", checkout, pinned ? fork : upstream);
const source = (...args) => run("git", args, checkout, true);
if (!pinned) {
  try {
    source("merge", "--squash", "--no-commit", fork);
  } catch (cause) {
    throw new Error(`Resolve and review the fork patches in ${checkout} before deploying.`, {
      cause,
    });
  }
}

env.APP_VERSION = tag.slice(1);
env.T3CODE_DESKTOP_VERSION = env.APP_VERSION;
run(vp, ["install", "--frozen-lockfile"], checkout);
run(vp, ["run", "check:changed", upstream], checkout);
run(vp, ["run", "typecheck"], checkout);
if (!pinned) {
  source(
    "commit",
    "-m",
    `chore(sync): integrate ${tag}\n\nUpstream-Nightly: ${tag}\nOtis-Task: ${taskId}`,
  );
}
const commit = source("rev-parse", "HEAD");
if (source("status", "--porcelain", "--untracked-files=normal")) {
  throw new Error(`Release source has changes after verification: ${checkout}`);
}

const script = (name) => NodePath.join(checkout, "scripts", name);
const artifact = NodePath.join(directory, "artifact");
if (role === "desktop") {
  run(vp, ["run", "build:desktop"], checkout);
  run(
    "/bin/bash",
    [
      script("launch-t3-code-macos.sh"),
      "--build-only",
      "--skip-build",
      "--nightly-v2",
      "--expected-branch",
      "HEAD",
      "--expected-commit",
      commit,
      "--t3-home",
      baseDir,
      "--backup-root",
      backupRoot,
      "--artifact-dir",
      artifact,
    ],
    checkout,
  );
} else {
  if (!NodePath.isAbsolute(config.runtimeNode ?? ""))
    throw new Error("The backend needs its native Node path.");
  run(vp, ["run", "--filter", "t3", "build"], checkout);
  run(
    config.runtimeNode,
    [
      script("stage-macos-backend.ts"),
      "--source-root",
      checkout,
      "--output",
      artifact,
      "--commit",
      commit,
      "--arch",
      // oxlint-disable-next-line t3code/no-global-process-runtime -- The standalone launcher builds Electron for this deployment host.
      process.arch,
    ],
    checkout,
  );
}

source("push", "--atomic", "origin", `${commit}:refs/heads/${branch}`);
if (role === "desktop") {
  const extracted = NodePath.join(artifact, "extracted");
  const apps = NodeFS.readdirSync(extracted).filter((name) => name.endsWith(".app"));
  if (apps.length !== 1) throw new Error("Expected one packaged desktop app.");
  env.T3CODE_PREPARED_APP = NodePath.join(extracted, apps[0]);
  run(
    "/bin/bash",
    [
      script("launch-t3-code-macos.sh"),
      "--skip-build",
      "--nightly-v2",
      "--expected-branch",
      "HEAD",
      "--expected-commit",
      commit,
      "--t3-home",
      baseDir,
      "--backup-root",
      backupRoot,
      "--artifact-dir",
      NodePath.join(directory, "deployment"),
    ],
    checkout,
  );
} else {
  const runtime = JSON.parse(
    NodeFS.readFileSync(NodePath.join(baseDir, "userdata/server-runtime.json"), "utf8"),
  );
  if (!Number.isSafeInteger(runtime.pid) || runtime.pid <= 0)
    throw new Error("No owned backend PID.");
  const command = run("/bin/ps", ["-p", String(runtime.pid), "-o", "command="], checkout, true);
  const [oldNode, oldEntry] = command.split(/\s+/);
  if (
    !NodePath.isAbsolute(oldNode ?? "") ||
    !NodePath.isAbsolute(oldEntry ?? "") ||
    !oldEntry.endsWith("/dist/bin.mjs")
  ) {
    throw new Error("Could not identify the installed backend entry point.");
  }
  const args = [
    script("deploy-macos-backend.ts"),
    "--nightly-v2",
    "--candidate",
    artifact,
    "--commit",
    commit,
    "--base-dir",
    baseDir,
    "--node",
    config.runtimeNode,
    "--old-node",
    oldNode,
    "--old-entry",
    oldEntry,
    "--expected-old-pid",
    String(runtime.pid),
    "--backup-root",
    backupRoot,
    "--smoke-home",
    NodePath.join(directory, "smoke"),
  ];
  run(node, [...args, "--dry-run"], checkout);
  run(node, [...args, "--execute"], checkout);
}
const receipt = JSON.stringify({ tag, upstream, commit, branch, directory, repository });
const temporary = `${stateFile}.${process.pid}.tmp`;
NodeFS.writeFileSync(temporary, `${receipt}\n`, { mode: 0o600, flag: "wx" });
NodeFS.renameSync(temporary, stateFile);
console.log(receipt);
