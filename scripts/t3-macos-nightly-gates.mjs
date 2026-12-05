import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

const inactive = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const sameRuntime = (left, right) =>
  Number.isSafeInteger(left?.pid) &&
  left.pid > 0 &&
  typeof left.startedAt === "string" &&
  left.pid === right?.pid &&
  left.startedAt === right?.startedAt;

function runAgent({ executable, entry, baseDir, electron }, args, request) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      executable,
      [entry, "agent", ...args, "--base-dir", baseDir],
      {
        env: electron ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env,
        stdio: ["pipe", "pipe", "ignore"],
        signal: AbortSignal.timeout(30_000),
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 16_000_000) child.kill();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`T3 agent ${args[0]} exited with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (cause) {
        reject(new Error("T3 agent output was not JSON", { cause }));
      }
    });
    child.stdin.on("error", reject);
    child.stdin.end(request === undefined ? undefined : JSON.stringify(request));
  });
}

export async function assertNightlyIdle(target, environmentId, expectedPid) {
  const threads = new Set();
  let first;
  let offset = 0;
  while (offset !== null) {
    const page = await runAgent(target, ["snapshot", "--offset", String(offset)]);
    first ??= page;
    if (
      page.environmentId !== environmentId ||
      !sameRuntime(page.runtime, first.runtime) ||
      (expectedPid !== undefined && page.runtime.pid !== expectedPid) ||
      !Number.isSafeInteger(page.snapshotSequence) ||
      page.snapshotSequence !== first.snapshotSequence ||
      !Number.isSafeInteger(first.threadCount) ||
      first.threadCount < 0 ||
      page.threadCount !== first.threadCount ||
      page.listPage?.offset !== offset ||
      !Array.isArray(page.threads)
    ) {
      throw new Error("T3 snapshot coverage or identity changed during the idle check");
    }
    const voice = page.voice;
    if (
      voice?.coverage !== "complete" ||
      voice.count !== 0 ||
      !Array.isArray(voice.openCalls) ||
      voice.openCalls.length !== 0 ||
      !Array.isArray(voice.activeSessions) ||
      voice.activeSessions.length !== 0 ||
      !sameRuntime(voice.runtime, first.runtime)
    ) {
      throw new Error("T3 has an active voice session or incomplete voice coverage");
    }
    for (const thread of page.threads) {
      if (typeof thread.id !== "string" || threads.has(thread.id)) {
        throw new Error("T3 snapshot contains missing or duplicate thread IDs");
      }
      if (
        thread.activeRunId !== null ||
        thread.pendingRuntimeRequest !== null ||
        !inactive.has(thread.status)
      ) {
        throw new Error("T3 has an active turn or pending request");
      }
      threads.add(thread.id);
    }
    const next = page.listPage.nextOffset;
    if (
      next !== null &&
      (!Number.isSafeInteger(page.listPage.limit) ||
        page.listPage.limit < 1 ||
        next !== offset + page.listPage.limit ||
        next > 1_000_000)
    ) {
      throw new Error("T3 snapshot returned invalid pagination");
    }
    offset = next;
  }
  if (threads.size !== first.threadCount) throw new Error("T3 snapshot omitted threads");
  return { runtime: first.runtime, threads: threads.size };
}

export async function verifyNightly(target, environmentId, expectedPid) {
  const request = (message) => runAgent(target, ["request"], message);
  const starting = await request({ kind: "snapshot" });
  function verifyIdentity(snapshot) {
    if (
      snapshot.environmentId !== environmentId ||
      !sameRuntime(snapshot.runtime, starting.runtime) ||
      (expectedPid !== undefined && snapshot.runtime.pid !== expectedPid)
    ) {
      throw new Error("The live T3 runtime changed during verification");
    }
  }
  verifyIdentity(starting);
  const existing = starting.threads[0];
  if (!existing) throw new Error("No existing thread is available for the live read");
  const detail = await request({ kind: "snapshot", thread: existing.id });
  verifyIdentity(detail);
  if (detail.thread?.id !== existing.id) throw new Error("Existing thread read failed");

  const deadline = Date.now() + 120_000;
  let providerModels;
  let codex;
  while (Date.now() < deadline) {
    const providerSnapshot = await request({ kind: "providers" });
    verifyIdentity(providerSnapshot);
    const { providers } = providerSnapshot;
    providerModels = {};
    for (const driver of ["codex", "claudeAgent", "antigravity"]) {
      const instances = providers.filter(
        (provider) => provider.driver === driver && provider.enabled,
      );
      if (
        instances.length &&
        instances.every((provider) => provider.auth.status === "unauthenticated")
      ) {
        throw new Error(`${driver} requires sign-in`);
      }
      providerModels[driver] = instances.reduce(
        (count, provider) => count + provider.modelCount,
        0,
      );
      if (driver === "codex") codex = instances.find((provider) => provider.modelCount > 0);
    }
    if (Object.values(providerModels).every((count) => count > 0)) break;
    await NodeTimersPromises.setTimeout(2_000);
  }
  if (!codex || Object.values(providerModels ?? {}).some((count) => !count)) {
    throw new Error("Codex, Claude or Antigravity/Gemini model discovery failed");
  }
  if (!codex.instanceId || !existing.projectId) {
    throw new Error("No usable Codex model or existing project for the scratch turn");
  }
  const modelSelection = { instanceId: codex.instanceId, model: "gpt-6.2-sol" };
  const threadId = NodeCrypto.randomUUID();
  const nonce = `deploy-proof-${NodeCrypto.randomUUID()}`;
  const act = async (command) => {
    const current = await request({ kind: "snapshot" });
    verifyIdentity(current);
    const receipt = await request({
      kind: "act",
      confirm: true,
      environmentId,
      runtime: current.runtime,
      command: { ...command, commandId: NodeCrypto.randomUUID() },
    });
    if (receipt.status !== "accepted") throw new Error(`T3 rejected ${command.type}`);
  };
  await act({
    type: "thread.create",
    threadId,
    projectId: existing.projectId,
    title: `Deployment verification ${nonce}`,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "agent",
    creationSource: "server",
  });
  await act({
    type: "message.dispatch",
    threadId,
    messageId: NodeCrypto.randomUUID(),
    text: `Reply with exactly ${nonce}. Do not use tools.`,
    attachments: [],
    modelSelection,
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  });
  const scratchDeadline = Date.now() + 300_000;
  while (Date.now() < scratchDeadline) {
    const scratch = await request({ kind: "snapshot", thread: threadId });
    verifyIdentity(scratch);
    if (
      scratch.messages.some(
        (message) =>
          message.role === "assistant" && !message.streaming && message.text.trim() === nonce,
      ) &&
      scratch.runs.every((run) => inactive.has(run.status))
    ) {
      await act({ type: "thread.archive", threadId });
      return {
        runtime: starting.runtime,
        existingThread: existing.id,
        scratchThread: threadId,
        providerModels,
      };
    }
    await NodeTimersPromises.setTimeout(1_000);
  }
  const scratch = await request({ kind: "snapshot", thread: threadId });
  verifyIdentity(scratch);
  const active = scratch.runs.find((run) =>
    ["starting", "running", "waiting"].includes(run.status),
  );
  if (active) {
    await act({ type: "run.interrupt", threadId, runId: active.id });
    const interruptDeadline = Date.now() + 15_000;
    while (Date.now() < interruptDeadline) {
      const latest = await request({ kind: "snapshot", thread: threadId });
      verifyIdentity(latest);
      if (latest.runs.every((run) => inactive.has(run.status))) break;
      await NodeTimersPromises.setTimeout(1_000);
    }
  }
  throw new Error(`T3 did not finish scratch turn ${threadId}`);
}

if (process.argv[1] === import.meta.filename) {
  const [mode, executable, entry, baseDir, environmentId, pid] = process.argv.slice(2);
  if (!executable || !entry || !baseDir || !environmentId || !["idle", "verify"].includes(mode)) {
    throw new Error(
      "Expected idle|verify [ELECTRON|NODE] SERVER_ENTRY BASE_DIR ENVIRONMENT_ID [PID]",
    );
  }
  const target = { executable, entry, baseDir, electron: pid === undefined };
  console.log(
    JSON.stringify(
      await (mode === "idle" ? assertNightlyIdle : verifyNightly)(
        target,
        environmentId,
        pid === undefined ? undefined : Number(pid),
      ),
    ),
  );
}
