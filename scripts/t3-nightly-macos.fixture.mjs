import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { runMacNightly, validateMacConfig } from "./t3-nightly-macos.mjs";
import { nightlyPlist } from "./register-t3-nightly-macos.mjs";

const fixtureBase = "1".repeat(40);
const candidate = "2".repeat(40);
const host = (user) => ({
  home: `/Users/${user}`,
  hostname: "fixture",
  environmentId: "fixture",
  sourceRoot: `/Users/${user}/source`,
  baseDir: `/Users/${user}/.t3`,
  node: "/node",
  wsRequireFrom: "/ws/package.json",
  nativeSocket: "/native.sock",
  backupRoot: `/Users/${user}/backups`,
});

async function scenario(kind, review) {
  const base = review?.base ?? fixtureBase;
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-nightly-fixture-"));
  const isolated = kind.startsWith("elora-");
  const workspace = review?.workspace ?? NodePath.join(directory, "candidate");
  const current = kind === "elora-current" || kind === "elora-reinstalled";
  const config = {
    platform: "darwin",
    repository: "/Users/christinesmith/Developer/t3code",
    branch: "christine/t3-3669-mac-20261028",
    artifactRoot: "/Users/christinesmith/.local/share/t3-nightly-test",
    node: "/node",
    stagingNode: "/stage-node",
    vp: "/vp",
    stopRoot: "/Users/christinesmith/Codex_Workroom/task_evidence/otis-control",
    focusedTests: ["scripts/deploy-macos-backend.test.ts"],
    ...(kind === "prepare" ? { maintenanceMode: "prepare-only" } : {}),
    ...(isolated
      ? {
          repository: "/Users/christinesmith/Developer/t3code/.git",
          branch: "christine/guarded-continuations-sol",
          deployTarget: "elora",
        }
      : {}),
    elora: host("christinesmith"),
    millie: { ...host("millie"), ssh: "millie-codex" },
  };
  if (isolated) delete config.elora.sourceRoot;
  validateMacConfig(config);
  const commands = [];
  const priorName = "run-11111111-1111-4111-8111-111111111111";
  let priorPath;
  if (
    kind.startsWith("current-crash-") ||
    current ||
    ["elora-untouched", "elora-uncertain"].includes(kind)
  ) {
    const priorDirectory = NodePath.join(directory, "artifacts", priorName);
    NodeFS.mkdirSync(priorDirectory, { recursive: true, mode: 0o700 });
    priorPath = NodePath.join(priorDirectory, "result.json");
    NodeFS.writeFileSync(
      priorPath,
      JSON.stringify({
        runId: priorName.slice(4),
        result: "held",
        liveChanges: [],
        swaps: { elora: { phase: "attempting", commit: base } },
        ...(["elora-untouched", "elora-uncertain"].includes(kind)
          ? {
              result: "failed",
              swaps: {
                elora: {
                  phase: "attempting",
                  protocol: "quiet-v1",
                  commit: base,
                },
              },
            }
          : {}),
        ...(current
          ? {
              result: "landed",
              commit: base,
              finishedAt: "2026-11-21T08:00:00Z",
              swaps: { elora: { phase: "accepted", commit: base } },
            }
          : {}),
      }),
      { mode: 0o600 },
    );
  }
  let head = base;
  let merging = false;
  let captures = 0;
  let unresolved = false;
  const persistedSwaps = [];
  const installed = { elora: base, millie: kind === "current-partial" ? "0".repeat(40) : base };
  if (["current-crash-before-install", "elora-untouched", "elora-uncertain"].includes(kind))
    installed.elora = "0".repeat(40);
  const run = (exe, args, cwd, env) => {
    commands.push([exe, args, cwd, env]);
    const ok = (text = "") => ({ code: 0, text });
    if (exe === "git") {
      if (
        review &&
        !["remote", "fetch"].includes(args[0]) &&
        !args.includes("--error-unmatch") &&
        ![
          "29daa650819f8f1f7ca0f74e8cb3e8abb1f6b3c9",
          "ea85913573b7349862f6f24904dd0163fc3d7a29",
        ].includes(args[2])
      ) {
        const result = review.run(args);
        if (args[0] === "commit" && result.code === 0) head = review.git("rev-parse", "HEAD");
        return result;
      }
      if (args[0] === "remote")
        return ok(
          args[2] === "nas"
            ? "millie-codex:/Volumes/Photos/Otis_Git_Backups/elora-t3code.git"
            : `https://github.com/${args[2] === "origin" ? "coolnether123" : "pingdotgg"}/t3code.git`,
        );
      if (args[0] === "branch") return ok(isolated ? "" : config.branch);
      if (args[0] === "worktree") return ok("");
      if (args[0] === "update-ref" && kind === "elora-moved")
        return { code: 128, text: "branch advanced" };
      if (
        args[0] === "ls-files" &&
        args.includes("--error-unmatch") &&
        kind === "elora-missing-suite"
      )
        return { code: 1, text: "required test file missing" };
      if (args[0] === "status") return ok("");
      if (args[0] === "rev-parse") {
        if (args.includes("--show-toplevel")) return ok(isolated ? workspace : config.repository);
        if (args.includes("MERGE_HEAD"))
          return { code: merging ? 0 : 1, text: merging ? "3".repeat(40) : "" };
        return ok(args.at(-1) === "refs/remotes/upstream/main" ? "3".repeat(40) : head);
      }
      if (args[0] === "merge-base" && args[2] === "ea85913573b7349862f6f24904dd0163fc3d7a29")
        return ok();
      if (isolated && args[0] === "merge-base" && args[2] !== "3".repeat(40)) return ok();
      if (args[0] === "merge-base")
        return { code: kind.startsWith("current") || current ? 0 : 1, text: "" };
      if (args[0] === "merge") {
        if (args[1] === "--abort") {
          merging = false;
          unresolved = false;
          return ok();
        }
        merging = true;
        unresolved = kind.startsWith("conflict");
        return { code: unresolved || kind === "merge-error" ? 1 : 0, text: "" };
      }
      if (args[0] === "diff" && args.includes("--diff-filter=U"))
        return ok(unresolved ? "apps/server/src/example.ts\0" : "");
      if (args[0] === "add") {
        unresolved = false;
        return ok();
      }
      if (args[0] === "commit") {
        merging = false;
        head = candidate;
        return ok();
      }
      if (args[0] === "reset") {
        head = base;
        return ok();
      }
      if (args[0] === "push") {
        const failed =
          (kind === "nas" && args.includes("--dry-run")) ||
          (kind === "publish" && !args.includes("--dry-run") && args[1] === "nas") ||
          (kind === "origin" && args[1] === "origin");
        return { code: failed ? 1 : 0, text: "" };
      }
      return ok();
    }
    if (exe === "/usr/bin/python3" && args[3] === "idle")
      return kind === "elora-busy"
        ? { code: 75, text: "2 active agents" }
        : ok('{"admitted":true}');
    if (exe === "/vp" && args[0] === "install" && kind === "elora-deps")
      return { code: 1, text: "ERR_PNPM_OUTDATED_LOCKFILE" };
    if (exe === "/vp" && args[0] === "check" && ["gate", "conflict-gate"].includes(kind))
      return { code: 1, text: "" };
    if (exe === "/usr/bin/python3" && args[3] === "unchanged")
      return ok(JSON.stringify({ unchanged: kind === "elora-untouched" }));
    if (exe === "/usr/bin/python3" && args[3] === "verify-current" && kind === "elora-reinstalled")
      return ok('{"superseded":true}');
    if (exe === "/usr/bin/python3" && args[3] === "verify-current")
      return ok(
        JSON.stringify({
          commitPrefix: base,
          rollback: "/verified/rollback",
          recovery: {
            verified: true,
            environmentId: "fixture",
            servedChats: 2,
            matchingLatestMessages: 4,
            servedFeatureBundles: ["/assets/test.js"],
          },
        }),
      );
    if (exe === "/usr/bin/python3" && args[3] === "reconcile")
      return ok(
        JSON.stringify({
          commitPrefix: base,
          recovery: { verified: kind !== "current-crash-unverified", resumedOnce: 1, held: 0 },
        }),
      );
    if (
      (exe === "/usr/bin/python3" && args[3] === "installed") ||
      (exe === "/usr/bin/ssh" && args.at(-1).includes("'installed'"))
    )
      return ok(
        JSON.stringify({ commitPrefix: installed[exe === "/usr/bin/ssh" ? "millie" : "elora"] }),
      );
    if (
      (exe === "/usr/bin/python3" && args[3] === "deploy") ||
      (exe === "/usr/bin/ssh" && args.at(-1).includes("'deploy'"))
    ) {
      const name = exe === "/usr/bin/ssh" ? "millie" : "elora";
      const artifactRoot = NodePath.join(directory, "artifacts");
      const runDirectory = isolated
        ? NodePath.basename(args[4])
        : NodeFS.readdirSync(artifactRoot).find((name) => name.startsWith("run-"));
      persistedSwaps.push(
        JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(artifactRoot, runDirectory, isolated ? "journal.json" : "result.json"),
            "utf8",
          ),
        ),
      );
      if (kind === "partial" && name === "millie") return { code: 1, text: "unknown install" };
      if (kind === "unknown" && name === "elora") return { code: 1, text: "unknown install" };
      installed[name] = head;
      if (kind === "peer" && name === "millie")
        return ok(JSON.stringify({ peerRecoveryRequired: true }));
      return ok(
        JSON.stringify({
          commitPrefix: head,
          maintenanceHold: kind === "retirement",
          rollback: kind === "elora-no-rollback" ? undefined : "/verified/rollback",
          recovery: {
            verified: kind !== "recovery-unverified",
            resumed: 1,
            held: 1,
            environmentId: "fixture",
            servedChats: 2,
            matchingLatestMessages: 4,
            servedFeatureBundles: ["/assets/test.js"],
          },
        }),
      );
    }
    if (exe === "/usr/bin/ssh" && args.at(-1).includes("'accept-recovered'"))
      return ok(
        JSON.stringify({
          commitPrefix: head,
          maintenanceHold: false,
          recovery: { verified: true, resumed: 1, held: 1 },
        }),
      );
    if (
      (exe === "/usr/bin/python3" && args[3] === "capture") ||
      (exe === "/usr/bin/ssh" && args.at(-1).includes("'capture'"))
    ) {
      captures++;
      if ((kind === "busy" && captures === 2) || (kind === "late-busy" && captures === 6))
        return { code: 1, text: "" };
      return ok(
        JSON.stringify({
          admitted: true,
          activeRuns: kind === "preview-active" ? 1 : 0,
          pendingApprovals: kind === "preview-active" ? 1 : 0,
          childAgents: kind === "preview-active" ? 1 : 0,
        }),
      );
    }
    return ok();
  };
  try {
    const result = await runMacNightly(config, {
      run,
      ...(isolated ? { workspace, base } : {}),
      preview: kind === "preview-active",
      artifactRoot: NodePath.join(directory, "artifacts"),
      stopRoot: directory,
      stage: async () => {},
      launchResolver: async () => {
        commands.push(["resolver", []]);
        return {
          code: kind === "conflict" || review ? 1 : 0,
          safeToRecover: kind !== "conflict-live",
        };
      },
    });
    return {
      result,
      commands,
      head,
      merging,
      persistedSwaps,
      prior: priorPath ? JSON.parse(NodeFS.readFileSync(priorPath, "utf8")) : null,
    };
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

NodeTest.test("nightly refuses a clone, missing focused tests and arbitrary remote route", () => {
  NodeAssert.throws(() => validateMacConfig({ repository: "/tmp/clone" }));
});

NodeTest.test(
  "active preview admits work without merge, install, resume or history mutation",
  async () => {
    const { result, commands, head } = await scenario("preview-active");
    NodeAssert.equal(result.result, "previewed");
    NodeAssert.equal(head, fixtureBase);
    NodeAssert.deepEqual(result.liveChanges, []);
    for (const name of ["elora", "millie"])
      NodeAssert.deepEqual(result.admission[name], {
        admitted: true,
        activeRuns: 1,
        pendingApprovals: 1,
        childAgents: 1,
      });
    for (const operation of ["fetch", "push", "merge", "commit", "maintenance", "deploy", "note"])
      NodeAssert.equal(
        commands.some(
          ([, args]) => args.includes(operation) || args.at(-1)?.includes?.("'" + operation + "'"),
        ),
        false,
        operation,
      );
  },
);

NodeTest.test("an installed marker without recovery proof retains an uncertain swap", async () => {
  const { result, commands, head } = await scenario("recovery-unverified");
  NodeAssert.equal(result.result, "held");
  NodeAssert.equal(head, candidate);
  NodeAssert.equal(result.swaps.elora.phase, "attempting");
  NodeAssert.equal(
    commands.some(([, args]) => args[0] === "reset"),
    false,
  );
  NodeAssert.equal(
    commands.some(([, args]) => args.at(-1)?.includes?.("'cleanup'")),
    false,
  );
});

NodeTest.test(
  "a crash after install reconciles exact recovery before the already-current shortcut",
  async () => {
    const { result, commands, prior } = await scenario("current-crash-after-install");
    NodeAssert.equal(result.result, "already-current");
    NodeAssert.equal(prior.swaps.elora.phase, "accepted");
    NodeAssert.equal(prior.swaps.elora.recovered, true);
    NodeAssert.equal(result.recoveredSwaps.length, 1);
    NodeAssert.equal(commands.filter(([, args]) => args[3] === "reconcile").length, 1);
    NodeAssert.equal(
      commands.some(([, args]) => args.includes("deploy")),
      false,
    );
  },
);

NodeTest.test(
  "crashes before install or without recovery proof stay named and never replay",
  async () => {
    for (const kind of ["current-crash-before-install", "current-crash-unverified"]) {
      const { result, commands, prior } = await scenario(kind);
      NodeAssert.equal(result.result, "held");
      NodeAssert.equal(prior.swaps.elora.phase, "attempting");
      NodeAssert.match(result.reason, /run-11111111-1111-4111-8111-111111111111/);
      NodeAssert.match(result.reason, /reconcile/);
      NodeAssert.equal(
        commands.some(([, args]) => args.includes("deploy")),
        false,
      );
    }
  },
);

NodeTest.test(
  "prepare-only builds and publishes without live-host idle checks or install",
  async () => {
    const { result, commands } = await scenario("prepare");
    NodeAssert.equal(result.result, "prepared");
    NodeAssert.deepEqual(result.liveChanges, []);
    for (const operation of ["capture", "installed", "maintenance", "prepare", "deploy"])
      NodeAssert.equal(
        commands.some(
          ([, args]) => args.includes(operation) || args.at(-1)?.includes?.("'" + operation + "'"),
        ),
        false,
      );
    NodeAssert.ok(commands.some(([, args]) => args.includes("--build-only")));
    NodeAssert.ok(commands.some(([, args]) => args[0] === "push" && args[1] === "nas"));
  },
);

for (const kind of [
  "busy",
  "conflict",
  "conflict-gate",
  "merge-error",
  "gate",
  "nas",
  "publish",
  "late-busy",
]) {
  NodeTest.test(
    `nightly ${kind} leaves live installations alone and restores owned source`,
    async () => {
      const { result, commands, head, merging } = await scenario(kind);
      NodeAssert.equal(result.result, "held");
      NodeAssert.equal(head, fixtureBase);
      NodeAssert.equal(merging, false);
      NodeAssert.deepEqual(result.liveChanges, []);
      NodeAssert.equal(
        commands.filter(([exe, args]) => exe === "/usr/bin/python3" && args[3] === "note").length,
        1,
      );
      NodeAssert.equal(
        commands.some(([, args]) => args.includes("deploy") || args.at(-1)?.includes?.("'deploy'")),
        false,
      );
      NodeAssert.equal(
        commands.some(([, args]) => args.includes("--hard") || args.includes("--no-verify")),
        false,
      );
    },
  );
}

NodeTest.test("conflict resolver returns to normal gates and guarded installs once", async () => {
  const { result, commands } = await scenario("conflict-repaired");
  NodeAssert.equal(result.result, "deployed");
  NodeAssert.equal(commands.filter(([exe]) => exe === "resolver").length, 1);
  NodeAssert.ok(
    commands.findIndex(([exe]) => exe === "resolver") <
      commands.findIndex(([exe, args]) => exe === "/vp" && args[0] === "install"),
  );
  NodeAssert.equal(
    commands.filter(([exe, args]) => exe === "/usr/bin/python3" && args[3] === "note").length,
    1,
  );
});

NodeTest.test(
  "uncertain resolver exit never aborts or installs under a possibly live writer",
  async () => {
    const { result, commands } = await scenario("conflict-live");
    NodeAssert.equal(result.result, "held");
    NodeAssert.equal(result.sourceRecoveryRequired, true);
    NodeAssert.equal(
      commands.some(([, args]) => args[0] === "merge" && args[1] === "--abort"),
      false,
    );
    NodeAssert.equal(
      commands.some(([, args]) => args.includes("deploy")),
      false,
    );
  },
);

NodeTest.test(
  "nightly deploys only after strict gates, NAS publication and both-host rechecks",
  async () => {
    for (const kind of ["green", "origin"]) {
      const { result, commands, head } = await scenario(kind);
      NodeAssert.equal(result.result, "deployed");
      NodeAssert.equal(head, candidate);
      NodeAssert.deepEqual(result.liveChanges, ["elora", "millie"]);
      NodeAssert.equal(result.originPublished, kind !== "origin");
      for (const [, , cwd, env] of commands.filter(([exe]) => exe === "git")) {
        NodeAssert.equal(env?.GIT_OPTIONAL_LOCKS, "0");
        NodeAssert.equal(cwd, "/Users/christinesmith/Developer/t3code");
      }
      const commit = commands.find(([, args]) => args[0] === "commit")[1];
      NodeAssert.equal(commit.at(-1).match(/Otis-Task:/g).length, 1);
      NodeAssert.ok(
        commands.some(([, args]) => args.includes("check:changed") && args.includes(fixtureBase)),
      );
      NodeAssert.ok(commands.some(([, args]) => args[0] === "--test"));
      NodeAssert.equal(
        commands.filter(([, args]) => args[0] === "push" && args[1] === "origin").length,
        1,
      );
    }
  },
);

NodeTest.test(
  "nightly hands off an installed peer collision once without reinstalling",
  async () => {
    const { result, commands } = await scenario("peer");
    NodeAssert.equal(result.result, "deployed");
    NodeAssert.deepEqual(result.liveChanges, ["elora", "millie"]);
    NodeAssert.equal(
      commands.filter(([exe, args]) => exe === "/usr/bin/ssh" && args.at(-1).includes("'deploy'"))
        .length,
      1,
    );
    NodeAssert.equal(
      commands.filter(
        ([, args]) =>
          args.some((arg) => String(arg).endsWith("macos-peer-handoff.py")) &&
          args.includes("coordinate"),
      ).length,
      1,
    );
  },
);

NodeTest.test("already-current nightly never merges, builds or deploys", async () => {
  const { result, commands } = await scenario("current");
  NodeAssert.equal(result.result, "already-current");
  NodeAssert.equal(
    commands.some(([, args]) => args[0] === "merge" || args.includes("--build-only")),
    false,
  );
});

NodeTest.test("current source resumes only the verified missing Mac", async () => {
  const { result, commands, head } = await scenario("current-partial");
  NodeAssert.equal(result.result, "deployed");
  NodeAssert.equal(head, fixtureBase);
  NodeAssert.deepEqual(result.liveChanges, ["millie"]);
  NodeAssert.equal(
    commands.some(([, args]) => args[0] === "commit"),
    false,
  );
  NodeAssert.equal(
    commands.some(([exe, args]) => exe === "/usr/bin/python3" && args[3] === "deploy"),
    false,
  );
});

NodeTest.test(
  "partial or unknown attempted installations never reset source or claim no change",
  async () => {
    for (const kind of ["partial", "unknown", "retirement"]) {
      const { result, commands, head, persistedSwaps } = await scenario(kind);
      NodeAssert.equal(head, candidate);
      NodeAssert.equal(persistedSwaps[0].swaps.elora.phase, "attempting");
      if (kind === "partial") {
        NodeAssert.equal(persistedSwaps[1].swaps.elora.phase, "accepted");
        NodeAssert.equal(persistedSwaps[1].swaps.millie.phase, "attempting");
      }
      NodeAssert.equal(
        commands.some(([, args]) => args[0] === "reset"),
        false,
      );
      if (kind === "retirement") NodeAssert.equal(result.retirementHolds.length, 2);
      else NodeAssert.equal(result.result, "held");
    }
  },
);

NodeTest.test("launchd uses the canonical controller at 03:30 without a model or RunAtLoad", () => {
  const text = nightlyPlist(
    {
      repository: "/Users/christinesmith/Developer/t3code/.git",
      branch: "christine/guarded-continuations-sol",
      node: "/node",
      vp: "/vp",
      artifactRoot: "/private",
    },
    "/private/config.json",
  );
  NodeAssert.match(text, /<integer>3<\/integer>.*<integer>30<\/integer>/s);
  NodeAssert.match(text, /refs\/heads\//);
  NodeAssert.match(text, /scripts\/t3-nightly-macos-lock\.py/);
  NodeAssert.match(text, /christine\/guarded-continuations-sol<\/string>/);
  NodeAssert.match(text, /<key>ProcessType<\/key><string>Background<\/string>/);
  NodeAssert.match(text, /\.cargo\/bin/);
  NodeAssert.doesNotMatch(text, /RunAtLoad|codex exec|claude|speak|say/);
});

NodeTest.test("Elora builds from the combined branch and installs only on Elora", async () => {
  const { result, commands } = await scenario("elora-only");
  NodeAssert.equal(result.result, "landed", result.reason);
  NodeAssert.deepEqual(result.liveChanges, ["elora"]);
  const daemonStarts = commands.filter(([exe]) => exe.endsWith("/.local/bin/codex"));
  NodeAssert.equal(daemonStarts.length, 1);
  NodeAssert.deepEqual(daemonStarts[0][1], ["app-server", "daemon", "start"]);
  NodeAssert.ok(
    commands.indexOf(daemonStarts[0]) <
      commands.findIndex(([exe, args]) => exe === "/usr/bin/python3" && args[3] === "capture"),
  );
  NodeAssert.ok(
    commands.some(([, args]) => args.includes("--build-only") && args.includes("HEAD")),
  );
  NodeAssert.ok(
    !commands.some(
      ([exe, args]) =>
        ["/usr/bin/ssh", "/usr/bin/scp", "/usr/bin/rsync"].includes(exe) ||
        (exe === "git" && args[0] === "push"),
    ),
  );
});

NodeTest.test("Elora gates work and power before fetching or resolving", async () => {
  const { result, commands } = await scenario("elora-busy");
  NodeAssert.equal(result.result, "held");
  NodeAssert.match(result.reason, /2 active agents/);
  NodeAssert.ok(!commands.some(([, args]) => args.includes("fetch") || args.includes("install")));
});
NodeTest.test(
  "a frozen install failure names the cause and cannot advance the release",
  async () => {
    const { result, commands } = await scenario("elora-deps");
    NodeAssert.equal(result.result, "failed");
    NodeAssert.match(result.reason, /ERR_PNPM_OUTDATED_LOCKFILE/);
    NodeAssert.ok(
      !commands.some(([, args]) => args.includes("update-ref") || args.includes("deploy")),
    );
  },
);
NodeTest.test(
  "Elora gates and builds in a detached tree and promotes by compare-and-swap before install",
  async () => {
    const { result, commands } = await scenario("elora-only");
    NodeAssert.equal(result.result, "landed", result.reason);
    const index = (arg) => commands.findIndex(([, args]) => args.includes(arg));
    NodeAssert.ok(index("--frozen-lockfile") < index("typecheck"));
    NodeAssert.ok(index("check:changed") < index("--build-only"));
    NodeAssert.ok(index("--build-only") < index("update-ref"));
    NodeAssert.ok(index("update-ref") < index("deploy"));
    NodeAssert.ok(
      commands
        .filter(([exe]) => exe === "git" || exe === "/vp")
        .every(([, , cwd]) => cwd.endsWith("/candidate")),
    );
    NodeAssert.ok(
      commands.some(
        ([, args]) =>
          args[0] === "update-ref" && args.includes(fixtureBase) && args.includes(candidate),
      ),
    );
  },
);
NodeTest.test("a concurrently advanced branch cannot install a divergent candidate", async () => {
  const { result, commands } = await scenario("elora-moved");
  NodeAssert.equal(result.result, "failed");
  NodeAssert.match(result.reason, /branch advanced/);
  NodeAssert.ok(!commands.some(([, args]) => args.includes("deploy")));
});

NodeTest.test("Elora cannot record a landing without a verified rollback", async () => {
  const { result } = await scenario("elora-no-rollback");
  NodeAssert.equal(result.result, "failed", result.reason);
  NodeAssert.match(result.reason, /rollback/);
  NodeAssert.equal(result.swaps.elora.phase, "attempting");
});

NodeTest.test(
  "a release already on Elora rechecks its earlier landing without reinstalling",
  async () => {
    const { result, commands } = await scenario("elora-current");
    NodeAssert.equal(result.result, "landed", result.reason);
    NodeAssert.equal(result.action, "already-installed");
    NodeAssert.equal(result.landedAt, "2026-11-21T08:00:00Z");
    NodeAssert.ok(commands.some(([, args]) => args.includes("verify-current")));
    NodeAssert.ok(
      !commands.some(([, args]) => args.includes("--build-only") || args.includes("deploy")),
    );
    const later = await scenario("elora-reinstalled");
    NodeAssert.equal(later.result.result, "landed", later.result.reason);
    NodeAssert.ok(later.commands.some(([, args]) => args.includes("deploy")));
  },
);

NodeTest.test(
  "a missing focused suite fails the nightly before Vitest can select a subset",
  async () => {
    const { result, commands } = await scenario("elora-missing-suite");
    NodeAssert.equal(result.result, "failed");
    NodeAssert.match(result.reason, /required test file missing/);
    NodeAssert.ok(!commands.some(([, args]) => args.includes("--build-only")));
  },
);

NodeTest.test(
  "a proven pre-swap failure can proceed and an uncertain previous installer cannot",
  async () => {
    const known = await scenario("elora-untouched");
    NodeAssert.equal(known.result.result, "landed", known.result.reason);
    NodeAssert.equal(known.prior.result, "failed");
    const unknown = await scenario("elora-uncertain");
    NodeAssert.equal(unknown.result.result, "failed");
    NodeAssert.ok(!unknown.commands.some(([, args]) => args.includes("deploy")));
  },
);

NodeTest.test(
  "reviewed merge preserves new files and only carries a resolution over clean upstream changes",
  async (t) => {
    const workspace = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nightly-git-")),
    );
    t.after(() => NodeFS.rmSync(workspace, { recursive: true, force: true }));
    const run = (args) => {
      const result = NodeChildProcess.spawnSync("git", args, {
        cwd: workspace,
        encoding: "utf8",
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      return { code: result.status, text: (result.stdout || result.stderr).trim() };
    };
    const git = (...args) => {
      const result = run(args);
      NodeAssert.equal(result.code, 0, result.text);
      return result.text;
    };
    const commitFile = (file, text) => {
      NodeFS.writeFileSync(NodePath.join(workspace, file), text);
      git("add", "--", file);
      git("commit", "-qm", text);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "fork");
    git("config", "user.name", "Nightly Fixture");
    git("config", "user.email", "fixture@example.invalid");
    const common = commitFile("shared", "common");
    const base = commitFile("shared", "fork");
    git("checkout", "--detach", common);
    const original = commitFile("shared", "upstream");
    const advanced = commitFile("upstream-only", "new upstream file");
    const conflicting = commitFile("shared", "new upstream edit");
    git("checkout", "--detach", base);
    NodeAssert.equal(run(["merge", "--no-commit", original]).code, 1);
    NodeFS.writeFileSync(NodePath.join(workspace, "shared"), "reviewed");
    git("add", "shared");
    const proposal = commitFile("fork-helper", "new tracked helper");
    const tree = git("rev-parse", "HEAD^{tree}");
    const reversed = git("commit-tree", tree, "-p", original, "-p", base, "-m", "reversed");
    const stale = git("commit-tree", tree, "-p", common, "-p", original, "-m", "stale base");
    const ref = `refs/archive/nightly-reviewed/${base}/${original}`;
    for (const [name, commit, fetched, usable] of [
      ["exact", proposal, original, true],
      ["advanced", proposal, advanced, true],
      ["conflicting", proposal, conflicting, false],
      ["reversed", reversed, original, false],
      ["stale", stale, original, false],
    ]) {
      await t.test(name, async () => {
        git("checkout", "--detach", "--force", base);
        git("update-ref", "refs/heads/christine/guarded-continuations-sol", base);
        git("update-ref", "refs/remotes/upstream/main", fetched);
        git("update-ref", ref, commit);
        const { result, commands } = await scenario("elora-reviewed", {
          workspace,
          base,
          git,
          run,
        });
        NodeAssert.equal(
          commands.some(([exe]) => exe === "resolver"),
          !usable,
          result.reason,
        );
        if (usable) {
          NodeAssert.equal(result.result, "landed", result.reason);
          NodeAssert.equal(result.reviewedMerge.commit, commit);
          NodeAssert.equal(result.reviewedMerge.originalUpstream, original);
          NodeAssert.equal(result.reviewedMerge.fetchedUpstream, fetched);
          NodeAssert.equal(git("show", "HEAD:fork-helper"), "new tracked helper");
          NodeAssert.equal(git("show", "HEAD:shared"), "reviewed");
          NodeAssert.equal(git("show", "-s", "--format=%P"), `${base} ${fetched}`);
          if (fetched === advanced)
            NodeAssert.equal(git("show", "HEAD:upstream-only"), "new upstream file");
        } else {
          NodeAssert.equal(
            commands.some(([, args]) => args[0] === "read-tree"),
            false,
          );
          NodeAssert.ok(git("ls-files", "-u"));
          NodeAssert.equal(git("rev-parse", "MERGE_HEAD"), fetched);
        }
      });
    }
  },
);
