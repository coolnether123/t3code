import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";
import { ReleaseTransaction, readReleaseState } from "./t3-release-state.mjs";
import { supervisorCommand } from "./t3-supervisor.mjs";
import { idleEvidence } from "./t3-deploy-idle.mjs";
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
// Unknown and unsuccessful snapshots are retained for recovery and diagnosis.
export function retainSnapshots(config) {
  const state = readReleaseState(config.releaseRoot);
  if (state.pending) return [];
  const lastFile = NodePath.join(config.releaseRoot, "last-deploy.json");
  if (!NodeFS.existsSync(lastFile)) return [];
  const latest = readJson(lastFile);
  const verifiedAt = Date.parse(latest.finishedAt);
  if (
    latest.result !== "healthy" ||
    latest.candidate !== state.current ||
    !Number.isFinite(verifiedAt)
  )
    return [];
  if (!NodeFS.existsSync(config.backupRoot)) return [];
  const root = NodePath.resolve(config.backupRoot);
  if (
    NodeFS.lstatSync(root).isSymbolicLink() ||
    NodeFS.realpathSync(root).toLowerCase() !== root.toLowerCase()
  )
    throw new Error("Snapshot retention root escapes configured path");
  const keep = new Set(
    [state.current, ...state.good.slice(0, 3)].map((p) => NodePath.resolve(p).toLowerCase()),
  );
  const targets = [];
  for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = NodePath.join(root, entry.name);
    const receiptFile = NodePath.join(config.releaseRoot, `receipt-${entry.name}.json`);
    if (!NodeFS.existsSync(receiptFile)) continue;
    const receipt = readJson(receiptFile);
    const finishedAt = Date.parse(receipt.finishedAt);
    if (
      receipt.result !== "healthy" ||
      !Number.isFinite(finishedAt) ||
      finishedAt >= verifiedAt ||
      typeof receipt.previous !== "string"
    )
      continue;
    if (keep.has(NodePath.resolve(receipt.previous).toLowerCase())) continue;
    const manifest = readJson(NodePath.join(target, "snapshot.json"));
    if (
      receipt.id !== entry.name ||
      manifest.id !== entry.name ||
      manifest.source !== config.baseDir ||
      manifest.offline !== true
    )
      throw new Error("Snapshot retention identity mismatch");
    if (
      NodeFS.lstatSync(target).isSymbolicLink() ||
      NodePath.dirname(NodeFS.realpathSync(target)).toLowerCase() !== root.toLowerCase()
    )
      throw new Error("Snapshot retention target escapes backup root");
    targets.push(target);
  }
  // Validate the complete deletion set before removing any private snapshot.
  for (const target of targets) NodeFS.rmSync(target, { recursive: true });
  return targets.map((target) => NodePath.basename(target));
}
const DEFAULT_SMOKE_MODELS = Object.freeze({
  codex: { instanceId: "codex", model: "gpt-6.2-sol", options: [{ id: "effort", value: "low" }] },
  claudeAgent: {
    instanceId: "claudeAgent",
    model: "claude-haiku-5-5",
    options: [{ id: "effort", value: "low" }],
  },
  antigravity: {
    instanceId: "antigravity",
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "low" }],
  },
});

function isQuotaExhausted(provider, now = Date.now()) {
  if (provider?.quotaExhausted === true) return true;
  const windows = [
    provider?.quota,
    ...(Array.isArray(provider?.quotaWindows) ? provider.quotaWindows : []),
  ].filter(Boolean);
  return windows.some((window) => {
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    if (Number.isFinite(resetsAt) && resetsAt <= now) return false;
    return window.remainingPercent === 0 || window.usedPercent >= 100;
  });
}

export function selectReadySmokeProviders(providers, config, now = Date.now()) {
  const targets = [];
  const skippedExhausted = [];
  const seenDrivers = new Set();
  const ready = (providers ?? []).filter(
    (provider) =>
      provider &&
      provider.enabled !== false &&
      provider.availability !== "unavailable" &&
      provider.status !== "unavailable" &&
      provider.auth?.status !== "unauthenticated" &&
      provider.modelCount > 0,
  );
  for (const provider of ready) {
    const driver = provider.driver;
    if (!driver || seenDrivers.has(driver)) continue;
    seenDrivers.add(driver);
    const instanceId = provider.instanceId ?? DEFAULT_SMOKE_MODELS[driver]?.instanceId ?? driver;
    if (isQuotaExhausted(provider, now)) {
      skippedExhausted.push({ driver, instanceId, reason: "quota-exhausted" });
      continue;
    }
    const configured =
      driver === "codex" && config?.modelSelection?.model
        ? { ...config.modelSelection, instanceId: config.modelSelection.instanceId ?? instanceId }
        : config?.smokeModels?.[driver];
    const fallbackModel =
      DEFAULT_SMOKE_MODELS[driver]?.model ??
      provider.defaultModel ??
      (Array.isArray(provider.models)
        ? typeof provider.models[0] === "string"
          ? provider.models[0]
          : provider.models[0]?.id
        : undefined);
    const modelSelection =
      configured && typeof configured === "object"
        ? { ...configured, instanceId: configured.instanceId ?? instanceId }
        : {
            instanceId,
            model: typeof configured === "string" ? configured : fallbackModel,
            ...(DEFAULT_SMOKE_MODELS[driver]?.options
              ? { options: DEFAULT_SMOKE_MODELS[driver].options }
              : {}),
          };
    if (!modelSelection.model) continue;
    targets.push({ driver, modelSelection });
  }
  return { targets, skippedExhausted };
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
      await copyDatabase(liveDatabase(), NodePath.join(root, databaseName));
      return await rehearseDatabase({
        node: config.node,
        server: NodePath.join(candidate, "apps/server/dist/bin.mjs"),
        backup: root,
      });
    },
    async waitForIdle() {
      const readIdle = async () => {
        const pages = await snapshotPages();
        const router =
          pages[0].voice === undefined
            ? await http("http://127.0.0.1:8085/health").then((r) => r.json())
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
      idle = io.checkIdleOnce
        ? await confirmIdle()
        : await until(confirmIdle, config.idleTimeoutSeconds ?? 3600);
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
      const { providerModels, providers, signInDriver } = await until(async () => {
        const { providers } = await cli(release, { kind: "providers" });
        const providerModels = {};
        for (const driver of ["codex", "claudeAgent", "antigravity"]) {
          const instances = providers.filter(
            (provider) => provider.driver === driver && provider.enabled,
          );
          if (
            instances.length > 0 &&
            instances.every((provider) => provider.auth.status === "unauthenticated")
          ) {
            return { providerModels, providers, signInDriver: driver };
          }
          providerModels[driver] = instances.reduce(
            (sum, provider) => sum + provider.modelCount,
            0,
          );
        }
        const missing = Object.keys(providerModels).filter((driver) => !providerModels[driver]);
        if (missing.length > 0) throw new Error(`${missing.join(", ")} did not list models`);
        return { providerModels, providers };
      }, 120);
      if (signInDriver) throw new Error(`${signInDriver} requires sign-in`);
      const { targets: smokeTargets, skippedExhausted } = selectReadySmokeProviders(
        providers,
        config,
      );
      if (smokeTargets.length === 0)
        throw new Error("No ready non-exhausted provider available for post-update smoke test");
      const act = async (command) => {
        const identity = await cli(release, { kind: "snapshot" });
        const receipt = await cli(release, {
          kind: "act",
          confirm: true,
          environmentId: identity.environmentId,
          runtime: identity.runtime,
          command: { ...command, commandId: NodeCrypto.randomUUID() },
        });
        if (receipt.status !== "accepted") {
          const detail = receipt.reason ?? receipt.message ?? receipt.status;
          throw new Error(`${command.type} verification was ${detail}`);
        }
      };
      const providerSmoke = [];
      for (const target of smokeTargets) {
        const threadId = NodeCrypto.randomUUID();
        const nonce = `deploy-proof-${target.driver}-${NodeCrypto.randomUUID()}`;
        let created = false;
        try {
          await act({
            type: "thread.create",
            threadId,
            projectId: config.projectId,
            ...(config.smokeSectionId ? { sectionId: config.smokeSectionId } : {}),
            title: `Deployment verification ${nonce}`,
            modelSelection: target.modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "server",
          });
          created = true;
          await act({
            type: "message.dispatch",
            threadId,
            messageId: NodeCrypto.randomUUID(),
            text: `Reply with exactly ${nonce}. Do not use tools.`,
            attachments: [],
            modelSelection: target.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          await until(async () => {
            const detail = await cli(release, { kind: "snapshot", thread: threadId });
            const failedRun = detail.runs.find((r) => ["failed", "cancelled"].includes(r.status));
            if (failedRun) {
              throw new Error(
                `run ${failedRun.status}: ${failedRun.error ?? failedRun.failure?.code ?? "unknown"}`,
              );
            }
            return (
              detail.messages.some(
                (m) => m.role === "assistant" && !m.streaming && m.text.trim() === nonce,
              ) && !detail.runs.some((r) => ["running", "waiting", "starting"].includes(r.status))
            );
          }, 300);
          providerSmoke.push({
            driver: target.driver,
            instanceId: target.modelSelection.instanceId,
            model: target.modelSelection.model,
            threadId,
            archived: true,
          });
        } catch (cause) {
          throw new Error(
            `Post-update sectioned-thread smoke failed for ${target.driver} (${target.modelSelection.instanceId}): ${cause?.message ?? cause}`,
            { cause },
          );
        } finally {
          if (created) await act({ type: "thread.archive", threadId });
        }
      }
      const solReply = providerSmoke.find((entry) => entry.driver === "codex") ?? providerSmoke[0];
      return {
        ok: true,
        ...observed,
        providerModels,
        solReply: { threadId: solReply.threadId, archived: true },
        providerSmoke,
        skippedExhausted,
        idle,
      };
    },
  };
}
async function main() {
  const [operation, configFile, candidate, proofModel, ownerOption] = process.argv.slice(2);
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
  if (ownerOption !== undefined && (!nightly || ownerOption !== "--switch-owners"))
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
            checkIdleOnce: true,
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
        : { checkIdleOnce: operation === "rollback-last" },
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
  if (result.result === "healthy" && !nightly) {
    result.deletedReleases = retainReleases(config.releaseRoot);
    result.deletedSnapshots = retainSnapshots(config);
  }
  console.log(JSON.stringify(result));
  if (result.ok === false || (result.result && result.result !== "healthy")) process.exitCode = 1;
}
if (process.argv[1] === import.meta.filename) await main();
