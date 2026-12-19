import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";
import { ReleaseTransaction, readReleaseState } from "./t3-release-state.mjs";
import { supervisorCommand } from "./t3-supervisor.mjs";
import { activeThread, idleEvidence, pushThroughRequested } from "./t3-deploy-idle.mjs";
import { applyStoragePlan, deployStoragePlan, samePath } from "./t3-storage-policy.mjs";
import {
  checkDatabase,
  copyDatabase,
  databaseName,
  rehearseDatabase,
} from "./t3-database-rehearsal.mjs";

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
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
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
      ).then(JSON.parse));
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
  const liveDatabase = () =>
    NodePath.join(NodeFS.realpathSync(NodePath.join(config.baseDir, "userdata")), databaseName);
  const databaseBackupRoot = () => {
    const root = NodePath.join(
      NodePath.dirname(NodePath.dirname(liveDatabase())),
      "deployment-backups",
    );
    return io.databaseBackupRoot ?? root;
  };
  return {
    async validate(candidate, id) {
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
      const root = NodePath.join(
        databaseBackupRoot(),
        `rehearsal-${new Date().toISOString().replaceAll(/[:.]/g, "")}-${id}`,
      );
      NodeFS.mkdirSync(root, { recursive: true });
      return await rehearseDatabase({
        node: config.node,
        server: NodePath.join(candidate, "apps/server/dist/bin.mjs"),
        backup: root,
        sourceDatabase: liveDatabase(),
      });
    },
    async upkeep(candidate) {
      const running = await owners("status");
      if (
        running.length !== 2 ||
        running.some((owner) => !owner.pid || owner.paused || !samePath(owner.release, candidate))
      ) {
        throw new Error("Supervisor state changed before storage upkeep");
      }
      return applyStoragePlan(
        deployStoragePlan(config, databaseBackupRoot()),
        NodePath.join(config.releaseRoot, "storage-upkeep.jsonl"),
      );
    },
    async waitForIdle() {
      const readIdle = async () => {
        const pages = await snapshotPages();
        const router =
          pages[0].voice === undefined
            ? // With the speech router down, no call can be open through it.
              await http("http://127.0.0.1:8085/health")
                .then((r) => r.json())
                .catch(() => null)
            : undefined;
        const evidence = idleEvidence(pages, router);
        return evidence.idle && (!io.checkIdleOnce || !evidence.fallback) ? evidence : undefined;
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
      if (io.pushNow) {
        // Push-through skips the wait but records what the restart interrupts. Interrupted runs
        // resume through the server's restart continuation (continueThreadsAfterServerUpdate).
        const pages = await snapshotPages();
        const runtime = pages[0].runtime;
        if (
          !runtime?.pid ||
          pages.some(
            (page) =>
              page.runtime?.pid !== runtime.pid || page.runtime?.startedAt !== runtime.startedAt,
          )
        )
          throw new Error("The live runtime changed during the push-through snapshot");
        const threads = pages.flatMap((page) => page.threads);
        idle = {
          idle: false,
          pushedThrough: true,
          runtime,
          interrupted: threads.filter(activeThread).map((thread) => ({
            threadId: thread.id,
            status: thread.status,
            activeRunId: thread.activeRunId ?? null,
          })),
          openCalls: pages[0].voice?.openCalls?.length ?? null,
        };
      } else {
        idle = io.checkIdleOnce
          ? await confirmIdle()
          : await until(confirmIdle, config.idleTimeoutSeconds ?? 3600).catch(() => undefined);
      }
      if (!idle) throw new Error("Nightly deployment requires zero active turns and calls");
      oldRuntime = idle.runtime;
      if (io.recordIdle !== false)
        writeJson(NodePath.join(config.releaseRoot, "last-idle.json"), {
          ...idle,
          observedAt: new Date().toISOString(),
        });
      return idle;
    },
    async stop({ rollback = false } = {}) {
      if (rollback) {
        const server = await until(
          async () => (await owners("status")).find((status) => status.mode === "server"),
          config.supervisorReadyTimeoutSeconds ?? 120,
        );
        if (!server) throw new Error("Server owner must be reachable before rollback");
        if (server.pid !== null) await this.waitForIdle();
      }
      switchAt = new Date().toISOString();
      const statuses = await until(
        () => owners("stop"),
        config.supervisorReadyTimeoutSeconds ?? 120,
      );
      if (statuses.some((s) => !s.paused || s.pid !== null))
        throw new Error("Both owners must acknowledge shutdown");
    },
    async backup(id) {
      const root = NodePath.join(
        databaseBackupRoot(),
        `rollback-${new Date().toISOString().replaceAll(/[:.]/g, "")}-${id}`,
      );
      NodeFS.mkdirSync(databaseBackupRoot(), { recursive: true });
      NodeFS.mkdirSync(root);
      const snapshot = NodePath.join(root, databaseName);
      await copyDatabase(liveDatabase(), snapshot);
      checkDatabase(snapshot);
      writeJson(NodePath.join(root, "snapshot.json"), {
        directory: NodePath.basename(root),
        source: config.baseDir,
        offline: true,
        database: databaseName,
      });
      return root;
    },
    async restore(root) {
      const manifest = readJson(NodePath.join(root, "snapshot.json"));
      if (
        manifest.source !== config.baseDir ||
        manifest.offline !== true ||
        manifest.database !== databaseName ||
        manifest.directory !== NodePath.basename(root) ||
        NodePath.dirname(NodePath.resolve(root)) !== NodePath.resolve(databaseBackupRoot())
      )
        throw new Error("Offline snapshot identity mismatch");
      const snapshot = NodePath.join(root, databaseName);
      checkDatabase(snapshot);
      // SQLite writes the snapshot back through the existing file and manages its WAL.
      const live = liveDatabase();
      if (!NodeFS.lstatSync(live).isFile()) throw new Error("Live SQLite file is missing");
      await copyDatabase(snapshot, live);
      checkDatabase(live);
    },
    async start(release) {
      if (io.switchOwners && io.candidate === release) {
        const status = await owners("status");
        if (status.length !== 2 || status.some((s) => !s.paused || s.pid !== null))
          throw new Error("Both owners must be paused before switching controls");
        await io.switchOwners(release);
        await until(async () => {
          const next = await owners("status");
          return (
            next.length === 2 &&
            next.every(
              (s) =>
                s.paused &&
                s.pid === null &&
                NodePath.resolve(s.script ?? "").toLowerCase() ===
                  io.supervisorScript.toLowerCase(),
            )
          );
        }, config.supervisorReadyTimeoutSeconds ?? 120);
      }
      await owners("start", release);
    },
    async health(release, { rollback = false } = {}) {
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
          threadId: snapshot.threads[0]?.id,
        };
      }, 300);
      if (rollback) return { ok: true, ...observed, idle };
      if (!observed.threadId) throw new Error("No existing thread was available for verification");
      const existing = await cli(release, { kind: "snapshot", thread: observed.threadId });
      if (existing.thread?.id !== observed.threadId)
        throw new Error("Could not read an existing thread on the new release");
      const { providerModels, signInDriver } = await until(async () => {
        const { providers } = await cli(release, { kind: "providers" });
        const providerModels = {};
        for (const driver of ["codex", "claudeAgent", "antigravity"]) {
          const instances = providers.filter(
            (provider) => provider.driver === driver && provider.enabled,
          );
          if (instances.length === 0) continue;
          if (instances.every((provider) => provider.auth.status === "unauthenticated")) {
            return { providerModels, signInDriver: driver };
          }
          providerModels[driver] = instances.reduce(
            (sum, provider) => sum + provider.modelCount,
            0,
          );
        }
        const checked = Object.keys(providerModels);
        if (checked.length === 0) throw new Error("No enabled providers were available");
        const missing = checked.filter((driver) => !providerModels[driver]);
        if (missing.length > 0) throw new Error(`${missing.join(", ")} did not list models`);
        return { providerModels };
      }, 120);
      if (signInDriver) throw new Error(`${signInDriver} requires sign-in`);
      const threadId = NodeCrypto.randomUUID();
      const nonce = `deploy-proof-${NodeCrypto.randomUUID()}`;
      const act = async (command) => {
        const identity = await cli(release, { kind: "snapshot" });
        const receipt = await cli(release, {
          kind: "act",
          confirm: true,
          environmentId: identity.environmentId,
          runtime: identity.runtime,
          command: { ...command, commandId: NodeCrypto.randomUUID() },
        });
        if (receipt.status !== "accepted")
          throw new Error(`${command.type} verification was ${receipt.status}`);
      };
      await act({
        type: "thread.create",
        threadId,
        projectId: config.projectId,
        title: `Deployment verification ${nonce}`,
        modelSelection: config.modelSelection,
        runtimeMode: "full-access",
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
      return {
        ok: true,
        ...observed,
        providerModels,
        solReply: { threadId, archived: true },
        idle,
      };
    },
  };
}
// The nightly runs daily, so a record older than 26 hours means a night never started.
export function releaseStatus(root, now = Date.now()) {
  const optional = (name) =>
    NodeFS.existsSync(NodePath.join(root, name)) ? readJson(NodePath.join(root, name)) : null;
  const state = readReleaseState(root);
  const lastNightly = optional("last-nightly.json");
  return {
    state,
    lastRecovery: optional("last-recovery.json"),
    stuckPending: Boolean(state.pending),
    lastDeploy: optional("last-deploy.json"),
    lastNightly,
    nightlyOverdue:
      lastNightly === null || now - Date.parse(lastNightly.startedAt) > 26 * 60 * 60 * 1000,
  };
}
async function main() {
  const [operation, configFile, candidate, proofModel, ...options] = process.argv.slice(2);
  const ownerOption = options.includes("--switch-owners");
  const pushNow = options.includes("--push-now") || pushThroughRequested();
  const waitIdle = options.includes("--wait-idle");
  const config = readJson(configFile);
  const selectedProofModel =
    operation === "nightly" ? "gemini-helium" : (proofModel ?? "gemini-helium");
  config.modelSelection =
    selectedProofModel === "gemini-helium"
      ? {
          instanceId: "antigravity",
          model: "gemini-helium",
          options: [{ id: "thought_level", value: "low" }],
        }
      : {
          ...config.modelSelection,
          instanceId: "codex",
          model: selectedProofModel,
          options: [{ id: "effort", value: "low" }],
        };
  const nightly = operation === "nightly";
  if (
    (!nightly && !["gemini-helium", "gpt-6.2-sol"].includes(config.modelSelection.model)) ||
    config.healthUrls.length !== 3
  )
    throw new Error(
      "Require all three health surfaces and a supported proof model for manual deployment",
    );
  if (
    config.fixtureLaunch ||
    !["3774", "6803", "9445"].every((port) =>
      config.healthUrls.some((url) => new URL(url).port === port),
    )
  )
    throw new Error("Require production health ports 3774, 6803 and 9445");
  if (nightly && !/^[a-f0-9]{40}$/.test(proofModel ?? ""))
    throw new Error("Nightly deployment requires the expected live commit");
  if (
    options.some((option) => !["--switch-owners", "--push-now", "--wait-idle"].includes(option)) ||
    (options.length > 0 && !nightly) ||
    (pushNow && waitIdle)
  )
    throw new Error("Unknown deployment options");
  const supervisorScript = NodePath.join(import.meta.dirname, "t3-supervisor.mjs");
  if (
    ownerOption &&
    NodePath.resolve(config.releaseRoot, "control", NodePath.basename(candidate)).toLowerCase() !==
      import.meta.dirname.toLowerCase()
  )
    throw new Error("Use the prepared release's versioned maintenance controls");
  const transaction = new ReleaseTransaction(
    config.releaseRoot,
    productionAdapter(
      config,
      nightly
        ? {
            expectedCurrent: proofModel,
            // The 03:45 nightly checks once and reports skipped-busy; a manual deploy waits.
            checkIdleOnce: !waitIdle,
            pushNow,
            ...(ownerOption &&
            NodePath.resolve(config.supervisorScript ?? "").toLowerCase() !==
              supervisorScript.toLowerCase()
              ? {
                  candidate,
                  supervisorScript,
                  switchOwners: async (release) =>
                    run(
                      NodePath.join(
                        process.env.SystemRoot,
                        "System32/WindowsPowerShell/v1.0/powershell.exe",
                      ),
                      [
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-File",
                        NodePath.join(import.meta.dirname, "t3-repin-control.ps1"),
                        "-Config",
                        configFile,
                        "-PausedRelease",
                        release,
                      ],
                    ),
                }
              : {}),
          }
        : { checkIdleOnce: operation === "rollback-last", pushNow: pushThroughRequested() },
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
                if (
                  !owner.pid ||
                  owner.paused ||
                  owner.release !== readReleaseState(config.releaseRoot).current ||
                  NodePath.resolve(owner.script ?? "") !== NodePath.resolve(config.supervisorScript)
                )
                  throw new Error(`Invalid ${mode} owner after re-pin`);
                return owner;
              }),
            )
          : operation === "recover"
            ? await transaction.recover()
            : operation === "rollback-last"
              ? await transaction.rollbackLast(candidate)
              : operation === "deploy" || nightly
                ? await transaction.switchTo(candidate).catch((error) => {
                    // A preflight failure is a receipt the caller must read, not a lost run.
                    if (error.receipt) return error.receipt;
                    throw error;
                  })
                : operation === "status"
                  ? releaseStatus(config.releaseRoot)
                  : (() => {
                      throw new Error("Unknown operation");
                    })();
  console.log(JSON.stringify(result));
  if (result.ok === false || (result.result && result.result !== "healthy")) process.exitCode = 1;
}
if (process.argv[1] === import.meta.filename) await main();
