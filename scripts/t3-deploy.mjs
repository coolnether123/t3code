import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";
import { ReleaseTransaction, readReleaseState } from "./t3-release-state.mjs";
import { supervisorCommand } from "./t3-supervisor.mjs";
import { idleEvidence } from "./t3-deploy-idle.mjs";

function run(exe, args, input) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(exe, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(output) : reject(new Error(`Command failed with exit ${code}`)),
    );
    child.stdin.end(input);
  });
}
export function decodeAgentOutput(output) {
  // The agent command writes its compact JSON reply after startup diagnostics.
  try {
    return JSON.parse(output.trimEnd().split(/\r?\n/).at(-1));
  } catch {
    throw new Error("Agent command did not return a JSON reply");
  }
}
const readJson = (file) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const writeJson = (file, value) => {
  const tmp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  const fd = NodeFS.openSync(tmp, "wx");
  try {
    NodeFS.writeFileSync(fd, JSON.stringify(value, null, 2));
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(tmp, file);
};
export function retainReleases(root) {
  const state = readReleaseState(root);
  if (state.pending) throw new Error("Retention requires a completed transaction");
  const keep = new Set(
    [state.current, ...state.good].map((p) => NodePath.resolve(p).toLowerCase()),
  );
  const deleted = [];
  for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{40}$/.test(entry.name)) continue;
    const target = NodePath.join(root, entry.name);
    if (keep.has(NodePath.resolve(target).toLowerCase())) continue;
    if (
      NodeFS.lstatSync(target).isSymbolicLink() ||
      NodePath.dirname(NodeFS.realpathSync(target)).toLowerCase() !==
        NodeFS.realpathSync(root).toLowerCase()
    )
      throw new Error("Retention target escapes release root");
    const receipt = readJson(NodePath.join(target, "release.json"));
    if (receipt.commit !== entry.name) throw new Error("Retention identity mismatch");
    NodeFS.rmSync(target, { recursive: true });
    deleted.push(entry.name);
  }
  return deleted;
}
export function productionAdapter(config, io = {}) {
  let oldRuntime;
  let switchAt;
  let idle;
  const cli =
    io.cli ??
    ((release, request) =>
      run(
        config.node,
        [
          NodePath.join(release, "apps/server/dist/bin.mjs"),
          "agent",
          "request",
          "--base-dir",
          config.baseDir,
        ],
        JSON.stringify(request),
      ).then(decodeAgentOutput));
  const currentCli = (request) => cli(readReleaseState(config.releaseRoot).current, request);
  const owners =
    io.owners ??
    ((command, release) =>
      Promise.all(
        ["server", "web"].map((mode) => supervisorCommand(config, mode, command, release)),
      ));
  const http = io.fetch ?? fetch;
  const until =
    io.observe ??
    (async (operation, seconds = 180) => {
      const end = Date.now() + seconds * 1000;
      let last;
      while (Date.now() < end) {
        try {
          const value = await operation();
          if (value) return value;
        } catch (error) {
          last = error;
        }
        await NodeTimersPromises.setTimeout(1000);
      }
      throw last ?? new Error("Deployment observation timed out");
    });
  const snapshotPages = async () => {
    const pages = [];
    let offset = 0;
    do {
      const page = await currentCli({ kind: "snapshot", offset });
      pages.push(page);
      offset = page.listPage.nextOffset;
    } while (offset !== null);
    return pages;
  };
  return {
    async validate(candidate) {
      if (io.expectedCurrent) {
        const state = readReleaseState(config.releaseRoot);
        if (NodePath.basename(state.current) !== io.expectedCurrent)
          throw new Error("The live Windows release advanced during nightly preparation");
        const statuses = await owners("status");
        if (
          statuses.some(
            (status) => !status.pid || status.paused || status.release !== state.current,
          )
        )
          throw new Error("Windows supervisors do not agree with the live release");
      }
      const receipt = readJson(NodePath.join(candidate, "release.json"));
      if (
        receipt.commit !== NodePath.basename(candidate) ||
        NodePath.dirname(NodePath.resolve(candidate)) !== NodePath.resolve(config.releaseRoot)
      )
        throw new Error("Candidate identity mismatch");
      for (const file of [
        "apps/server/dist/bin.mjs",
        "apps/server/dist/client/index.html",
        "apps/web/dist/index.html",
      ])
        if (!NodeFS.statSync(NodePath.join(candidate, file)).isFile())
          throw new Error(`Missing ${file}`);
      for (const artifact of receipt.artifacts) {
        const file = NodePath.resolve(candidate, artifact.path);
        if (
          !file.startsWith(NodePath.resolve(candidate) + NodePath.sep) ||
          NodeCrypto.createHash("sha256")
            .update(NodeFS.readFileSync(file))
            .digest("hex")
            .toLowerCase() !== artifact.sha256.toLowerCase()
        )
          throw new Error("Prepared artifact identity changed");
      }
    },
    async waitForIdle() {
      const readIdle = async () => {
        const pages = await snapshotPages();
        const router =
          pages[0].voice === undefined
            ? await http("http://127.0.0.1:8085/health").then((r) => r.json())
            : undefined;
        const evidence = idleEvidence(pages, router);
        return evidence.idle ? evidence : undefined;
      };
      const confirmIdle = async () => {
        const first = await readIdle();
        if (!first) return undefined;
        const second = await readIdle();
        return second?.runtime?.pid === first.runtime.pid &&
          second.runtime.startedAt === first.runtime.startedAt
          ? second
          : undefined;
      };
      idle = io.checkIdleOnce
        ? await confirmIdle()
        : await until(confirmIdle, config.idleTimeoutSeconds ?? 3600);
      if (!idle)
        throw new Error(
          "Nightly deployment requires zero active turns, pending requests and calls",
        );
      oldRuntime = idle.runtime;
      if (io.recordIdle !== false)
        writeJson(NodePath.join(config.releaseRoot, "last-idle.json"), {
          ...idle,
          observedAt: new Date().toISOString(),
        });
      return idle;
    },
    async stop() {
      switchAt = new Date().toISOString();
      const statuses = await until(
        () => owners("stop"),
        config.supervisorReadyTimeoutSeconds ?? 120,
      );
      if (statuses.some((s) => !s.paused || s.pid !== null))
        throw new Error("Both owners must acknowledge shutdown");
    },
    async start(release) {
      await owners("start", release);
    },
    async health(release, { passive = false } = {}) {
      const observed = await until(async () => {
        const statuses = await owners("status");
        if (
          statuses.some(
            (s) => !s.pid || s.paused || s.release !== release || s.startedAt < switchAt,
          )
        )
          return;
        const checks = await Promise.all(
          config.healthUrls.map(async (url) => {
            try {
              return (await http(url, { signal: AbortSignal.timeout(10000) })).status;
            } catch (cause) {
              throw new Error(`Health request failed: ${url}`, { cause });
            }
          }),
        );
        if (checks.some((code) => code !== 200)) return;
        const snapshot = await cli(release, { kind: "snapshot" });
        if (snapshot.runtime.pid !== statuses.find((status) => status.mode === "server")?.pid)
          return;
        if (snapshot.runtime.pid === oldRuntime?.pid || snapshot.runtime.startedAt < switchAt)
          return;
        return {
          statuses,
          runtime: snapshot.runtime,
          checks,
          migrations: "authenticated-projection-readable",
        };
      }, 300);
      if (passive || io.passiveHealth) return { ok: true, ...observed, idle };
      const threadId = NodeCrypto.randomUUID();
      const nonce = `deploy-proof-${NodeCrypto.randomUUID()}`;
      const act = async (command) => {
        const identity = await cli(release, { kind: "snapshot" });
        return cli(release, {
          kind: "act",
          confirm: true,
          environmentId: identity.environmentId,
          runtime: identity.runtime,
          command: { ...command, commandId: NodeCrypto.randomUUID() },
        });
      };
      await act({
        type: "thread.create",
        threadId,
        projectId: config.projectId,
        title: `Deployment verification ${nonce}`,
        modelSelection: config.modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "server",
      });
      try {
        await act({
          type: "message.dispatch",
          threadId,
          messageId: NodeCrypto.randomUUID(),
          text: `Reply with exactly ${nonce}. Do not use tools.`,
          attachments: [],
          modelSelection: config.modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        });
        await until(async () => {
          const detail = await cli(release, { kind: "snapshot", thread: threadId });
          return (
            detail.messages.some(
              (m) => m.role === "assistant" && !m.streaming && m.text.trim() === nonce,
            ) && !detail.runs.some((r) => ["running", "waiting", "starting"].includes(r.status))
          );
        }, 300);
      } finally {
        await act({ type: "thread.archive", threadId });
      }
      return { ok: true, ...observed, solReply: { threadId, archived: true }, idle };
    },
  };
}
async function main() {
  const [operation, configFile, candidate, proofModel] = process.argv.slice(2);
  const config = readJson(configFile);
  config.modelSelection = {
    ...config.modelSelection,
    model: operation === "nightly" ? "gpt-6.2-sol" : (proofModel ?? "gpt-6.2-sol"),
    options: [{ id: "effort", value: "low" }],
  };
  const nightly = operation === "nightly";
  if ((!nightly && config.modelSelection.model !== "gpt-6.2-sol") || config.healthUrls.length !== 3)
    throw new Error("Require all three health surfaces and Sol proof for manual deployment");
  if (
    config.fixtureLaunch ||
    !["3774", "6803", "9445"].every((port) =>
      config.healthUrls.some((url) => new URL(url).port === port),
    )
  )
    throw new Error("Require production health ports 3774, 6803 and 9445");
  if (nightly && !/^[a-f0-9]{40}$/.test(proofModel ?? ""))
    throw new Error("Nightly deployment requires the expected live commit");
  const transaction = new ReleaseTransaction(
    config.releaseRoot,
    productionAdapter(
      config,
      nightly
        ? {
            expectedCurrent: proofModel,
            checkIdleOnce: true,
            passiveHealth: true,
          }
        : {},
    ),
  );
  const result =
    operation === "idle-preview"
      ? await productionAdapter(
          { ...config, idleTimeoutSeconds: 1 },
          { recordIdle: false },
        ).waitForIdle()
      : operation === "idle"
        ? await productionAdapter(config).waitForIdle()
        : operation === "owners"
          ? await Promise.all(
              ["server", "web"].map(async (mode) => {
                const owner = await supervisorCommand(config, mode, "status");
                const current = readReleaseState(config.releaseRoot).current;
                const samePath = (actual, expected) => {
                  if (!actual) return false;
                  const resolved = NodePath.resolve(actual);
                  const expectedPath = NodePath.resolve(expected);
                  return NodePath.sep === "\\"
                    ? resolved.toLowerCase() === expectedPath.toLowerCase()
                    : resolved === expectedPath;
                };
                if (
                  !owner.pid ||
                  owner.paused ||
                  !samePath(owner.release, current) ||
                  !samePath(owner.script, config.supervisorScript)
                ) {
                  throw new Error(
                    `Invalid ${mode} owner after re-pin: ${JSON.stringify({ owner, current, expectedScript: config.supervisorScript })}`,
                  );
                }
                return owner;
              }),
            )
          : operation === "recover"
            ? await transaction.recover()
            : operation === "deploy" || nightly
              ? await transaction.switchTo(candidate)
              : operation === "status"
                ? {
                    state: readReleaseState(config.releaseRoot),
                    lastRecovery: NodeFS.existsSync(
                      NodePath.join(config.releaseRoot, "last-recovery.json"),
                    )
                      ? readJson(NodePath.join(config.releaseRoot, "last-recovery.json"))
                      : null,
                    stuckPending: Boolean(readReleaseState(config.releaseRoot).pending),
                    lastDeploy: NodeFS.existsSync(
                      NodePath.join(config.releaseRoot, "last-deploy.json"),
                    )
                      ? readJson(NodePath.join(config.releaseRoot, "last-deploy.json"))
                      : null,
                  }
                : (() => {
                    throw new Error("Unknown operation");
                  })();
  if (result.result === "healthy") {
    try {
      result.deletedReleases = retainReleases(config.releaseRoot);
    } catch (error) {
      result.retentionFailure = String(error);
    }
  }
  console.log(JSON.stringify(result));
  if (result.ok === false || (result.result && result.result !== "healthy")) process.exitCode = 1;
}
if (process.argv[1] === import.meta.filename) await main();
