import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import { resolveNightlyConflict } from "./t3-nightly-resolver.mjs";

export const nightlyLabel = "com.christinesmith.t3-nightly-sync";
const legacyBranch = "christine/t3-3669-mac-20261028";
const combinedBranch = "christine/guarded-continuations-sol";
const combinedBase = "ea85913573b7349862f6f24904dd0163fc3d7a29";
const trailer = "Otis-Task: agenda-task:751f84838c97405894f13c970a219c93";
const controls = [
  "t3-nightly-sync.mjs",
  "t3-nightly-macos.mjs",
  "t3-nightly-resolver.mjs",
  "t3-nightly-macos-host.py",
  "macos-activation-guard.py",
  "macos-active-checkpoint.py",
  "macos-native-idle.mjs",
  "macos-storage.py",
  "macos-release-preflight.py",
  "macos-rollback-archive.py",
  "macos-peer-handoff.py",
];

function savePrivateJson(path, value) {
  const next = path + ".next";
  const descriptor = NodeFS.openSync(
    next,
    NodeFS.constants.O_WRONLY |
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_TRUNC |
      NodeFS.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    NodeFS.writeFileSync(descriptor, JSON.stringify(value, null, 2));
    NodeFS.fsyncSync(descriptor);
  } finally {
    NodeFS.closeSync(descriptor);
  }
  NodeFS.renameSync(next, path);
  const parent = NodeFS.openSync(NodePath.dirname(path), "r");
  try {
    NodeFS.fsyncSync(parent);
  } finally {
    NodeFS.closeSync(parent);
  }
}

function findReviewedMerge(base, fetchedUpstream, execute) {
  const prefix = `refs/archive/nightly-reviewed/${base}/`;
  const listed = execute("git", [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname) %(objectname) %(objecttype) %(tree) %(parent) %(symref)",
    prefix,
  ]);
  if (listed.code !== 0) return;
  const oid = /^[a-f0-9]{40}$/;
  let earlier;
  for (const line of listed.text.split("\n")) {
    const [ref, commit, type, tree, first, originalUpstream, ...extra] = line.trimEnd().split(" ");
    if (
      extra.length ||
      type !== "commit" ||
      !oid.test(commit) ||
      !oid.test(tree) ||
      first !== base ||
      !oid.test(originalUpstream) ||
      ref !== prefix + originalUpstream
    )
      continue;
    const proposal = { ref, commit, tree, originalUpstream, fetchedUpstream };
    if (originalUpstream === fetchedUpstream) return proposal;
    if (
      !earlier &&
      execute("git", ["merge-base", "--is-ancestor", originalUpstream, fetchedUpstream]).code === 0
    )
      earlier = proposal;
  }
  if (!earlier) return;
  const merged = execute("git", ["merge-tree", "--write-tree", earlier.commit, fetchedUpstream]);
  return { ...earlier, tree: merged.code === 0 && oid.test(merged.text) ? merged.text : null };
}

function verifyEloraLanding(receipt, commit, environmentId) {
  const proof = receipt?.recovery;
  if (
    !commit.startsWith(receipt?.commitPrefix || "!") ||
    proof?.verified !== true ||
    !NodePath.isAbsolute(receipt.rollback ?? "") ||
    proof.environmentId !== environmentId ||
    proof.servedChats !== 2 ||
    !(proof.matchingLatestMessages >= 2) ||
    !proof.servedFeatureBundles?.length
  )
    throw Error(
      "The installer did not verify the commit, rollback, existing chats and served fork features.",
    );
}

export function validateMacConfig(config) {
  if (config.maintenanceMode !== undefined && config.maintenanceMode !== "prepare-only")
    throw Error("Unknown nightly maintenance mode.");
  const combined = config.branch === combinedBranch;
  const source = combined
    ? "/Users/christinesmith/Developer/t3code/.git"
    : "/Users/christinesmith/Developer/t3code";
  if (config.repository !== source || (!combined && config.branch !== legacyBranch))
    throw Error("The nightly source must match its registered checkout and branch.");
  if (config.deployTarget !== undefined && (!combined || config.deployTarget !== "elora"))
    throw Error("Unknown nightly deployment target.");
  for (const key of ["artifactRoot", "node", "stagingNode", "vp", "stopRoot"])
    if (!NodePath.isAbsolute(config[key] ?? "")) throw Error(`An absolute ${key} is required.`);
  if (config.stopRoot !== "/Users/christinesmith/Codex_Workroom/task_evidence/otis-control")
    throw Error("The nightly stop controls must use Christine's shared workroom route.");
  if (
    !config.artifactRoot.startsWith("/Users/christinesmith/") ||
    NodePath.normalize(config.artifactRoot) !== config.artifactRoot ||
    config.artifactRoot.startsWith(config.repository + "/")
  )
    throw Error("Nightly artifacts must be outside the checkout and below a private directory.");
  if (
    !Array.isArray(config.focusedTests) ||
    config.focusedTests.length === 0 ||
    config.focusedTests.some(
      (file) => !/^[\w./-]+\.test\.[jt]sx?$/.test(file) || file.includes(".."),
    )
  )
    throw Error("Explicit focused test files are required.");
  if (config.millie?.ssh !== "millie-codex")
    throw Error("The established Millie SSH route is required.");
  for (const [host, user] of [
    ["elora", "christinesmith"],
    ["millie", "millie"],
  ]) {
    const item = config[host];
    if (item?.home !== `/Users/${user}` || !item.environmentId || !item.hostname)
      throw Error(`Verified ${host} host, user and environment identity are required.`);
    const paths = ["baseDir", "node", "nativeSocket", "backupRoot"];
    if (host !== "elora" || config.deployTarget !== "elora") paths.push("sourceRoot");
    for (const key of paths)
      if (!NodePath.isAbsolute(item[key] ?? ""))
        throw Error(`An absolute ${host}.${key} is required.`);
  }
  return config;
}

export async function runMacNightly(input, io = {}) {
  const config = validateMacConfig(input);
  const branch = config.branch;
  const eloraOnly = config.deployTarget === "elora";
  const hosts = eloraOnly ? ["elora"] : ["elora", "millie"];
  const preview = io.preview === true;
  const prepareOnly = config.maintenanceMode === "prepare-only";
  const workspace = io.run ? io.workspace : process.env.T3_NIGHTLY_WORKTREE;
  if (eloraOnly && !workspace) throw Error("Elora requires an isolated nightly worktree.");
  const repository = workspace ?? config.repository;
  const expectedBranch = workspace ? "" : branch;
  const runId = (!io.run && process.env.T3_NIGHTLY_RUN_ID) || NodeCrypto.randomUUID();
  const root = io.artifactRoot ?? config.artifactRoot;
  NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (
    NodeFS.lstatSync(root).isSymbolicLink() ||
    NodeFS.statSync(root).uid !== process.getuid() ||
    NodeFS.statSync(root).mode & 0o077
  )
    throw Error("The nightly directory must be private and not a symlink.");
  if (!io.run && process.env.T3_NIGHTLY_LOCKED !== "1")
    throw Error("Start the macOS controller through its OS-owned lock wrapper.");
  const directory = NodePath.join(root, `run-${runId}`);
  if (!workspace || io.run) {
    NodeFS.mkdirSync(directory, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(directory, "OWNER"), runId, { mode: 0o600 });
  } else if (NodeFS.readFileSync(NodePath.join(directory, "OWNER"), "utf8").trim() !== runId) {
    throw Error("The worktree supervisor and controller disagree about the run owner.");
  }
  const ledger = {
    runId,
    directory,
    result: workspace ? "running" : "held",
    liveChanges: [],
    swaps: {},
    startedAt: new Date().toISOString(),
  };
  const saveLedger = () =>
    savePrivateJson(NodePath.join(directory, workspace ? "journal.json" : "result.json"), ledger);
  saveLedger();
  const env = {
    ...process.env,
    PATH: `${NodePath.dirname(config.node)}:${NodePath.dirname(config.vp)}:${process.env.PATH}`,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GCM_INTERACTIVE: "never",
    VITE_OTIS_ENABLED: "false",
    VITE_OTIS_CALL_ENABLED: "false",
  };
  const setStep = (step) => {
    if (workspace && !io.run)
      savePrivateJson(NodePath.join(directory, "current-step.json"), { step });
  };
  const execute = (exe, args, cwd = repository, extraEnv = {}) => {
    const commandEnv = { ...env, ...extraEnv };
    if (io.run) return io.run(exe, args, cwd, commandEnv);
    const program = NodePath.basename(exe);
    const step =
      exe === "/usr/bin/python3" && args[0] === helper
        ? args[3]
        : args[0] === "run"
          ? args[1]
          : NodePath.basename(args[0] ?? "");
    setStep(`${program} ${step}`);
    const log = NodePath.join(directory, "commands.log");
    const fd = NodeFS.openSync(log, "a", 0o600);
    // Commands consumed by the controller produce structured stdout. Build output goes straight to disk.
    const readsOutput =
      (exe === "git" && !["fetch", "merge", "commit", "add"].includes(args[0])) ||
      exe === "/usr/bin/python3" ||
      exe === "/usr/bin/ssh";
    const output = NodePath.join(directory, "command.stdout");
    const out = readsOutput ? NodeFS.openSync(output, "w", 0o600) : fd;
    try {
      NodeFS.writeSync(fd, JSON.stringify({ exe, args }) + "\n");
      const start = NodeFS.fstatSync(fd).size;
      const result = NodeChildProcess.spawnSync(exe, args, {
        cwd,
        env: commandEnv,
        stdio: ["ignore", out, fd],
      });
      const code = result.status ?? 1;
      const stdout = readsOutput ? NodeFS.readFileSync(output, "utf8").trim() : "";
      if (code === 0) return { code, text: stdout };
      const size = Math.min(8192, NodeFS.fstatSync(fd).size - start);
      const buffer = Buffer.alloc(size);
      const reader = NodeFS.openSync(log, "r");
      try {
        NodeFS.readSync(reader, buffer, 0, size, NodeFS.fstatSync(fd).size - size);
      } finally {
        NodeFS.closeSync(reader);
      }
      const lines = buffer.toString().trim().split("\n").filter(Boolean);
      const detail =
        lines.find((line) => /error TS\d+|ERR_PNPM|^fatal:|^error:/i.test(line)) ?? lines.at(-1);
      return { code, text: result.error?.message ?? detail ?? stdout };
    } finally {
      if (readsOutput) NodeFS.closeSync(out);
      NodeFS.closeSync(fd);
    }
  };
  const stopped = () =>
    ["STOP-ALL", "STOP-t3-nightly-sync"].some((name) =>
      NodeFS.existsSync(NodePath.join(io.stopRoot ?? config.stopRoot, name)),
    );
  const run = (exe, args, cwd, extraEnv) => {
    if (stopped()) throw Error("The nightly update is stopped.");
    const result = execute(exe, args, cwd, extraEnv);
    if (result.code !== 0) {
      const step = exe === "/usr/bin/python3" && args[0] === helper ? args[3] : args[0];
      const error = Error(
        `${NodePath.basename(exe)} ${step} exited ${result.code}: ${result.text}`,
      );
      error.admissionHold =
        exe === "/usr/bin/python3" &&
        args[0] === helper &&
        ["idle", "deploy"].includes(step) &&
        result.code === 75;
      if (error.admissionHold)
        error.message = result.text.replace(/^nightly host step held:\s*/i, "");
      throw error;
    }
    return result.text;
  };
  const git = (...args) => run("git", args);
  const ssh = (command) =>
    run("/usr/bin/ssh", [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=15",
      config.millie.ssh,
      command,
    ]);
  const quote = (text) => "'" + String(text).replaceAll("'", "'\\''") + "'";
  const hostConfig = NodePath.join(directory, "config.json");
  NodeFS.writeFileSync(
    hostConfig,
    JSON.stringify(workspace ? { ...config, candidateRepository: repository } : config),
    { mode: 0o600 },
  );
  const helper = NodePath.join(import.meta.dirname, "t3-nightly-macos-host.py");
  const remote = `${config.millie.home}/.local/share/t3-nightly/run-${runId}`;
  const host = (name, operation, ...args) =>
    name === "elora"
      ? run("/usr/bin/python3", [helper, hostConfig, name, operation, directory, ...args])
      : ssh(
          [
            "/usr/bin/python3",
            `${remote}/control/t3-nightly-macos-host.py`,
            `${remote}/config.json`,
            name,
            operation,
            remote,
            ...args,
          ]
            .map(quote)
            .join(" "),
        );
  const transferControls = () => {
    if (eloraOnly) return;
    const local = NodePath.join(directory, "control");
    if (!io.run) {
      NodeFS.mkdirSync(local, { mode: 0o700, recursive: true });
      for (const file of controls)
        NodeFS.copyFileSync(NodePath.join(repository, "scripts", file), NodePath.join(local, file));
      run(NodePath.join(repository, "scripts/node_modules/.bin/esbuild"), [
        NodePath.join(repository, "scripts/deploy-macos-backend.ts"),
        "--bundle",
        "--platform=node",
        "--format=esm",
        "--target=node24",
        `--outfile=${NodePath.join(local, "deploy-macos-backend.mjs")}`,
      ]);
      const pnpm = NodePath.join(repository, "node_modules/.pnpm");
      const websocket = NodeFS.readdirSync(pnpm).filter((file) => file.startsWith("ws@8."));
      if (websocket.length !== 1)
        throw Error("The native read-only websocket dependency is ambiguous.");
      const target = NodePath.join(local, "node_modules/ws");
      if (NodeFS.existsSync(target)) NodeFS.rmSync(target, { recursive: true });
      NodeFS.cpSync(NodePath.join(pnpm, websocket[0], "node_modules/ws"), target, {
        recursive: true,
      });
    }
    run("/usr/bin/rsync", [
      "-a",
      "-e",
      "ssh -o BatchMode=yes -o ConnectTimeout=15",
      "--",
      local + "/",
      `${config.millie.ssh}:${remote}/control/`,
    ]);
  };
  const captureHosts = () => {
    // A reboot removes the managed daemon socket. Start it once before the
    // first live admission. Later checks still stop if the daemon goes away.
    if (
      eloraOnly &&
      !preview &&
      !ledger.admission &&
      !NodeFS.existsSync(config.elora.nativeSocket)
    ) {
      run(NodePath.join(config.elora.home, ".local/bin/codex"), ["app-server", "daemon", "start"]);
    }
    const admission = Object.fromEntries(
      hosts.map((name) => {
        const text = host(name, "capture");
        const proof = JSON.parse(text);
        if (proof?.admitted !== true) throw Error("Active-work admission proof is incomplete.");
        return [name, proof];
      }),
    );
    ledger.admission = admission;
    saveLedger();
    return admission;
  };
  let base;
  let mergeOwned = false;
  let committed;
  let upstream;
  let deploymentAttempted = false;
  let resolverMayBeRunning = false;
  const history = (line) => {
    if (eloraOnly || ledger.historyRecorded !== undefined) return;
    ledger.historyRecorded =
      execute("/usr/bin/python3", [helper, hostConfig, "elora", "note", directory, line]).code ===
      0;
  };
  try {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone launchd operator must verify the real host before invoking guarded deployment.
    const platform = process.platform;
    if (!io.run && (platform !== "darwin" || NodeOS.userInfo().username !== "christinesmith"))
      throw Error("The nightly controller only runs as Christine on Elora.");
    if (Intl.DateTimeFormat().resolvedOptions().timeZone !== "America/New_York")
      throw Error("Elora's calendar timezone must be America/New_York.");
    if (
      git("rev-parse", "--show-toplevel") !== repository ||
      git("branch", "--show-current") !== expectedBranch ||
      git("status", "--porcelain", "--untracked-files=normal")
    )
      throw Error("The source checkout is not clean and on its expected branch.");
    for (const [remoteName, expected] of [
      ["origin", "https://github.com/coolnether123/t3code"],
      ["upstream", "https://github.com/pingdotgg/t3code"],
    ])
      if (git("remote", "get-url", remoteName).replace(/\.git$/, "") !== expected)
        throw Error("A source remote changed.");
    if (
      git("remote", "get-url", "nas") !==
      "millie-codex:/Volumes/Photos/Otis_Git_Backups/elora-t3code.git"
    )
      throw Error("The established source backup remote changed.");
    base = git("rev-parse", "HEAD");
    ledger.base = base;
    if (workspace) {
      if (
        base !== (io.base ?? process.env.T3_NIGHTLY_BASE) ||
        git("rev-parse", `refs/heads/${branch}`) !== base
      )
        throw Error("The pinned nightly base differs from the release branch.");
      git("merge-base", "--is-ancestor", "29daa650819f8f1f7ca0f74e8cb3e8abb1f6b3c9", base);
      host("elora", "idle");
    }
    if (branch === combinedBranch) git("merge-base", "--is-ancestor", combinedBase, base);
    if (!eloraOnly) {
      ssh(["mkdir", "-m", "700", "-p", remote].map(quote).join(" "));
      ssh(["mkdir", "-m", "700", remote + "/control"].map(quote).join(" "));
      transferControls();
      run("/usr/bin/scp", [
        "-q",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        "--",
        hostConfig,
        `${config.millie.ssh}:${remote}/config.json`,
      ]);
    }
    if (preview || !prepareOnly) captureHosts();
    if (preview) {
      ledger.result = "previewed";
      return ledger;
    }
    let installed =
      prepareOnly || eloraOnly
        ? {}
        : Object.fromEntries(
            hosts.map((name) => {
              const value = JSON.parse(host(name, "installed"));
              if (!/^[0-9a-f]{12,40}$/.test(value.commitPrefix ?? ""))
                throw Error("An installed source identity is uncertain.");
              return [name, value.commitPrefix];
            }),
          );
    let previousLanding;
    const reconcilePrior = () => {
      for (const name of NodeFS.readdirSync(root).sort()) {
        if (name === NodePath.basename(directory) || !/^run-[a-f0-9-]{36}$/.test(name)) continue;
        const priorDirectory = NodePath.join(root, name);
        const path = NodePath.join(priorDirectory, "result.json");
        const directoryInfo = NodeFS.lstatSync(priorDirectory);
        if (
          !directoryInfo.isDirectory() ||
          directoryInfo.isSymbolicLink() ||
          directoryInfo.uid !== process.getuid() ||
          directoryInfo.mode & 0o077
        )
          throw Error(`Prior swap directory ${name} requires owner reconciliation.`);
        if (!NodeFS.existsSync(path))
          throw Error(`Prior journal ${name} is missing; reconcile before updating.`);
        const info = NodeFS.lstatSync(path);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.uid !== process.getuid() ||
          info.mode & 0o077
        )
          throw Error(`Prior journal ${name} requires owner reconciliation.`);
        let prior;
        try {
          prior = JSON.parse(NodeFS.readFileSync(path, "utf8"));
          if (!prior || typeof prior !== "object") throw Error("invalid journal");
        } catch {
          throw Error(`Prior journal ${name} is unreadable; reconcile before updating.`);
        }
        if (
          workspace &&
          prior.result === "landed" &&
          prior.runId === name.slice(4) &&
          prior.commit === base &&
          prior.swaps?.elora?.phase === "accepted" &&
          prior.finishedAt &&
          (!previousLanding || prior.finishedAt > previousLanding.finishedAt)
        ) {
          previousLanding = {
            name,
            landedAt: prior.landedAt ?? prior.finishedAt,
            finishedAt: prior.finishedAt,
          };
        }
        const reconciledPath = NodePath.join(priorDirectory, "swap-reconciled.json");
        for (const [hostName, swap] of Object.entries(prior.swaps ?? {})) {
          if (swap.phase !== "attempting") continue;
          if (workspace && NodeFS.existsSync(reconciledPath)) {
            const saved = JSON.parse(NodeFS.readFileSync(reconciledPath, "utf8"));
            if (
              saved.runId === prior.runId &&
              saved.host === hostName &&
              saved.commit === swap.commit &&
              (saved.recovery?.verified === true || saved.unchanged === true)
            )
              continue;
            throw Error(`Prior reconciliation evidence differs for ${name}.`);
          }
          const held = `Prior journal ${name}/${hostName} is unresolved; reconcile its installed source and checkpoint receipt before retrying.`;
          if (
            !hosts.includes(hostName) ||
            prior.runId !== name.slice(4) ||
            !/^[a-f0-9]{40}$/.test(swap.commit ?? "") ||
            (!workspace && base !== swap.commit)
          )
            throw Error(held);
          if (!swap.commit.startsWith(installed[hostName] ?? "!")) {
            if (
              !workspace ||
              swap.protocol !== "quiet-v1" ||
              JSON.parse(host(hostName, "unchanged", name, swap.commit))?.unchanged !== true
            )
              throw Error(held);
            savePrivateJson(reconciledPath, {
              runId: prior.runId,
              host: hostName,
              commit: swap.commit,
              unchanged: true,
            });
            continue;
          }
          let accepted;
          try {
            accepted = JSON.parse(host(hostName, "reconcile", name, swap.commit));
          } catch {
            throw Error(held);
          }
          if (
            !swap.commit.startsWith(accepted.commitPrefix ?? "!") ||
            accepted.recovery?.verified !== true
          )
            throw Error(held);
          prior.swaps[hostName] = {
            ...swap,
            phase: "accepted",
            recovered: true,
            recovery: accepted.recovery,
          };
          prior.reconciledAt = new Date().toISOString();
          if (workspace)
            savePrivateJson(reconciledPath, {
              runId: prior.runId,
              host: hostName,
              commit: swap.commit,
              recovery: accepted.recovery,
            });
          else savePrivateJson(path, prior);
          (ledger.recoveredSwaps ??= []).push({
            journal: path,
            host: hostName,
            commit: swap.commit,
            recovery: accepted.recovery,
          });
          saveLedger();
        }
      }
      host("elora", "maintenance");
      if (!eloraOnly) host("millie", "maintenance");
    };
    if (!prepareOnly && !eloraOnly) reconcilePrior();
    if (!eloraOnly) git("fetch", "origin");
    git("fetch", "upstream");
    upstream = git("rev-parse", "refs/remotes/upstream/main");
    const integrated = execute("git", ["merge-base", "--is-ancestor", upstream, base]).code === 0;
    if (
      !prepareOnly &&
      !eloraOnly &&
      integrated &&
      Object.values(installed).every((prefix) => base.startsWith(prefix))
    ) {
      ledger.result = "already-current";
      return ledger;
    }
    if (!eloraOnly) git("push", "--dry-run", "nas", `HEAD:refs/heads/${branch}`);
    if (!integrated) {
      if (
        git("rev-parse", "HEAD") !== base ||
        git("status", "--porcelain", "--untracked-files=normal")
      )
        throw Error("The checkout changed before the owned merge.");
      mergeOwned = true;
      if (stopped()) throw Error("The nightly update is stopped.");
      const merge = execute("git", ["merge", "--no-ff", "--no-commit", upstream]);
      if (merge.code !== 0) {
        const conflicts = git("diff", "--name-only", "--diff-filter=U", "-z")
          .split("\0")
          .filter(Boolean);
        if (
          !conflicts.length ||
          git("rev-parse", "MERGE_HEAD") !== upstream ||
          git("rev-parse", "HEAD") !== base
        )
          throw Error("The owned merge failed without verified conflicts.");
        if (workspace) host("elora", "idle");
        captureHosts();
        const reviewed = eloraOnly && workspace && findReviewedMerge(base, upstream, execute);
        if (reviewed) {
          ledger.reviewedMerge = reviewed;
          saveLedger();
        }
        if (reviewed?.tree) {
          if (
            git("rev-parse", "--show-toplevel") !== workspace ||
            git("branch", "--show-current") !== "" ||
            git("rev-parse", "HEAD") !== base ||
            git("rev-parse", "MERGE_HEAD") !== upstream ||
            git("ls-files", "--others", "--exclude-standard")
          )
            throw Error("The reviewed merge no longer owns the expected detached checkout.");
          git("read-tree", "--reset", "-u", reviewed.tree);
          if (git("write-tree") !== reviewed.tree)
            throw Error("The restored index differs from the reviewed merge tree.");
        } else {
          resolverMayBeRunning = true;
          setStep("resolve upstream merge conflicts");
          ledger.resolver = await resolveNightlyConflict(
            {
              config,
              repository: workspace,
              root,
              directory,
              upstream,
              base,
              conflicts,
              env,
            },
            { run: io.run ? execute : undefined, launch: io.launchResolver },
          );
          resolverMayBeRunning = !ledger.resolver.safeToRecover;
          if (ledger.resolver.status !== "resolved")
            throw Error(
              ledger.resolver.reason ??
                `The merge resolver ${ledger.resolver.status} (exit ${ledger.resolver.code ?? "unknown"}).`,
            );
        }
        if (
          git("rev-parse", "HEAD") !== base ||
          git("branch", "--show-current") !== expectedBranch ||
          git("rev-parse", "MERGE_HEAD") !== upstream ||
          git("ls-files", "--others", "--exclude-standard")
        )
          throw Error("The conflict resolver changed source ownership or left untracked files.");
        if (!reviewed?.tree) git("add", "--update");
        if (git("diff", "--name-only", "--diff-filter=U") || git("diff", "--name-only"))
          throw Error("The conflict resolver left unresolved or unstaged changes.");
      }
    }
    if (workspace) host("elora", "idle");
    run(config.vp, ["install", "--frozen-lockfile"]);
    if (eloraOnly && !prepareOnly) {
      captureHosts();
      const { commitPrefix } = JSON.parse(host("elora", "installed"));
      if (!/^[0-9a-f]{12,40}$/.test(commitPrefix ?? ""))
        throw Error("The installed Elora source identity is uncertain.");
      installed.elora = commitPrefix;
      git("merge-base", "--is-ancestor", commitPrefix, base);
      reconcilePrior();
      if (integrated && base.startsWith(commitPrefix) && previousLanding) {
        const proof = JSON.parse(host("elora", "verify-current", previousLanding.name, base));
        if (proof.superseded !== true) {
          verifyEloraLanding(proof, base, config.elora.environmentId);
          Object.assign(ledger, {
            result: "landed",
            action: "already-installed",
            commit: base,
            landedAt: previousLanding.landedAt,
            previousRun: previousLanding.name,
            verification: proof,
          });
          return ledger;
        }
      }
    }
    run(config.vp, ["run", "typecheck"]);
    run(config.vp, ["check"]);
    const suites = [...new Set([...config.focusedTests, "scripts/t3-nightly-controller.test.mjs"])];
    git("ls-files", "--error-unmatch", "--", ...suites);
    run(config.vp, ["test", "run", ...suites]);
    run(config.node, [
      "--test",
      NodePath.join(repository, "scripts/t3-nightly-macos.fixture.mjs"),
      NodePath.join(repository, "scripts/t3-nightly-resolver.fixture.mjs"),
      NodePath.join(repository, "scripts/t3-nightly-web-proof.fixture.mjs"),
    ]);
    run("/usr/bin/python3", [NodePath.join(repository, "scripts/test_macos_activation_guard.py")]);
    run("/usr/bin/python3", [NodePath.join(repository, "scripts/test_macos_active_checkpoint.py")]);
    for (const suite of [
      "test_t3_nightly_macos.py",
      "test_t3_nightly_elora.py",
      "test_t3_nightly_supervisor.py",
    ])
      run("/usr/bin/python3", [NodePath.join(repository, "scripts", suite)]);
    run(config.vp, ["run", "check:changed", base]);
    if (git("diff", "--name-only") || git("ls-files", "--others", "--exclude-standard"))
      throw Error("A gate modified source files; the nightly merge was not accepted.");
    if (!prepareOnly && !eloraOnly) captureHosts();
    if (git("rev-parse", "HEAD") !== base || git("branch", "--show-current") !== expectedBranch)
      throw Error("The checkout advanced during the nightly gates.");
    if (mergeOwned)
      git("commit", "-m", `chore(sync): integrate upstream main on macOS\n\n${trailer}`);
    mergeOwned = false;
    committed = git("rev-parse", "HEAD");
    ledger.commit = committed;
    transferControls();
    if (workspace) host("elora", "idle");
    run("/bin/bash", [
      NodePath.join(repository, "scripts/launch-t3-code-macos.sh"),
      "--build-only",
      "--expected-branch",
      workspace ? "HEAD" : branch,
      "--expected-commit",
      committed,
      "--backup-root",
      NodePath.join(root, "build-logs"),
      "--artifact-dir",
      NodePath.join(directory, "artifact"),
    ]);
    if (io.stage) await io.stage(directory, committed);
    else {
      const apps = NodeFS.readdirSync(NodePath.join(directory, "artifact/extracted")).filter(
        (file) => file.endsWith(".app"),
      );
      if (apps.length !== 1) throw Error("The staged desktop app is uncertain.");
      ledger.app = NodePath.join(directory, "artifact/extracted", apps[0]);
      if (!eloraOnly) {
        const candidate = NodePath.join(directory, "candidate");
        run(config.stagingNode, [
          NodePath.join(repository, "scripts/stage-macos-backend.ts"),
          "--source-root",
          repository,
          "--output",
          candidate,
          "--commit",
          committed,
          "--arch",
          "arm64",
        ]);
        run("/usr/bin/rsync", [
          "-a",
          "-e",
          "ssh -o BatchMode=yes -o ConnectTimeout=15",
          "--",
          candidate,
          `${config.millie.ssh}:${remote}/`,
        ]);
        if (!prepareOnly) host("millie", "prepare", committed);
      }
    }
    if (eloraOnly && !prepareOnly) {
      captureHosts();
      const { commitPrefix } = JSON.parse(host("elora", "installed"));
      if (!/^[0-9a-f]{12,40}$/.test(commitPrefix ?? ""))
        throw Error("The installed Elora source identity is uncertain.");
      installed = { elora: commitPrefix };
      git("merge-base", "--is-ancestor", commitPrefix, committed);
    }
    if (!prepareOnly && !eloraOnly) captureHosts();
    if (!eloraOnly) git("push", "nas", `HEAD:refs/heads/${branch}`);
    if (stopped()) throw Error("The nightly update is stopped.");
    if (!eloraOnly)
      ledger.originPublished =
        execute("git", ["push", "origin", `HEAD:refs/heads/${branch}`]).code === 0;
    if (prepareOnly) {
      if (!io.stage && !eloraOnly) {
        const inventory = (root) => {
          const files = {};
          const walk = (directory, prefix = "") => {
            for (const name of NodeFS.readdirSync(directory).sort()) {
              const path = NodePath.join(directory, name);
              const key = prefix + name;
              const info = NodeFS.lstatSync(path);
              if (info.isSymbolicLink()) {
                const target = NodeFS.readlinkSync(path);
                const resolved = NodePath.resolve(NodePath.dirname(path), target);
                if (!resolved.startsWith(NodePath.resolve(root) + NodePath.sep))
                  throw Error("Staged artifact symlink escapes its root.");
                files[key] = "link:" + target;
              } else if (info.isDirectory()) walk(path, key + "/");
              else if (info.isFile())
                files[key] = NodeCrypto.createHash("sha256")
                  .update(NodeFS.readFileSync(path))
                  .digest("hex");
              else throw Error("Unsupported staged artifact entry.");
            }
          };
          walk(root);
          return files;
        };
        const common = {
          version: 1,
          commit: committed,
          preparedAt: ledger.startedAt,
          configSha256: NodeCrypto.createHash("sha256")
            .update(NodeFS.readFileSync(hostConfig))
            .digest("hex"),
          controls: inventory(NodePath.join(directory, "control")),
          candidate: inventory(NodePath.join(directory, "candidate")),
        };
        const local = {
          ...common,
          host: "elora",
          runDirectory: directory,
          app: ledger.app,
          appFiles: inventory(ledger.app),
        };
        const peer = { ...common, host: "millie", runDirectory: remote };
        NodeFS.writeFileSync(NodePath.join(directory, "staged.json"), JSON.stringify(local), {
          mode: 0o600,
        });
        const peerManifest = NodePath.join(directory, "staged-millie.json");
        NodeFS.writeFileSync(peerManifest, JSON.stringify(peer), { mode: 0o600 });
        run("/usr/bin/scp", [
          "-q",
          "-o",
          "BatchMode=yes",
          "--",
          peerManifest,
          `${config.millie.ssh}:${remote}/staged.json`,
        ]);
      }
      ledger.result = "prepared";
      return ledger;
    }
    if (!eloraOnly) captureHosts();
    if (workspace) {
      host("elora", "idle");
      if (
        git("worktree", "list", "--porcelain").split("\n").includes(`branch refs/heads/${branch}`)
      )
        throw Error("The release branch was checked out during preparation.");
      git("merge-base", "--is-ancestor", base, committed);
      git(
        "update-ref",
        "-m",
        "nightly: advance validated candidate",
        `refs/heads/${branch}`,
        committed,
        base,
      );
    }
    ledger.retirementHolds = [];
    for (const name of hosts) {
      if (!workspace && committed.startsWith(installed[name])) continue;
      if (!eloraOnly) captureHosts();
      deploymentAttempted = true;
      ledger.swaps[name] = {
        phase: "attempting",
        commit: committed,
        ...(workspace ? { protocol: "quiet-v1" } : {}),
      };
      saveLedger();
      let accepted = JSON.parse(
        host(name, "deploy", committed, ...(name === "elora" ? [ledger.app ?? "fixture-app"] : [])),
      );
      if (name === "millie" && accepted.peerRecoveryRequired === true) {
        host("elora", "capture");
        run("/usr/bin/python3", [
          NodePath.join(repository, "scripts/macos-peer-handoff.py"),
          "coordinate",
          hostConfig,
          directory,
          remote,
          committed,
        ]);
        accepted = JSON.parse(host("millie", "accept-recovered", committed));
        ledger.peerHandoff = true;
      }
      if (!committed.startsWith(accepted.commitPrefix ?? "!"))
        throw Error("A deployment receipt is uncertain.");
      if (accepted.recovery?.verified !== true)
        throw Error("The installed source lacks verified active-work recovery.");
      if (workspace) verifyEloraLanding(accepted, committed, config.elora.environmentId);
      ledger.liveChanges.push(name);
      ledger.swaps[name] = {
        phase: "accepted",
        commit: committed,
        recovery: accepted.recovery,
        ...(workspace ? { rollback: accepted.rollback } : {}),
      };
      saveLedger();
      if (accepted.maintenanceHold) ledger.retirementHolds.push(name);
    }
    ledger.result = workspace ? "landed" : "deployed";
    if (workspace) ledger.landedAt = new Date().toISOString();
    try {
      if (!eloraOnly) host("millie", "cleanup");
    } catch {
      ledger.cleanupHeld = true;
    }
    if (
      ledger.resolver ||
      !ledger.originPublished ||
      ledger.retirementHolds.length ||
      ledger.cleanupHeld
    )
      history(
        ledger.retirementHolds.length || ledger.cleanupHeld
          ? "T3's nightly update installed. Rollback cleanup is still pending; GitHub publication is recorded separately."
          : ledger.originPublished
            ? "T3's nightly update repaired its merge conflicts, passed its checks and installed on both Macs."
            : "T3's nightly update installed on both Macs and was backed up. Publishing to GitHub still needs the repository owner's access.",
      );
    return ledger;
  } catch (error) {
    ledger.reason = error.message;
    if (workspace) {
      if (error.admissionHold && ledger.swaps.elora?.phase === "attempting")
        ledger.swaps.elora.phase = "held-before-stop";
      ledger.result = error.admissionHold ? "held" : "failed";
      return ledger;
    }
    if (
      !resolverMayBeRunning &&
      mergeOwned &&
      execute("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).text === upstream &&
      execute("git", ["rev-parse", "HEAD"]).text === base
    )
      execute("git", ["merge", "--abort"]);
    else if (
      !resolverMayBeRunning &&
      committed &&
      !deploymentAttempted &&
      ledger.liveChanges.length === 0 &&
      execute("git", ["rev-parse", "HEAD"]).text === committed &&
      execute("git", ["status", "--porcelain", "--untracked-files=normal"]).text === ""
    )
      execute("git", ["reset", "--merge", base]);
    if (
      base &&
      ledger.liveChanges.length === 0 &&
      (execute("git", ["rev-parse", "HEAD"]).text !== base ||
        execute("git", ["status", "--porcelain", "--untracked-files=normal"]).text !== "" ||
        execute("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0)
    )
      ledger.sourceRecoveryRequired = true;
    const line = deploymentAttempted
      ? "T3's nightly install did not finish. A Mac may have changed; its saved rollback and exact install records are retained for recovery."
      : "T3's nightly update did not pass its checks. The installed apps were left alone.";
    // Failure history is one text-only request, never a speech or messaging route.
    if (!preview) history(line);
    return ledger;
  } finally {
    ledger.finishedAt = new Date().toISOString();
    saveLedger();
    if (
      ledger.result !== "prepared" &&
      (!deploymentAttempted || ["deployed", "landed"].includes(ledger.result)) &&
      NodeFS.readFileSync(NodePath.join(directory, "OWNER"), "utf8") === runId
    ) {
      for (const name of ["artifact", "unpacked", "candidate", "control"])
        if (NodeFS.existsSync(NodePath.join(directory, name)))
          NodeFS.rmSync(NodePath.join(directory, name), { recursive: true });
    }
  }
}
