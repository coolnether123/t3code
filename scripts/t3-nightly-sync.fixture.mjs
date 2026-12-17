import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import { selectNightly, compareChecks, runNightly } from "./t3-nightly-sync.mjs";
import { releaseStatus } from "./t3-deploy.mjs";
import { unwrapToolJob } from "./t3-tool-path.mjs";
NodeTest.test("nightly selection sorts numeric sequence and ignores other tags", () => {
  NodeAssert.equal(
    selectNightly([
      "v0.1.3-nightly.20261024.99",
      "v0.1.3-nightly.20261024.100",
      "v9.0.0",
      "v0.1.3-nightly.20261023.999",
    ]),
    "v0.1.3-nightly.20261024.100",
  );
});
NodeTest.test("inherited failures require exact classified baseline evidence", () => {
  const failure = {
    name: "typecheck",
    exit: 1,
    classified: true,
    failures: ["TS123 exact diagnostic"],
  };
  NodeAssert.equal(compareChecks([failure], [failure]), true);
  NodeAssert.equal(compareChecks([failure], [{ ...failure, failures: ["different"] }]), false);
  NodeAssert.equal(compareChecks([{ ...failure, classified: false }], [failure]), false);
  NodeAssert.equal(compareChecks([{ ...failure, failures: [] }], [failure]), false);
  NodeAssert.equal(compareChecks([{ ...failure, exit: 0 }], []), true);
});

async function pcNight(t, kind) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-nightly-pc-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const repository = NodePath.join(root, "Worktrees/owner");
  const worktreeRoot = NodePath.dirname(repository);
  const releaseRoot = NodePath.join(root, "releases");
  const artifactRoot = NodePath.join(root, "artifacts");
  const git = (args, cwd = repository, allowFailure = false) => {
    const result = NodeChildProcess.spawnSync("git", ["-c", "gc.auto=0", ...args], {
      cwd,
      windowsHide: true,
      encoding: "utf8",
    });
    if (result.status !== 0 && !allowFailure) throw new Error(result.stderr);
    return { code: result.status, text: result.stdout.trim() };
  };
  const write = (file, text) => {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  };
  const commit = (cwd, message) => {
    git(["add", "."], cwd);
    git(["-c", "core.hooksPath=NUL", "commit", "-m", message], cwd);
    return git(["rev-parse", "HEAD"], cwd).text;
  };
  NodeFS.mkdirSync(repository, { recursive: true });
  for (const name of ["origin", "upstream"]) git(["init", "--bare", NodePath.join(root, name)]);
  git(["init"]);
  git(["config", "user.name", "Fixture"]);
  git(["config", "user.email", "fixture@example.invalid"]);
  git(["remote", "add", "origin", NodePath.join(root, "origin")]);
  git(["remote", "add", "upstream", NodePath.join(root, "upstream")]);
  write(NodePath.join(repository, "src/old.ts"), "export const original = 1;\n");
  const catalog = "apps/web/src/i18n/translations/en.json";
  const usage = "apps/web/src/state/usage.ts";
  const catalogText = (entries) =>
    `{\n${entries.map(([key, value]) => `  "${key}": "${value}"`).join(",\n")}\n}\n`;
  if (kind === "resolvable") {
    write(
      NodePath.join(repository, catalog),
      catalogText([
        ["a", "A"],
        ["z", "Z"],
      ]),
    );
    write(NodePath.join(repository, usage), "export const usage = 1;\n");
  }
  const base = commit(repository, "shared base");
  write(NodePath.join(repository, "docs/fork/FEATURES.md"), "Preserve src/fork.ts.\n");
  write(NodePath.join(repository, "src/fork.ts"), "export const fork = true;\n");
  if (kind === "conflict")
    write(NodePath.join(repository, "src/old.ts"), "export const original = 2;\n");
  if (kind === "resolvable") {
    write(
      NodePath.join(repository, catalog),
      catalogText([
        ["a", "A"],
        ["fork", "F"],
        ["z", "Z"],
      ]),
    );
    write(NodePath.join(repository, usage), "export const usage = 2;\n");
  }
  const live = commit(repository, "PC fork");
  git(["push", "origin", "HEAD:refs/heads/deploy/jared-pc-nightly"]);
  const upstreamTree = NodePath.join(root, "upstream-source");
  git(["worktree", "add", "--detach", upstreamTree, base]);
  if (kind === "conflict")
    write(NodePath.join(upstreamTree, "src/old.ts"), "export const original = 3;\n");
  else if (kind === "resolvable") {
    write(
      NodePath.join(upstreamTree, catalog),
      catalogText([
        ["a", "A"],
        ["up", "U"],
        ["z", "Z"],
      ]),
    );
    write(NodePath.join(upstreamTree, usage), "export const usage = 3;\n");
  } else write(NodePath.join(upstreamTree, "src/upstream.ts"), "export const upstream = true;\n");
  commit(upstreamTree, "upstream main");
  git(["push", "upstream", "HEAD:refs/heads/main"], upstreamTree);
  git(["worktree", "remove", "--force", upstreamTree]);
  write(NodePath.join(repository, ".vite-hooks/_/pre-commit"), "#!/bin/sh\nexit 0\n");
  const liveRelease = NodePath.join(releaseRoot, live);
  write(NodePath.join(liveRelease, "release.json"), JSON.stringify({ commit: live }));
  write(
    NodePath.join(releaseRoot, "state.json"),
    JSON.stringify({ version: 1, current: liveRelease, good: [liveRelease], pending: null }),
  );
  write(NodePath.join(releaseRoot, "deploy-config.json"), "{}");
  write(NodePath.join(releaseRoot, "auto-deploy-enabled"), "fixture opt-in");
  write(NodePath.join(root, "bin/pnpm.cmd"), "");
  write(NodePath.join(root, "vp"), "");
  const config = {
    pcUnattended: true,
    repository,
    worktreeRoot,
    forkBranch: "deploy/jared-pc-nightly",
    upstreamBranch: "main",
    node: process.execPath,
    vp: NodePath.join(root, "vp"),
    pnpmBin: NodePath.join(root, "bin"),
    artifactRoot,
    releaseRoot,
    deployConfig: NodePath.join(releaseRoot, "deploy-config.json"),
    taskLinkCheck: "synthetic-task-links",
    taskId: "agenda-task:440fbda6c8ef4976918ad28c2994d0ac",
    lockName: `\\\\.\\pipe\\t3-nightly-fixture-${NodeCrypto.randomUUID()}`,
  };
  const file = NodePath.join(root, "pc-nightly-config.json");
  write(file, JSON.stringify(config));
  const deploys = [];
  const outputs = [];
  let runningMarker;
  const io = {
    pcPaths: { releaseRoot, ssd: /./ },
    registerOutput: async (ledger) => {
      outputs.push(structuredClone(ledger));
      return "output:fixture";
    },
    run(exe, args, cwd = repository, allowFailure = false) {
      if (exe === "git") {
        if (args[0] === "remote" && args[1] === "get-url")
          return {
            code: 0,
            text:
              args[2] === "origin"
                ? "https://github.com/coolnether123/t3code.git"
                : "https://github.com/pingdotgg/t3code.git",
          };
        return git(args, cwd, allowFailure);
      }
      if (args[0].endsWith("t3-deploy.mjs") && args[1] === "owners") {
        runningMarker ??= JSON.parse(
          NodeFS.readFileSync(NodePath.join(releaseRoot, "last-nightly.json"), "utf8"),
        );
        return {
          code: 0,
          text: JSON.stringify(["server", "web"].map((mode) => ({ mode, release: liveRelease }))),
        };
      }
      if (args[0].endsWith("t3-deploy.mjs") && args[1] === "nightly") {
        deploys.push(args);
        return { code: 0, text: JSON.stringify({ id: "fixture-deploy", result: "healthy" }) };
      }
      if (args[0].endsWith("t3-nightly-task-links.mjs")) return { code: 0, text: "" };
      if (args[0].endsWith("t3-build-job.mjs")) {
        const job = unwrapToolJob(JSON.parse(NodeFS.readFileSync(args[1], "utf8")));
        if (NodePath.basename(job.command).toLowerCase() === "powershell.exe") {
          const sha = git(["rev-parse", "HEAD"], job.cwd).text;
          write(NodePath.join(releaseRoot, sha, "artifact.txt"), "");
          write(
            NodePath.join(releaseRoot, sha, "release.json"),
            JSON.stringify({
              commit: sha,
              artifacts: [
                {
                  path: "artifact.txt",
                  sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                },
              ],
            }),
          );
          return { code: 0, text: "" };
        }
        if (job.args[0].endsWith("t3-nightly-check.mjs")) {
          const failed = kind === "failed-check" && !job.cwd.includes("t3-baseline-");
          write(
            NodePath.join(job.args[2], "checks.json"),
            JSON.stringify([
              {
                name: "typecheck",
                exit: failed ? 1 : 0,
                classified: true,
                failures: failed ? ["src/fork.ts: error TS2322: synthetic regression"] : [],
              },
            ]),
          );
          return { code: failed ? 1 : 0, text: "" };
        }
        return { code: 0, text: "" };
      }
      throw new Error(`Unexpected external action: ${exe} ${args.join(" ")}`);
    },
  };
  const outcome = await runNightly(file, io);
  const ledger = NodeFS.readFileSync(NodePath.join(artifactRoot, "nightly-ledger.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const status = releaseStatus(releaseRoot);
  NodeAssert.equal(ledger.length, 1);
  NodeAssert.equal(runningMarker.result, "running");
  NodeAssert.deepEqual(status.lastNightly, ledger[0]);
  NodeAssert.equal(status.nightlyOverdue, false);
  NodeAssert.equal(releaseStatus(releaseRoot, Date.now() + 27 * 3600 * 1000).nightlyOverdue, true);
  NodeAssert.equal(outputs.length, 1);
  NodeAssert.equal(outputs[0].reason, ledger[0].reason);
  const leftovers = NodeFS.readdirSync(worktreeRoot).filter((name) => name !== "owner");
  NodeAssert.deepEqual(leftovers, []);
  NodeAssert.equal(git(["worktree", "list", "--porcelain"]).text.match(/^worktree /gm).length, 1);
  return {
    outcome,
    entry: ledger[0],
    deploys,
    localCandidates: git(["branch", "--list", "nightly/*"]).text,
    remoteCandidates: git(["ls-remote", "origin", "refs/heads/nightly/*"]).text,
    releaseRoot,
    artifactRoot,
    repository,
  };
}

NodeTest.test("a PC night with an upstream conflict stops clean and names the files", async (t) => {
  const night = await pcNight(t, "conflict");
  NodeAssert.equal(night.entry.result, "skipped-conflicts");
  NodeAssert.equal(night.entry.stop, "conflict");
  NodeAssert.deepEqual(night.entry.conflicts, ["src/old.ts"]);
  NodeAssert.match(night.entry.reason, /conflicts in 1 files: src\/old\.ts\. Nothing was merged/);
  NodeAssert.equal(night.outcome.exitCode, 1);
  NodeAssert.notEqual(night.entry.worktreeRemoved, false);
  NodeAssert.deepEqual(night.deploys, []);
  NodeAssert.equal(night.localCandidates, "");
  NodeAssert.equal(night.remoteCandidates, "");
});

NodeTest.test("a PC night resolves catalog and fork-owned conflicts and deploys", async (t) => {
  const night = await pcNight(t, "resolvable");
  NodeAssert.equal(night.entry.result, "deployed", night.entry.reason);
  NodeAssert.deepEqual(night.entry.resolution.catalogs, ["apps/web/src/i18n/translations/en.json"]);
  NodeAssert.deepEqual(night.entry.resolution.forkOwned, ["apps/web/src/state/usage.ts"]);
  NodeAssert.deepEqual(night.entry.resolution.unresolved, []);
  NodeAssert.equal(night.deploys.length, 1);
  const show = (path) =>
    NodeChildProcess.spawnSync("git", ["show", `${night.entry.commit}:${path}`], {
      cwd: night.repository,
      encoding: "utf8",
    }).stdout;
  NodeAssert.deepEqual(Object.keys(JSON.parse(show("apps/web/src/i18n/translations/en.json"))), [
    "a",
    "fork",
    "up",
    "z",
  ]);
  NodeAssert.equal(show("apps/web/src/state/usage.ts"), "export const usage = 2;\n");
});

NodeTest.test("a PC night whose checks fail never publishes or deploys", async (t) => {
  const night = await pcNight(t, "failed-check");
  NodeAssert.equal(night.entry.result, "failed");
  NodeAssert.equal(night.entry.stop, "failed-check");
  NodeAssert.match(night.entry.reason, /failures absent from the classified baseline/);
  NodeAssert.equal(night.outcome.exitCode, 1);
  NodeAssert.deepEqual(night.deploys, []);
  NodeAssert.equal(night.entry.published, undefined);
  NodeAssert.equal(night.entry.worktreeRemoved, true);
  NodeAssert.equal(night.entry.branchRemoved, true);
  NodeAssert.equal(night.localCandidates, "");
  NodeAssert.equal(night.remoteCandidates, "");
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(night.artifactRoot, "pc-verified")), false);
});

NodeTest.test("a PC night with passing checks publishes and deploys the build", async (t) => {
  const night = await pcNight(t, "green");
  NodeAssert.equal(night.entry.result, "deployed", night.entry.reason);
  NodeAssert.equal(night.entry.stop, "landed");
  NodeAssert.equal(night.outcome.exitCode, 0);
  NodeAssert.equal(night.deploys.length, 1);
  NodeAssert.equal(night.deploys[0][3], NodePath.join(night.releaseRoot, night.entry.commit));
  NodeAssert.match(night.remoteCandidates, new RegExp(`^${night.entry.commit}\\s`));
  NodeAssert.ok(
    NodeFS.existsSync(
      NodePath.join(night.artifactRoot, "pc-verified", `${night.entry.commit}.json`),
    ),
  );
});
