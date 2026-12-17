import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeEvents from "node:events";
import { applyStoragePlan, nightlyStoragePlan } from "./t3-storage-policy.mjs";
import { cleanWorktrees, detachWindowsBuildLinks } from "./t3-worktree-upkeep.mjs";
import { resolveNightlyConflicts } from "./t3-merge-resolvers.mjs";
import { toolPathArgs } from "./t3-tool-path.mjs";

export function selectNightly(tags) {
  return tags
    .filter((t) => /^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/.test(t))
    .sort((a, b) => {
      const aa = a.match(/nightly\.(\d+)\.(\d+)$/);
      const bb = b.match(/nightly\.(\d+)\.(\d+)$/);
      return Number(aa[1]) - Number(bb[1]) || Number(aa[2]) - Number(bb[2]) || a.localeCompare(b);
    })
    .at(-1);
}
export function compareChecks(candidate, baseline) {
  return candidate.every(
    (c) =>
      c.exit === 0 ||
      (!["format", "lint", "agent-context"].includes(c.name) &&
        c.classified &&
        c.failures.length > 0 &&
        baseline.some(
          (b) =>
            b.name === c.name &&
            b.classified &&
            b.exit !== 0 &&
            JSON.stringify(c.failures) === JSON.stringify(b.failures),
        )),
  );
}
const quietResults = [
  "published",
  "deployed",
  "already-synced",
  "dry-run-passed",
  "observed",
  "skipped-busy",
  "skipped-deploy-pending",
  "skipped-fork-advanced",
];
const defaultReasons = {
  running: "The nightly started and has not finished",
  published: "Published the verified candidate",
  "candidate-pushed": "Pushed the verified candidate branch for review",
  "awaiting-source-integration": "The fork base has no docs/fork/FEATURES.md inventory yet",
  "existing-candidate-needs-resume": "A candidate branch for this upstream commit already exists",
  "dependency-verification-unavailable": "The frozen dependency install failed",
  "verification-unavailable": "A candidate check failed without classified diagnostics",
  "baseline-verification-unavailable":
    "The upstream baseline could not be installed or checked, so inherited failures could not be proven",
};
const stops = {
  running: "running",
  published: "landed",
  deployed: "landed",
  "candidate-pushed": "landed",
  "already-synced": "already-current",
  "dry-run-passed": "dry-run",
  observed: "dry-run",
  "skipped-conflicts": "conflict",
  "skipped-busy": "waiting",
  "skipped-deploy-pending": "waiting",
  "skipped-fork-advanced": "waiting",
  "deploy-disabled": "disabled-gate",
  "deploy-failed": "deploy-failed",
  "skipped-deploy-preflight": "deploy-failed",
  "dependency-verification-unavailable": "failed-check",
  "verification-unavailable": "failed-check",
  "baseline-verification-unavailable": "failed-check",
};
// One plain sentence and one fixed category per night, for the ledger and status readers.
export function describeNight(ledger) {
  const conflicts = ledger.conflicts?.filter(Boolean) ?? [];
  if (conflicts.length && stops[ledger.result] !== "landed") {
    const shown = conflicts.slice(0, 12).join(", ");
    const more = conflicts.length > 12 ? ` and ${conflicts.length - 12} more` : "";
    return {
      stop: "conflict",
      reason: `Merging ${ledger.tag ?? "upstream"} into ${ledger.base?.slice(0, 10) ?? "the fork"} conflicts in ${conflicts.length} files: ${shown}${more}. Nothing was merged or deployed.`,
    };
  }
  const reason =
    ledger.stopReason ?? ledger.failure ?? defaultReasons[ledger.result] ?? ledger.result;
  if (ledger.result === "failed" || ledger.result === "needs-parent")
    return {
      stop: /failures absent from the classified baseline/.test(reason) ? "failed-check" : "error",
      reason,
    };
  return { stop: stops[ledger.result] ?? "needs-review", reason };
}
export async function runNightly(configFile, io = {}) {
  const fallbackRoot = NodePath.dirname(NodePath.resolve(configFile));
  let config = {
    repository: fallbackRoot,
    artifactRoot: fallbackRoot,
    node: process.execPath,
    otisCall: "A:/Dev/Projects/Otis/tools/otis-call/otis-call.mjs",
  };
  let configFailure;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(configFile, "utf8"));
    const required = ["repository", "artifactRoot", "node", "taskId", "releaseRoot"];
    if (!parsed?.pcUnattended) required.push("otisCall");
    if (!parsed || required.some((key) => typeof parsed[key] !== "string" || !parsed[key]))
      throw new Error("Nightly config is missing required paths or task identity");
    config = parsed;
  } catch (error) {
    configFailure = error;
  }
  const lock = NodeNet.createServer((s) => s.destroy());
  const pc = config.pcUnattended === true;
  // Fixtures substitute a temporary release root; production stays pinned to the live paths.
  const pcPaths = io.pcPaths ?? { releaseRoot: "A:/Runtime/T3CodeReleases", ssd: /^[AF]:[\\/]/i };
  const ssd = pcPaths.ssd;
  const toolPath = [
    NodePath.dirname(config.node),
    config.pnpmBin,
    process.env.Path ?? process.env.PATH,
  ]
    .filter(Boolean)
    .join(NodePath.delimiter);
  const readJson = (file) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
  const dryRun = io.dryRun ?? process.argv.includes("--dry-run");
  const deployOnlyIndex = process.argv.indexOf("--deploy-only");
  const deployOnly =
    io.deployOnly ?? (deployOnlyIndex < 0 ? null : (process.argv[deployOnlyIndex + 1] ?? ""));
  const night = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const artifact = NodePath.join(
    config.artifactRoot,
    `nightly-${night}-${NodeCrypto.randomUUID()}`,
  );
  try {
    NodeFS.mkdirSync(artifact, { recursive: true });
  } catch (error) {
    configFailure ??= new Error(`Nightly artifact folder could not be created: ${String(error)}`);
  }
  const ledger = { night, startedAt: new Date().toISOString(), artifact, result: "failed" };
  // The release root is what status readers watch; a run that dies stays visible as running.
  const publishNight = (entry) => {
    if (!pc || typeof config.releaseRoot !== "string") return;
    const file = NodePath.join(config.releaseRoot, "last-nightly.json");
    const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    NodeFS.writeFileSync(temporary, JSON.stringify(entry, null, 2));
    NodeFS.renameSync(temporary, file);
  };
  try {
    publishNight({ ...ledger, result: "running", ...describeNight({ result: "running" }) });
  } catch (error) {
    ledger.statusFailure = String(error);
  }
  const run =
    io.run ??
    ((exe, args, cwd = config.repository, allowFailure = false) => {
      const commandArgs =
        exe === "git"
          ? [
              "-c",
              "core.longpaths=true",
              "-c",
              "http.postBuffer=1048576",
              "-c",
              "http.maxRequestBuffer=10485760",
              "-c",
              "gc.auto=0",
              "-c",
              "maintenance.auto=false",
              ...args,
            ]
          : args;
      const result = NodeChildProcess.spawnSync(exe, commandArgs, {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: toolPath,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
        },
      });
      NodeFS.appendFileSync(
        NodePath.join(artifact, "commands.log"),
        `${JSON.stringify({ exe, args, cwd, exit: result.status })}\n${result.stdout ?? ""}${result.stderr ?? ""}\n`,
      );
      if (result.status !== 0 && !allowFailure)
        throw new Error(`Command failed: ${NodePath.basename(exe)} exit ${result.status}`);
      return { code: result.status, text: result.stdout?.trim() ?? "" };
    });
  const git = (...args) => run("git", args).text;
  const queue = (title, cwd, args, command = config.node, environment = {}) => {
    // The build queue rejects PATH and other environment overrides, so the job runs through a
    // wrapper that sets them. The wrapper also trims the runner's oversized PATH for cmd.exe shims.
    const toolDirs =
      pc && deployOnly === null ? [NodePath.dirname(config.node), config.pnpmBin] : [];
    const wrapped = toolDirs.length > 0 || Object.keys(environment).length > 0;
    const jobArgs = wrapped
      ? toolPathArgs(
          NodePath.join(import.meta.dirname, "t3-tool-path.mjs"),
          { path: toolDirs.filter(Boolean), env: environment },
          command,
          args,
        )
      : args;
    const definition = NodePath.join(artifact, `${NodeCrypto.randomUUID()}.job.json`);
    NodeFS.writeFileSync(
      definition,
      JSON.stringify({
        requestId: NodeCrypto.randomUUID(),
        taskId: config.taskId,
        title,
        command: wrapped ? config.node : command,
        args: jobArgs,
        cwd,
        outputs: [artifact],
        lane: "heavy",
        class: command === config.node ? "test-suite" : "build",
      }),
    );
    // The nightly controller is not a build job. Only its bounded owner checks enter the queue.
    return run(
      config.node,
      [NodePath.join(import.meta.dirname, "t3-build-job.mjs"), definition],
      config.repository,
      true,
    ).code;
  };
  let ownedTree = false;
  let createdBranch;
  const skip = (result, reason) => {
    ledger.result = result;
    ledger.stopReason = reason;
    return ledger;
  };
  const worker = (reason) => {
    ledger.stopReason = reason;
    ledger.result = pc ? "failed" : "needs-parent";
  };
  const alert = () => {
    const packet = NodePath.join(artifact, "repair.md");
    NodeFS.writeFileSync(
      packet,
      `Resolve the Windows nightly sync at ${ledger.worktree ?? config.repository}. Stop: ${ledger.stopReason ?? ledger.result}. Preserve docs/fork/FEATURES.md and fork behavior. Read ${config.handoff} and result.json. Verify the candidate before publishing or deploying.\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(artifact, "NEEDS-PARENT.json"),
      JSON.stringify(
        {
          night,
          reason: ledger.stopReason ?? ledger.result,
          result: ledger.result,
          parentChatId: config.parentChatId ?? null,
          branch: ledger.branch ?? null,
          worktree: ledger.worktree ?? null,
          packet,
          conflictCount: ledger.conflicts?.filter(Boolean).length ?? 0,
        },
        null,
        2,
      ),
    );
    const notification = NodePath.join(artifact, "alert.json");
    NodeFS.writeFileSync(
      notification,
      JSON.stringify({
        requestId: `t3-nightly-${NodePath.basename(artifact)}`,
        title: "T3 nightly sync stopped",
        text: `Jared, T3 nightly sync stopped: ${ledger.stopReason ?? ledger.result}. Result: ${ledger.result}. Evidence: ${artifact}/NEEDS-PARENT.json. Parent: ${config.parentChatId ?? "unbound"}.`,
        category: "failures",
        priority: "urgent",
        speak: true,
        project: "t3code",
        taskId: config.taskId,
      }),
    );
    const notified = run(
      config.node,
      [config.otisCall, "call", "tell_jared", `@${notification}`],
      config.repository,
      true,
    );
    ledger.alertDelivered = notified.code === 0;
    if (!ledger.alertDelivered)
      ledger.alertFailure = "tell_jared failed; retained alert.json and NEEDS-PARENT.json";
  };
  const otisReceipt = async () => {
    if (io.registerOutput) return io.registerOutput(ledger);
    const request = {
      requestId: NodeCrypto.randomUUID(),
      taskId: config.taskId,
      kind: "artifact",
      locator: NodePath.join(artifact, "result.json"),
      summary: `PC T3 nightly ${night} ${ledger.result}: ${ledger.reason}`.slice(0, 600),
      repo: null,
      producedBy: { model: null, effort: null, runName: null },
    };
    const body = JSON.stringify(request);
    NodeFS.writeFileSync(NodePath.join(artifact, "otis-receipt-request.json"), body);
    // A Windows scheduled task has no chat origin. The loopback tracker accepts local jobs.
    const response = await fetch("http://127.0.0.1:5197/api/v1/tracker/outputs", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Otis-Actor": "user:local" },
      body,
      redirect: "error",
    });
    if (!response.ok) throw new Error("Otis tracker HTTP " + response.status);
    const receipt = await response.json();
    if (receipt.taskId !== config.taskId || !receipt.recordId?.startsWith("output:"))
      throw new Error("Otis returned an unexpected tracker receipt");
    return receipt.recordId;
  };
  const prepareRelease = (sha, tree) => {
    const candidateTag =
      deployOnly === null
        ? ledger.tag
        : git("show", "-s", "--format=%(trailers:key=Upstream-Nightly,valueonly)", sha);
    const appVersion = selectNightly([candidateTag ?? ""])?.slice(1);
    const release = NodePath.join(config.releaseRoot, sha);
    if (!NodeFS.existsSync(NodePath.join(release, "release.json"))) {
      if (
        queue(
          "Nightly production release build before publication",
          tree,
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            NodePath.join(import.meta.dirname, "t3-prepare-release.ps1"),
            "-Commit",
            sha,
            "-Repository",
            tree,
            "-ReleaseRoot",
            config.releaseRoot,
            "-ArtifactRoot",
            artifact,
            ...(deployOnly === null ? [] : ["-PnpmBin", config.pnpmBin]),
          ],
          NodePath.join(
            process.env.SystemRoot ?? "C:/Windows",
            "System32/WindowsPowerShell/v1.0/powershell.exe",
          ),
          appVersion ? { APP_VERSION: appVersion } : {},
        ) !== 0
      )
        throw new Error("Production build failed before publication");
    }
    const receipt = JSON.parse(NodeFS.readFileSync(NodePath.join(release, "release.json"), "utf8"));
    if (receipt.commit !== sha || !receipt.artifacts?.length)
      throw new Error("Production build receipt identity is invalid");
    if (appVersion && receipt.appVersion !== appVersion)
      throw new Error("Production build receipt has the wrong nightly version");
    for (const item of receipt.artifacts) {
      const file = NodePath.join(release, item.path);
      const hash = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
      if (hash.toLowerCase() !== item.sha256.toLowerCase())
        throw new Error("Production build artifact hash mismatch");
    }
    ledger.buildReceipt = NodePath.join(release, "release.json");
  };
  const deployPc = (sha) => {
    if (
      !process.argv.includes("--deploy-now") &&
      !NodeFS.existsSync(NodePath.join(config.releaseRoot, "auto-deploy-enabled"))
    )
      return skip("deploy-disabled", "Windows release auto-deploy marker is missing");
    const deployment = run(
      config.node,
      [
        NodePath.join(import.meta.dirname, "t3-deploy.mjs"),
        "nightly",
        config.deployConfig,
        NodePath.join(config.releaseRoot, sha),
        ledger.liveBefore,
        // A manual deploy waits out busy chats; push-through skips the wait on Jared's word.
        ...(deployOnly === null
          ? []
          : [process.argv.includes("--push-now") ? "--push-now" : "--wait-idle"]),
      ],
      config.repository,
      true,
    );
    let receipt;
    try {
      receipt = JSON.parse(deployment.text);
    } catch {
      throw new Error("Nightly deploy returned no transaction receipt");
    }
    ledger.deployId = receipt.id;
    if (receipt.idle?.pushedThrough) ledger.interrupted = receipt.idle.interrupted;
    if (receipt.result === "preflight-failed") {
      if (receipt.failure?.includes("Nightly deployment requires zero active turns"))
        return skip("skipped-busy", receipt.failure);
      return skip("skipped-deploy-preflight", receipt.failure);
    }
    if (deployment.code !== 0 || receipt.result !== "healthy")
      return skip("deploy-failed", "Deployment transaction: " + receipt.result);
    ledger.deployUpkeep = receipt.upkeep;
    ledger.liveAfter = sha;
    ledger.result = "deployed";
    return ledger;
  };
  let upkeepAllowed = false;
  try {
    if (configFailure) throw configFailure;
    if (deployOnly !== null) {
      if (!pc || !/^[a-f0-9]{40}$/.test(deployOnly) || process.argv.includes("--observe"))
        throw new Error("--deploy-only requires a full commit SHA and the Jared PC nightly config");
      ledger.mode = "deploy-only";
    }
    lock.listen(config.lockName ?? "\\\\.\\pipe\\otis-t3-nightly-sync");
    await NodeEvents.once(lock, "listening");
    if (
      git("remote", "get-url", "origin") !== "https://github.com/coolnether123/t3code.git" ||
      git("remote", "get-url", "upstream") !== "https://github.com/pingdotgg/t3code.git"
    )
      throw new Error("Unexpected repository owner");
    const forkBranch = config.forkBranch ?? "feat/t3-workers-prototype";
    if (pc) {
      if (
        !["deploy/jared-pc-nightly", "stock/pc-latest-1212"].includes(forkBranch) ||
        config.upstreamBranch !== "main" ||
        !ssd.test(NodeFS.realpathSync(config.repository)) ||
        !ssd.test(NodeFS.realpathSync(config.worktreeRoot)) ||
        !NodeFS.statSync(config.vp).isFile() ||
        !NodeFS.statSync(NodePath.join(config.pnpmBin, "pnpm.cmd")).isFile() ||
        NodePath.resolve(config.releaseRoot).toLowerCase() !==
          NodePath.resolve(pcPaths.releaseRoot).toLowerCase() ||
        NodePath.resolve(config.deployConfig) !==
          NodePath.resolve(config.releaseRoot, "deploy-config.json")
      )
        throw new Error("Expected Jared's PC fork, SSD worktree and native release paths");
      upkeepAllowed = !dryRun && !io.run && !process.argv.includes("--observe");
    } else if (!["main", "feat/t3-workers-prototype"].includes(forkBranch))
      throw new Error("Unsupported fork branch");
    const forkRef = `refs/remotes/origin/${forkBranch}`;
    const fetchOptions = pc ? ["--no-tags", "--no-write-fetch-head"] : [];
    const refreshFork = () =>
      git("fetch", ...fetchOptions, "origin", `+refs/heads/${forkBranch}:${forkRef}`);
    refreshFork();
    let upstreamCommit;
    let tag;
    if (deployOnly === null) {
      const advertisedTags = git("ls-remote", "--tags", "--refs", "upstream", "v*-nightly.*")
        .split(/\r?\n/)
        .map((line) => {
          const [object, ref] = line.split(/\s+/);
          return { object, tag: ref?.replace("refs/tags/", "") };
        });
      tag = selectNightly(advertisedTags.map((entry) => entry.tag ?? ""));
      if (tag) {
        ledger.sourceRef = `refs/tags/${tag}`;
        const nightlyRef = `refs/t3-sync/upstream/${tag}`;
        git("fetch", "upstream", `${ledger.sourceRef}:${nightlyRef}`);
        if (
          git("rev-parse", nightlyRef) !== advertisedTags.find((entry) => entry.tag === tag)?.object
        )
          throw new Error("Upstream tag changed during fetch");
        upstreamCommit = git("rev-parse", `${nightlyRef}^{commit}`);
      } else {
        ledger.sourceRef = "refs/heads/main";
        git("fetch", ...fetchOptions, "upstream", "+refs/heads/main:refs/remotes/upstream/main");
        upstreamCommit = git("rev-parse", "refs/remotes/upstream/main");
        tag = `upstream/main@${upstreamCommit.slice(0, 10)}`;
      }
    }
    ledger.tag = tag;
    ledger.upstreamCommit = upstreamCommit;
    const published = git("rev-parse", forkRef);
    if (pc && deployOnly === null) {
      // Receive-pack authenticates even when the remote already points to this commit.
      ledger.publishReady =
        run(
          "git",
          [
            "-c",
            "push.followTags=false",
            "push",
            "--dry-run",
            "origin",
            published + ":refs/heads/" + forkBranch,
          ],
          config.repository,
          true,
        ).code === 0;
    }
    let base = published;
    const ancestor = (older, newer) => {
      const result = run(
        "git",
        ["merge-base", "--is-ancestor", older, newer],
        config.repository,
        true,
      );
      if (result.code !== 0 && result.code !== 1)
        throw new Error("Could not compare fork ancestry");
      return result.code === 0;
    };
    const verification = (sha) => NodePath.join(config.artifactRoot, "pc-verified", sha + ".json");
    if (pc) {
      const state = readJson(NodePath.join(config.releaseRoot, "state.json"));
      if (state.pending)
        return skip("skipped-deploy-pending", "Windows release recovery is pending");
      const live = NodePath.basename(state.current);
      if (
        !/^[a-f0-9]{40}$/.test(live) ||
        NodePath.resolve(state.current) !== NodePath.resolve(config.releaseRoot, live) ||
        readJson(NodePath.join(state.current, "release.json")).commit !== live
      )
        throw new Error("Current Windows release identity could not be verified");
      ledger.liveBefore = live;
      if (deployOnly === null) {
        git("cat-file", "-e", `${live}^{commit}`);
        base = live;
      } else if (!ancestor(live, published)) {
        if (!ancestor(published, live))
          return skip(
            "skipped-fork-diverged",
            "The published PC fork and live release have diverged",
          );
        base = live;
      }
    }
    ledger.base = base;
    if (pc) {
      const proof = run(
        config.node,
        [NodePath.join(import.meta.dirname, "t3-deploy.mjs"), "owners", config.deployConfig],
        config.repository,
        true,
      );
      if (proof.code !== 0) throw new Error("Cannot attest to the two Windows release supervisors");
      const owners = JSON.parse(proof.text);
      if (
        owners.length !== 2 ||
        owners.some((owner) => NodePath.basename(owner.release) !== ledger.liveBefore)
      )
        throw new Error("Live Windows release changed during nightly preparation");
      ledger.ownerModes = owners.map((owner) => owner.mode);
    }
    if (deployOnly !== null) {
      const localFork = `refs/heads/${forkBranch}`;
      if (deployOnly !== published || git("rev-parse", localFork) !== deployOnly)
        throw new Error("Deploy-only requires the same exact local and published PC fork tip");
      if (base !== published) throw new Error("Deploy-only cannot move the live PC fork backward");
      ledger.commit = deployOnly;
      if (deployOnly === ledger.liveBefore)
        return skip("already-synced", "The requested PC fork tip is already live");
      if (dryRun) {
        ledger.result = "dry-run-passed";
        return ledger;
      }
      prepareRelease(deployOnly, config.repository);
      refreshFork();
      if (git("rev-parse", forkRef) !== deployOnly || git("rev-parse", localFork) !== deployOnly)
        return skip("skipped-fork-advanced", "The PC fork advanced during release preparation");
      return deployPc(deployOnly);
    }
    if (process.argv.includes("--observe")) {
      ledger.sourceIntegrated =
        run("git", ["cat-file", "-e", `${base}:docs/fork/FEATURES.md`], config.repository, true)
          .code === 0;
      ledger.alreadySynced =
        run("git", ["merge-base", "--is-ancestor", upstreamCommit, base], config.repository, true)
          .code === 0;
      ledger.result = "observed";
      return ledger;
    }
    if (
      forkBranch !== "stock/pc-latest-1212" &&
      run("git", ["cat-file", "-e", `${base}:docs/fork/FEATURES.md`], config.repository, true)
        .code !== 0
    ) {
      ledger.result = "awaiting-source-integration";
      return ledger;
    }
    if (
      !dryRun &&
      run("git", ["merge-base", "--is-ancestor", upstreamCommit, base], config.repository, true)
        .code === 0
    ) {
      if (pc && base !== ledger.liveBefore && NodeFS.existsSync(verification(base))) {
        const proof = readJson(verification(base));
        if (
          proof.commit !== base ||
          NodePath.resolve(proof.buildReceipt) !==
            NodePath.resolve(config.releaseRoot, base, "release.json") ||
          !NodeFS.existsSync(proof.buildReceipt)
        )
          throw new Error("Published candidate verification receipt is invalid");
        ledger.commit = base;
        ledger.buildReceipt = proof.buildReceipt;
        return deployPc(base);
      }
      return skip("already-synced", "The selected upstream commit is already integrated");
    }
    if (pc) {
      const preview = run(
        "git",
        ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, upstreamCommit],
        config.repository,
        true,
      );
      // A conflicted preview no longer stops the night: the candidate merge replays recorded
      // resolutions and runs the fork's resolvers, and only what they leave stops it.
      if (preview.code === 1) {
        ledger.previewConflicts = preview.text.split(/\r?\n/).slice(1).filter(Boolean);
        if (!ledger.previewConflicts.length)
          throw new Error("Merge preview failed without conflict paths");
      } else if (preview.code !== 0) throw new Error("Upstream merge preview failed");
    }
    if (pc && !ledger.publishReady)
      return skip(
        "publish-unavailable",
        "Scheduled Windows account could not authenticate to the PC fork",
      );
    const branch = `sync/t3-nightly-${night}-${base.slice(0, 8)}${dryRun ? `-dry-${NodeCrypto.randomUUID().slice(0, 8)}` : ""}`;
    const candidateBranch = pc ? `nightly/jared-pc/${tag.replaceAll("/", "-")}` : branch;
    if (pc && !dryRun) {
      const candidateRef = `refs/heads/${candidateBranch}`;
      const advertised = git("ls-remote", "origin", candidateRef).split(/\s+/)[0];
      if (advertised) {
        const remoteRef = `refs/remotes/origin/${candidateBranch}`;
        git("fetch", ...fetchOptions, "origin", `${candidateRef}:${remoteRef}`);
        const sha = git("rev-parse", remoteRef);
        const file = verification(sha);
        if (
          sha !== advertised ||
          git("rev-list", "--parents", "-n", "1", sha) !== `${sha} ${upstreamCommit}` ||
          !NodeFS.existsSync(file)
        )
          return skip(
            "skipped-candidate-review",
            "Published candidate needs exact-source verification",
          );
        const proof = readJson(file);
        if (proof.commit !== sha || proof.base !== base || proof.upstreamCommit !== upstreamCommit)
          return skip("skipped-candidate-review", "Published candidate has a different fork base");
        ledger.branch = candidateBranch;
        ledger.commit = sha;
        prepareRelease(sha, config.repository);
        return deployPc(sha);
      }
    }
    if (
      run(
        "git",
        ["show-ref", "--verify", "--quiet", `refs/heads/${dryRun ? branch : candidateBranch}`],
        config.repository,
        true,
      ).code === 0
    ) {
      ledger.branch = candidateBranch;
      ledger.result = "existing-candidate-needs-resume";
      return ledger;
    }
    const tree = NodePath.join(
      config.worktreeRoot ?? NodePath.dirname(config.repository),
      `t3-sync-${night}-${NodeCrypto.randomUUID().slice(0, 8)}`,
    );
    NodeFS.mkdirSync(NodePath.dirname(tree), { recursive: true });
    if (
      NodePath.dirname(NodePath.resolve(tree)) !==
      NodePath.resolve(config.worktreeRoot ?? NodePath.dirname(config.repository))
    )
      throw new Error("Unsafe candidate worktree path");
    ledger.worktree = tree;
    ledger.branch = candidateBranch;
    git(
      "worktree",
      "add",
      "-b",
      dryRun ? branch : candidateBranch,
      tree,
      pc ? upstreamCommit : base,
    );
    ownedTree = true;
    createdBranch = dryRun ? branch : candidateBranch;
    // rerere replays the resolutions recorded when a person merged an earlier nightly; the fork's
    // resolvers then settle translation catalogs and fork-owned files.
    const merge = run(
      "git",
      [
        "-c",
        "rerere.enabled=true",
        "-c",
        "rerere.autoupdate=true",
        ...(pc
          ? ["merge", "--squash", "--no-commit", base]
          : ["merge", "--no-ff", "--no-commit", upstreamCommit]),
      ],
      tree,
      true,
    );
    if (merge.code !== 0) {
      ledger.conflicts = run("git", ["diff", "--name-only", "--diff-filter=U"], tree).text.split(
        /\r?\n/,
      );
      if (ledger.conflicts.some(Boolean)) {
        // PC candidates start at upstream and squash the fork in, so the fork is index stage 3.
        const resolution = resolveNightlyConflicts(tree, pc ? 3 : 2);
        ledger.resolution = resolution;
        ledger.conflicts = resolution.unresolved;
        NodeFS.writeFileSync(
          NodePath.join(artifact, "resolution.json"),
          JSON.stringify(resolution, null, 2),
        );
      }
      if (pc && ledger.conflicts.length)
        return skip(
          "skipped-conflicts",
          `${ledger.conflicts.length} conflicts need a person: ${ledger.conflicts.join(", ")}`,
        );
      const budgetPath = "apps/server/src/provider/agentContextBudget.json";
      if (ledger.conflicts.includes(budgetPath)) {
        const deltaPath = "docs/fork/agent-context-delta.json";
        try {
          const delta = JSON.parse(run("git", ["show", `${base}:${deltaPath}`], tree).text);
          const ancestor = run("git", ["merge-base", base, upstreamCommit], tree).text;
          const original = JSON.parse(run("git", ["show", `${ancestor}:${budgetPath}`], tree).text);
          const fork = JSON.parse(run("git", ["show", `${base}:${budgetPath}`], tree).text);
          const upstream = JSON.parse(
            run("git", ["show", `${upstreamCommit}:${budgetPath}`], tree).text,
          );
          if (
            Object.keys(upstream).some(
              (key) =>
                !Number.isSafeInteger(delta[key]) || fork[key] !== original[key] + delta[key],
            )
          )
            throw new Error("Documented fork delta no longer matches the fork budget");
          const resolved = Object.fromEntries(
            Object.entries(upstream).map(([key, value]) => [key, value + delta[key]]),
          );
          NodeFS.writeFileSync(
            NodePath.join(tree, budgetPath),
            JSON.stringify(resolved, null, 2) + "\n",
          );
          run("git", ["add", "--", budgetPath], tree);
          ledger.contextBudget = { upstream, delta, resolved };
          ledger.conflicts = ledger.conflicts.filter((path) => path !== budgetPath);
        } catch (error) {
          worker(
            `Context budget conflict: upstream numbers plus ${deltaPath} could not be verified. ${String(error)}`,
          );
          return ledger;
        }
      }
      if (ledger.conflicts.filter(Boolean).length) {
        worker(`Merge conflicts: ${ledger.conflicts.join(", ")}`);
        return ledger;
      }
      if (!ledger.contextBudget && !ledger.resolution) {
        worker("Merge failed without conflicts; inspect commands.log");
        return ledger;
      }
    }
    const diffBase = pc ? upstreamCommit : base;
    if (forkBranch !== "stock/pc-latest-1212") {
      const inventory = NodePath.join(tree, "docs/fork/FEATURES.md");
      let features = NodeFS.readFileSync(inventory, "utf8");
      for (const row of run(
        "git",
        ["diff", "--name-status", "--find-renames", diffBase],
        tree,
      ).text.split(/\r?\n/)) {
        const [status, from, to] = row.split("\t");
        if (status.startsWith("R") && from && to) features = features.replaceAll(from, to);
      }
      NodeFS.writeFileSync(inventory, features);
      run("git", ["add", "--", "docs/fork/FEATURES.md"], tree);
    }
    const files = run("git", ["diff", "--name-only", diffBase], tree)
      .text.split(/\r?\n/)
      .filter(Boolean);
    const fileJson = NodePath.join(artifact, "changed.json");
    NodeFS.writeFileSync(fileJson, JSON.stringify(files));
    const vp = config.vp ?? NodePath.join(config.repository, "node_modules/vite-plus/bin/vp");
    if (queue("Nightly frozen dependency install", tree, [vp, "i", "--frozen-lockfile"]) !== 0) {
      ledger.result = "dependency-verification-unavailable";
      return ledger;
    }
    const candidateChecks = NodePath.join(artifact, "candidate");
    queue("Nightly all-package typecheck and affected tests", tree, [
      NodePath.join(import.meta.dirname, "t3-nightly-check.mjs"),
      tree,
      candidateChecks,
      fileJson,
      diffBase,
    ]);
    const candidate = JSON.parse(
      NodeFS.readFileSync(NodePath.join(candidateChecks, "checks.json"), "utf8"),
    );
    if (candidate.some((check) => check.exit !== 0 && !check.classified)) {
      ledger.result = "verification-unavailable";
      ledger.failedChecks = candidate.filter((check) => check.exit !== 0);
      return ledger;
    }
    if (!candidate.every((c) => c.exit === 0)) {
      const tagSha = upstreamCommit;
      const key = NodeCrypto.createHash("sha256")
        .update(
          JSON.stringify({
            tagSha,
            base,
            files,
            lintChecker: NodeFS.readFileSync(
              NodePath.join(import.meta.dirname, "t3-nightly-lint.mjs"),
              "utf8",
            ),
            node: process.version,
            checker: NodeFS.readFileSync(
              NodePath.join(import.meta.dirname, "t3-nightly-check.mjs"),
              "utf8",
            ),
          }),
        )
        .digest("hex");
      const cache = NodePath.join(config.artifactRoot, "baseline-cache", key);
      if (!NodeFS.existsSync(NodePath.join(cache, "checks.json"))) {
        const baseline = NodePath.join(NodePath.dirname(tree), `t3-baseline-${key.slice(0, 12)}`);
        git("worktree", "add", "--detach", baseline, tagSha);
        ledger.baselineWorktree = baseline;
        if (
          queue("Nightly baseline frozen install", baseline, [vp, "i", "--frozen-lockfile"]) !== 0
        ) {
          ledger.result = "baseline-verification-unavailable";
          return ledger;
        }
        queue("Nightly same-tag baseline", baseline, [
          NodePath.join(import.meta.dirname, "t3-nightly-check.mjs"),
          baseline,
          cache,
          fileJson,
        ]);
      }
      const baselineChecks = JSON.parse(
        NodeFS.readFileSync(NodePath.join(cache, "checks.json"), "utf8"),
      );
      if (baselineChecks.some((check) => check.exit !== 0 && !check.classified)) {
        ledger.result = "baseline-verification-unavailable";
        return ledger;
      }
      if (!compareChecks(candidate, baselineChecks)) {
        worker(
          "Candidate has failures absent from the classified baseline; inspect candidate and cached baseline",
        );
        return ledger;
      }
      ledger.inheritedFailures = candidate.filter((c) => c.exit !== 0);
    }
    const commonDir = git("rev-parse", "--path-format=absolute", "--git-common-dir");
    const hooks = NodePath.join(NodePath.dirname(commonDir), ".vite-hooks/_");
    if (!NodeFS.existsSync(NodePath.join(hooks, "pre-commit")))
      throw new Error("Required commit hooks are missing");
    if (
      NodeFS.existsSync(run("git", ["rev-parse", "--git-path", "MERGE_HEAD"], tree).text) ||
      run("git", ["status", "--porcelain", "--untracked-files=no"], tree).text
    )
      run(
        "git",
        [
          "-c",
          "core.hooksPath=" + hooks,
          "commit",
          "-m",
          `chore(sync): integrate ${tag}\n\nUpstream-Nightly: ${tag}\nOtis-Task: ${config.taskId}`,
        ],
        tree,
      );
    const sha = run("git", ["rev-parse", "HEAD"], tree).text;
    ledger.commit = sha;
    prepareRelease(sha, tree);
    run(
      config.node,
      [
        NodePath.join(import.meta.dirname, "t3-nightly-task-links.mjs"),
        config.taskLinkCheck,
        forkRef,
        upstreamCommit,
      ],
      tree,
    );
    if (dryRun) {
      refreshFork();
      if (git("rev-parse", forkRef) !== published) throw new Error("Fork advanced during dry run");
      run(
        "git",
        [
          "-c",
          "push.followTags=false",
          "push",
          "--dry-run",
          "origin",
          `${sha}:refs/heads/${pc ? candidateBranch : forkBranch}`,
        ],
        tree,
      );
      ledger.result = "dry-run-passed";
      return ledger;
    }
    if (pc) {
      const file = verification(sha);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(
        file,
        JSON.stringify({ commit: sha, base, upstreamCommit, buildReceipt: ledger.buildReceipt }),
      );
      refreshFork();
      if (git("rev-parse", forkRef) !== published)
        return skip("skipped-fork-advanced", "The published PC fork advanced during verification");
      run(
        "git",
        ["-c", "push.followTags=false", "push", "origin", sha + ":refs/heads/" + candidateBranch],
        tree,
      );
      ledger.published = true;
      return deployPc(sha);
    }
    run("git", ["-c", "push.followTags=false", "push", "-u", "origin", branch], tree);
    ledger.result = "candidate-pushed";
    const deployEnabled = NodeFS.existsSync(
      NodePath.join(config.releaseRoot, "auto-deploy-enabled"),
    );
    if (config.autoPublish || deployEnabled) {
      refreshFork();
      if (git("rev-parse", forkRef) !== base)
        throw new Error("Fork advanced; candidate requires reintegration");
      run(
        "git",
        ["-c", "push.followTags=false", "push", "origin", `${sha}:refs/heads/${forkBranch}`],
        tree,
      );
      ledger.result = "published";
    }
    if (deployEnabled) {
      const deployed = run(
        NodePath.join(
          process.env.SystemRoot ?? "C:/Windows",
          "System32/WindowsPowerShell/v1.0/powershell.exe",
        ),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-WindowStyle",
          "Hidden",
          "-File",
          NodePath.join(tree, "scripts/t3-deploy.ps1"),
          "-Commit",
          sha,
          "-Config",
          config.deployConfig,
        ],
        tree,
        true,
      );
      if (deployed.code !== 0) throw new Error("Deployment failed; inspect deployment receipt");
      ledger.result = "deployed";
    }
  } catch (error) {
    ledger.failure = String(error);
    worker(ledger.failure);
  } finally {
    const removeOwnedTree = (tree) => {
      try {
        detachWindowsBuildLinks(tree);
      } catch {
        return false;
      }
      return (
        run("git", ["worktree", "remove", "--force", tree], config.repository, true).code === 0
      );
    };
    if (ledger.baselineWorktree) {
      if (!removeOwnedTree(ledger.baselineWorktree)) {
        ledger.cleanupFailure = "Could not remove the owned upstream baseline worktree";
        if (!pc) worker(ledger.cleanupFailure);
      }
    }
    if (
      ownedTree &&
      (pc || ["published", "deployed", "already-synced", "dry-run-passed"].includes(ledger.result))
    ) {
      ledger.worktreeRemoved = removeOwnedTree(ledger.worktree);
      if (!ledger.worktreeRemoved) {
        ledger.cleanupFailure = "Could not remove the owned candidate worktree";
        if (!pc) worker(ledger.cleanupFailure);
      }
    }
    // An unpublished PC candidate branch would block the same upstream commit next night.
    if (pc && createdBranch && ledger.worktreeRemoved && !ledger.published) {
      ledger.branchRemoved =
        run("git", ["branch", "-D", createdBranch], config.repository, true).code === 0;
      if (!ledger.branchRemoved)
        ledger.cleanupFailure = "Could not remove the unpublished candidate branch";
    }
    ledger.exitCode =
      quietResults.includes(ledger.result) || (!pc && ledger.result.startsWith("skipped-")) ? 0 : 1;
    if (pc && ledger.cleanupFailure) ledger.exitCode = 1;
    if (ledger.exitCode !== 0 && !pc) {
      try {
        alert();
      } catch (error) {
        ledger.alertFailure = String(error);
      }
    }
    if (upkeepAllowed) {
      try {
        const log = NodePath.join(config.artifactRoot, "storage-upkeep.jsonl");
        ledger.storageUpkeep = applyStoragePlan(
          nightlyStoragePlan(config.artifactRoot, artifact),
          log,
        );
        const worktreeRoots = config.storageWorktreeRoot
          ? [config.storageWorktreeRoot]
          : [
              NodePath.join(NodePath.parse(config.releaseRoot).root, "Dev", "Worktrees"),
              config.worktreeRoot,
            ].filter(Boolean);
        ledger.storageUpkeep.worktreesRemoved = 0;
        for (const root of new Set(worktreeRoots.map((entry) => NodePath.resolve(entry)))) {
          const worktrees = cleanWorktrees(root, log, {
            protect: [config.repository, ledger.worktree, ledger.baselineWorktree],
          });
          ledger.storageUpkeep.worktreesRemoved += worktrees.removed.length;
        }
      } catch (error) {
        ledger.storageUpkeepError = error.code ?? error.message;
      }
    }
    ledger.finishedAt = new Date().toISOString();
    Object.assign(ledger, describeNight(ledger));
    const records = [
      () =>
        NodeFS.writeFileSync(
          NodePath.join(artifact, "result.json"),
          JSON.stringify(ledger, null, 2),
        ),
      () =>
        NodeFS.appendFileSync(
          NodePath.join(config.artifactRoot, "nightly-ledger.jsonl"),
          JSON.stringify(ledger) + "\n",
        ),
      () => publishNight(ledger),
    ];
    if (pc) {
      try {
        records[0]();
        ledger.otisOutputId = await otisReceipt();
        ledger.otisReceiptRegistered = true;
      } catch (error) {
        ledger.otisReceiptRegistered = false;
        ledger.otisReceiptFailure = error.message;
        ledger.exitCode = 1;
      }
    }
    // Each record is written on its own so one unwritable disk cannot hide the night.
    for (const record of records) {
      try {
        record();
      } catch (error) {
        ledger.exitCode = 1;
        ledger.recordFailure = String(error);
      }
    }
    if (lock.listening)
      await new Promise((resolve, reject) =>
        lock.close((error) => (error ? reject(error) : resolve())),
      );
  }
  return ledger;
}
if (process.argv[1] === import.meta.filename) {
  const result = await runNightly(process.argv[2]);
  console.log(JSON.stringify(result));
  process.exitCode = result.exitCode;
}
