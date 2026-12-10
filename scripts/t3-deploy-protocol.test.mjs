import { it } from "vite-plus/test";
import * as NodeAssert from "node:assert/strict";
import { decodeAgentRequest } from "../apps/server/src/cli/agentProtocol.ts";
import { productionAdapter } from "./t3-deploy.mjs";

it("pins both paused owners before the candidate starts", async () => {
  const commands = [];
  let script = "previous/t3-supervisor.mjs";
  const candidate = "candidate";
  const supervisorScript = import.meta.filename;
  const adapter = productionAdapter(
    {},
    {
      candidate,
      supervisorScript,
      owners: async (command, release) => {
        commands.push([command, release]);
        return ["server", "web"].map((mode) => ({
          mode,
          pid: null,
          paused: true,
          script,
        }));
      },
      observe: async (operation) => {
        NodeAssert.equal(await operation(), true);
      },
      switchOwners: async (release) => {
        commands.push(["switch", release]);
        script = supervisorScript;
      },
    },
  );
  await adapter.start(candidate);
  NodeAssert.deepEqual(commands, [
    ["status", undefined],
    ["switch", candidate],
    ["status", undefined],
    ["start", candidate],
  ]);
});

function fixture({
  wrongReply = false,
  runtimePid = 42,
  rejectDriver = null,
  exhaustedDrivers = [],
} = {}) {
  const commands = [];
  let reply;
  const existingThreadId = "existing-thread";
  const runtime = { pid: runtimePid, startedAt: "2026-10-25T00:00:00Z" };
  const adapter = productionAdapter(
    {
      projectId: "synthetic-project",
      modelSelection: { instanceId: "codex", model: "gpt-6.2-sol" },
      healthUrls: ["synthetic:3774", "synthetic:6803", "synthetic:9445"],
    },
    {
      owners: async () => [
        {
          mode: "server",
          pid: 42,
          release: "synthetic",
          startedAt: runtime.startedAt,
          paused: false,
        },
      ],
      fetch: async () => ({ status: 200 }),
      observe: async (operation) => {
        const value = await operation();
        NodeAssert.ok(value);
        return value;
      },
      cli: async (_release, wire) => {
        const request = decodeAgentRequest(JSON.stringify(wire));
        if (request.kind === "providers") {
          return {
            providers: ["codex", "claudeAgent", "antigravity"].map((driver) => ({
              driver,
              instanceId: driver,
              enabled: true,
              auth: { status: "authenticated" },
              modelCount: 1,
              ...(exhaustedDrivers.includes(driver)
                ? { quota: { remainingPercent: 0, resetsAt: "2099-01-01T00:00:00Z" } }
                : {}),
            })),
          };
        }
        if (request.kind === "act") {
          commands.push(request.action.command);
          if (
            rejectDriver &&
            request.action.command.type === "thread.create" &&
            request.action.command.modelSelection?.instanceId === rejectDriver
          ) {
            return { status: "rejected", reason: "section-context-unsupported" };
          }
          if (request.action.command.type === "message.dispatch")
            reply = request.action.command.text.split("exactly ")[1].split(".")[0];
          return { status: "accepted" };
        }
        return {
          environmentId: "synthetic-environment",
          runtime,
          threads: [{ id: existingThreadId }],
          thread: { id: existingThreadId },
          messages: [
            { role: "assistant", streaming: false, text: wrongReply ? "incorrect" : reply },
          ],
          runs: [],
        };
      },
    },
  );
  return { adapter, commands };
}
it("deployment proof runs one real sectioned thread per ready provider and archives each", async () => {
  const { adapter, commands } = fixture();
  const result = await adapter.health("synthetic");
  NodeAssert.equal(result.ok, true);
  NodeAssert.deepEqual(
    commands.map((command) => command.type),
    [
      "thread.create",
      "message.dispatch",
      "thread.archive",
      "thread.create",
      "message.dispatch",
      "thread.archive",
      "thread.create",
      "message.dispatch",
      "thread.archive",
    ],
  );
  NodeAssert.deepEqual(
    result.providerSmoke.map((entry) => entry.driver),
    ["codex", "claudeAgent", "antigravity"],
  );
  NodeAssert.match(commands[0].title, /Deployment verification deploy-proof-codex-/);
  NodeAssert.equal(result.solReply.archived, true);
  NodeAssert.equal(commands[2].threadId, commands[0].threadId);
});
it("rejecting a non-Codex sectioned thread fails health so deploy rolls back", async () => {
  const { adapter } = fixture({ rejectDriver: "antigravity" });
  await NodeAssert.rejects(
    adapter.health("synthetic"),
    /Post-update sectioned-thread smoke failed for antigravity.*section-context-unsupported/,
  );
});
it("skips a quota-exhausted provider while still smoking remaining ready providers", async () => {
  const { adapter } = fixture({ exhaustedDrivers: ["codex"] });
  const result = await adapter.health("synthetic");
  NodeAssert.equal(result.ok, true);
  NodeAssert.deepEqual(
    result.providerSmoke.map((entry) => entry.driver),
    ["claudeAgent", "antigravity"],
  );
  NodeAssert.deepEqual(
    result.skippedExhausted.map((entry) => entry.driver),
    ["codex"],
  );
});
it("a wrong proof reply fails health and still archives the proof thread", async () => {
  const { adapter, commands } = fixture({ wrongReply: true });
  await NodeAssert.rejects(adapter.health("synthetic"));
  NodeAssert.equal(commands.at(-1).type, "thread.archive");
  NodeAssert.equal(commands.at(-1).threadId, commands[0].threadId);
});
it("an unrelated server PID fails before creating a proof thread", async () => {
  const { adapter, commands } = fixture({ runtimePid: 43 });
  await NodeAssert.rejects(adapter.health("synthetic"));
  NodeAssert.deepEqual(commands, []);
});
