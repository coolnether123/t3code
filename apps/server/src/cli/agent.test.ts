// @effect-diagnostics-next-line nodeBuiltinImport:off -- Capture the native CLI console's exact stderr bytes.
import * as NodeConsole from "node:console";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Capture the console's writes through a Node writable stream.
import * as NodeStream from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import {
  AuthSessionId,
  CommandId,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentAuthInvalidError,
} from "@t3tools/contracts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  resolveAgentTarget,
  withAgentSession,
  executeAgentRequest,
  handleAgentCliFailure,
} from "./agent.ts";
import contract from "./otis-caller-contract-fixture.json" with { type: "json" };
import wake from "./otis-wake-contract-fixture.json" with { type: "json" };
import {
  AgentCliError,
  agentCommandSchema,
  decodeAgentAction,
  decodeAgentRequest,
  encodeAgentOutput,
} from "./agentProtocol.ts";

const now = "2026-08-31T04:00:00.000Z";
const runtime = {
  version: 1,
  pid: 123,
  port: 8282,
  origin: "http://127.0.0.1:8282",
  startedAt: now,
};
const descriptor = {
  environmentId: "env-a",
  label: "Scratch",
  platform: { os: "windows", arch: "x64" },
  serverVersion: "0.0.33",
  capabilities: { repositoryIdentity: true, threadPinning: true, threadSettlement: true },
};
const shell = {
  schemaVersion: 2,
  snapshotSequence: 12,
  projects: [],
  threads: [],
  archivedThreads: [],
};
const project = {
  id: "project-a",
  title: "Scratch",
  workspaceRoot: "/scratch",
  defaultModelSelection: null,
  scripts: [],
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const fs = FileSystem.layerNoop({
  readFileString: (path) =>
    Effect.succeed(path.endsWith("environment-id") ? "env-a" : json(runtime)),
});

function fakeAuth() {
  const issued: Array<Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueSession"]>[0]> =
    [];
  const revoked: string[] = [];
  const auth = {
    issueSession: (
      input: Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueSession"]>[0],
    ) => {
      issued.push(input);
      return Effect.succeed({
        sessionId: AuthSessionId.make("session-a"),
        token: "private-test-token",
        method: "bearer-access-token" as const,
        scopes: input?.scopes ?? [],
        subject: "test",
        client: { deviceType: "bot" as const },
        expiresAt: DateTime.makeUnsafe(now),
      });
    },
    revokeSession: (id: AuthSessionId) =>
      Effect.sync(() => {
        revoked.push(id);
        return true;
      }),
  } satisfies Pick<EnvironmentAuth.EnvironmentAuth["Service"], "issueSession" | "revokeSession">;
  return { auth, issued, revoked };
}

const testLayer = Layer.mergeAll(fs, Path.layer, FetchHttpClient.layer);
const isAgentCliError = Schema.is(AgentCliError);

const mockFetch = (
  handler: (url: string | Request | URL, options?: RequestInit) => Promise<Response>,
): typeof fetch => Object.assign(handler, { preconnect: () => {} });

it.effect("produces the wake contract through the CLI request path", () =>
  Effect.gen(function* () {
    const previousExitCode = process.exitCode;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.exitCode = previousExitCode;
      }),
    );
    process.exitCode = 0;
    const state = fakeAuth();
    const threadId = wake.snapshot.thread.id;
    const detail = {
      snapshotSequence: 12,
      historyCursor: null,
      hasMoreHistory: false,
      latestLocalTurnOrdinal: null,
      projection: {
        thread: {
          id: threadId,
          projectId: project.id,
          title: "Scratch",
          createdBy: "user",
          creationSource: "web",
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
        },
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        plans: [],
        turnItems: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [],
        updatedAt: now,
      },
    };
    let scenario:
      | "present"
      | "absent"
      | "accepted"
      | "replayed"
      | "rejected"
      | "unknown"
      | "refused" = "present";
    const receivedCommands: unknown[] = [];
    const run = (request: Parameters<typeof executeAgentRequest>[1]) =>
      Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, request, state.auth);
      }).pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url, options) => {
            const { pathname } = new URL(String(url));
            if (pathname === "/.well-known/t3/environment") return Response.json(descriptor);
            if (pathname === "/api/orchestration/shell") return Response.json(shell);
            if (pathname === "/api/orchestration/agent/thread-snapshot" && scenario === "absent") {
              return Response.json({
                status: "thread-not-found",
                threadId,
                environmentId: descriptor.environmentId,
                runtime: { pid: runtime.pid, startedAt: now },
              });
            }
            if (
              pathname === "/api/orchestration/agent/thread-snapshot" ||
              pathname.endsWith("/bounded")
            ) {
              if (scenario === "refused") return new Response(null, { status: 401 });
              return Response.json({
                ...detail,
                snapshotSequence: receivedCommands.length ? 13 : 12,
              });
            }
            if (pathname.endsWith("/dispatch")) {
              receivedCommands.push(await new Response(options?.body).json());
              if (scenario === "rejected") {
                return Response.json(
                  new EnvironmentAuthInvalidError({
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    traceId: "trace-a",
                  }),
                  { status: 401 },
                );
              }
              if (scenario === "unknown") throw new TypeError("Connection closed before receipt");
              // The orchestration dispatch endpoint returns only sequence for both fresh and replayed receipts.
              return Response.json({ sequence: 13 });
            }
            return new Response(null, { status: 404 });
          }),
        ),
      );
    const snapshotRequest = decodeAgentRequest(json({ kind: "snapshot", thread: threadId }));
    const snapshot = JSON.parse(encodeAgentOutput(yield* run(snapshotRequest)));
    const { id, modelSelection, archivedAt, deletedAt } = snapshot.thread;
    expect({
      environmentId: snapshot.environmentId,
      runtime: snapshot.runtime,
      thread: { id, modelSelection, archivedAt, deletedAt },
      messages: snapshot.messages,
    }).toEqual(wake.snapshot);
    scenario = "absent";
    expect(JSON.parse(encodeAgentOutput(yield* run(snapshotRequest)))).toEqual(wake.threadNotFound);
    const {
      environmentId,
      runtime: capabilityRuntime,
      commands,
    } = JSON.parse(
      encodeAgentOutput(yield* run({ kind: "capabilities", command: "message.dispatch" })),
    );
    expect({ environmentId, runtime: capabilityRuntime, commands }).toEqual(wake.capabilities);
    const action = decodeAgentAction(
      json({
        environmentId: descriptor.environmentId,
        runtime: { pid: runtime.pid, startedAt: now },
        command: {
          type: "message.dispatch",
          commandId: "wake-a",
          messageId: "wake-a",
          threadId,
          createdBy: "agent",
          creationSource: "mcp",
          text: "Completed the assigned task.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        },
      }),
    );
    for (const outcome of ["accepted", "replayed", "rejected", "unknown"] as const) {
      scenario = outcome;
      const { readback, ...receipt } = JSON.parse(
        encodeAgentOutput(yield* run({ kind: "act", action })),
      );
      expect(receipt).toEqual(wake.dispatch[outcome]);
      if (outcome === "accepted" || outcome === "replayed")
        expect(readback.thread.id).toBe(threadId);
      else expect(readback).toBeUndefined();
    }
    expect(receivedCommands[0]).toMatchObject({ commandId: action.command.commandId, threadId });
    expect(receivedCommands[1]).toEqual(receivedCommands[0]);
    scenario = "refused";
    expect(yield* handleAgentCliFailure(run({ kind: "act", action }))).toBeUndefined();
    expect(receivedCommands).toHaveLength(4);
    expect(process.exitCode).toBe(wake.dispatch.refused.exitCode);
    const errors = yield* TestConsole.errorLines;
    expect(errors).toHaveLength(1);
    expect(String(errors[0]).startsWith(wake.dispatch.refused.stderrPrefix)).toBe(true);
  }).pipe(Effect.provide(TestConsole.layer)),
);

describe("agent authentication", () => {
  it.effect.each(contract.threadIds)("relays the $kind contract thread ID exactly", (entry) =>
    Effect.gen(function* () {
      if ("commandId" in entry && entry.commandId !== undefined) {
        expect(derive.delegatedTaskThread({ commandId: CommandId.make(entry.commandId) })).toBe(
          entry.threadId,
        );
      }
      const state = fakeAuth();
      const fixture = "inert-cli-contract-input";
      const contractDescriptor = { ...descriptor, environmentId: contract.answer.environmentId };
      const files = FileSystem.layerNoop({
        readFileString: (path) =>
          Effect.succeed(
            path.endsWith("environment-id")
              ? contractDescriptor.environmentId
              : json({ ...runtime, ...contract.answer.runtime }),
          ),
      });
      const request = { ...contract.request, thread: entry.threadId, token: fixture };
      const answer = { ...contract.answer, threadId: entry.threadId };
      const received = yield* Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, decodeAgentRequest(json(request)), state.auth);
      }).pipe(
        Effect.provide(Layer.mergeAll(files, Path.layer, FetchHttpClient.layer)),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url, options) => {
            const pathname = new URL(String(url)).pathname;
            if (pathname === "/.well-known/t3/environment") {
              return Response.json(contractDescriptor);
            }
            expect(pathname).toBe("/api/orchestration/otis-caller");
            expect(options?.method).toBe("POST");
            expect(new Headers(options?.headers).has("authorization")).toBe(true);
            const forwarded = (await new Response(options?.body).json()) as {
              thread: string;
              token: string;
            };
            expect(forwarded.thread).toBe(entry.threadId);
            expect(forwarded.token === fixture).toBe(true);
            return Response.json(answer);
          }),
        ),
      );
      expect(received).toEqual(answer);
      expect(process.exitCode ?? 0).toBe(contract.successExitCode);
      expect(JSON.parse(encodeAgentOutput(received))).toEqual(answer);
      expect(state.issued[0]?.scopes).toEqual([AuthOrchestrationReadScope]);
      expect(state.revoked).toEqual(["session-a"]);
    }),
  );

  it.effect.each(contract.refusals)("emits the $name contract refusal and exit code", (row) =>
    Effect.gen(function* () {
      const previousExitCode = process.exitCode;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.exitCode = previousExitCode;
        }),
      );
      const state = fakeAuth();
      const request = { ...contract.request, token: "inert-cli-contract-input" };
      const reason = (name: string) => name === row.name;
      const input = reason("invalidJson")
        ? "{"
        : reason("unknownField")
          ? json({ ...request, extra: true })
          : reason("invalidThreadOrNonStringToken")
            ? json({ ...request, thread: "", token: null })
            : json(request);
      const stderrChunks: Buffer[] = [];
      const stderrStream = new NodeStream.Writable({
        write(chunk: Buffer, _encoding, done) {
          stderrChunks.push(chunk);
          done();
        },
      });
      const cliConsole = new NodeConsole.Console({ stdout: stderrStream, stderr: stderrStream });
      const files = FileSystem.layerNoop({
        readFileString: (path) =>
          Effect.succeed(
            path.endsWith("environment-id")
              ? descriptor.environmentId
              : reason("noRecordedRuntime")
                ? ""
                : json(
                    reason("nonLoopbackOrigin")
                      ? { ...runtime, origin: "https://example.test" }
                      : runtime,
                  ),
          ),
      });
      yield* handleAgentCliFailure(
        Effect.gen(function* () {
          const decoded = yield* Effect.try({
            try: () => decodeAgentRequest(input),
            catch: (error) =>
              isAgentCliError(error)
                ? error
                : new AgentCliError({ message: "Invalid agent request." }),
          });
          const target = yield* resolveAgentTarget("/sandbox");
          return yield* executeAgentRequest(target, decoded, state.auth);
        }).pipe(
          Effect.provide(Layer.mergeAll(files, Path.layer, FetchHttpClient.layer)),
          Effect.provideService(
            FetchHttpClient.Fetch,
            mockFetch(async (url) => {
              if (new URL(String(url)).pathname === "/.well-known/t3/environment") {
                return Response.json(
                  reason("environmentDescriptorMismatch")
                    ? { ...descriptor, environmentId: "other-environment" }
                    : descriptor,
                );
              }
              if (
                reason("runtimeMismatch") ||
                reason("wrongThread") ||
                reason("wrongEnvironment")
              ) {
                return Response.json({
                  ...contract.answer,
                  environmentId: reason("wrongEnvironment")
                    ? "other-environment"
                    : descriptor.environmentId,
                  threadId: reason("wrongThread") ? "other-thread" : request.thread,
                  runtime: {
                    ...runtime,
                    pid: reason("runtimeMismatch") ? runtime.pid + 1 : runtime.pid,
                  },
                });
              }
              return Response.json(
                { code: "not_found", reason: "otis_caller_not_vouched", traceId: null },
                { status: 404 },
              );
            }),
          ),
        ),
      ).pipe(
        Effect.updateService(Console.Console, (console) => ({
          ...console,
          error: cliConsole.error,
        })),
      );
      const stderr = Buffer.concat(stderrChunks);
      expect(process.exitCode).toBe(row.exitCode);
      expect(stderr.toString("utf8").startsWith(row.stderrPrefix)).toBe(true);
      expect(stderr).toEqual(Buffer.from(row.stderr, "utf8"));
    }),
  );

  it.effect.each([true, false])("reads the bridge status when supported (%s)", (supported) =>
    Effect.gen(function* () {
      const state = fakeAuth();
      const status = { bridge: "otis", recentVerifications: { vouched: 2, refused: 1 } };
      const result = yield* Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, { kind: "capabilities" }, state.auth);
      }).pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url) => {
            switch (new URL(String(url)).pathname) {
              case "/.well-known/t3/environment":
                return Response.json(descriptor);
              case "/api/orchestration/otis-caller/status":
                return supported ? Response.json(status) : new Response(null, { status: 404 });
              default:
                return Response.json(shell);
            }
          }),
        ),
      );
      expect(Object.hasOwn(result, "otisCaller")).toBe(supported);
      if (supported) expect(result).toMatchObject({ otisCaller: status });
    }),
  );

  it.effect("checks the descriptor without transmitting a token", () =>
    Effect.gen(function* () {
      const requests: Array<RequestInit | undefined> = [];
      const result = yield* resolveAgentTarget("/sandbox").pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (_url, options) => {
            requests.push(options);
            return Response.json(descriptor);
          }),
        ),
      );
      expect(result.environmentId).toBe("env-a");
      expect(new Headers(requests[0]?.headers).get("authorization")).toBeNull();
    }),
  );
  it.effect("rejects a wrong environment before acquiring any auth session", () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        resolveAgentTarget("/sandbox").pipe(
          Effect.provide(testLayer),
          Effect.provideService(
            FetchHttpClient.Fetch,
            mockFetch(async () => Response.json({ ...descriptor, environmentId: "wrong" })),
          ),
        ),
      );
      expect(result._tag).toBe("Failure");
    }),
  );
  it.effect("issues minimum short-lived scopes and revokes on failed use", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      const result = yield* Effect.result(
        withAgentSession(state.auth, false, () => Effect.fail("failed read")),
      );
      expect(result._tag).toBe("Failure");
      expect(state.issued[0]?.scopes).toEqual([AuthOrchestrationReadScope]);
      expect(Duration.toMillis(state.issued[0]!.ttl!)).toBe(120000);
      expect(state.revoked).toEqual(["session-a"]);
      yield* withAgentSession(state.auth, true, () => Effect.void);
      expect(state.issued[1]?.scopes).toEqual([
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
      ]);
    }),
  );
});

describe("agent thread snapshot", () => {
  it.effect.each([
    "confirmed absence",
    "legacy unqualified 404",
    "wrong thread",
    "wrong environment",
    "wrong runtime",
    "unauthorized",
    "bad request",
    "unreachable",
    "timeout",
    "descriptor mismatch",
  ] as const)("handles %s", (scenario) =>
    Effect.gen(function* () {
      const previousExitCode = process.exitCode;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.exitCode = previousExitCode;
        }),
      );
      process.exitCode = 0;
      const state = fakeAuth();
      const pending = yield* Deferred.make<void>();
      const threadId = contract.threadIds.find((entry) => entry.kind === "longDelegated")!.threadId;
      const request = decodeAgentRequest(json({ kind: "snapshot", thread: threadId }));
      const identity = {
        environmentId: descriptor.environmentId,
        runtime: { pid: runtime.pid, startedAt: now },
      };
      const run = yield* Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, request, state.auth);
      }).pipe(
        handleAgentCliFailure,
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url) => {
            const { pathname, searchParams } = new URL(String(url));
            if (pathname === "/.well-known/t3/environment")
              return Response.json(
                scenario === "descriptor mismatch"
                  ? { ...descriptor, environmentId: "env-b" }
                  : descriptor,
              );
            if (pathname === "/api/orchestration/shell") return Response.json(shell);
            if (pathname.startsWith("/api/orchestration/threads/"))
              return new Response(null, { status: 404 });
            expect(pathname).toBe("/api/orchestration/agent/thread-snapshot");
            expect(searchParams.get("threadId")).toBe(threadId);
            if (scenario === "unreachable") throw new TypeError("Connection refused");
            if (scenario === "timeout") {
              Deferred.doneUnsafe(pending, Effect.void);
              return new Promise<Response>(() => {});
            }
            if (scenario === "unauthorized") return new Response(null, { status: 401 });
            if (scenario === "bad request") return new Response(null, { status: 400 });
            if (scenario === "legacy unqualified 404") return new Response(null, { status: 404 });
            return Response.json({
              status: "thread-not-found",
              threadId: scenario === "wrong thread" ? "another-thread" : threadId,
              environmentId: scenario === "wrong environment" ? "env-b" : identity.environmentId,
              runtime:
                scenario === "wrong runtime" ? { ...identity.runtime, pid: 456 } : identity.runtime,
            });
          }),
        ),
        Effect.forkChild,
      );
      if (scenario === "timeout") {
        yield* Deferred.await(pending);
        yield* TestClock.adjust("10 seconds");
      }
      const result = yield* Fiber.join(run);
      if (scenario === "confirmed absence") {
        expect(process.exitCode).toBe(0);
        expect(yield* TestConsole.errorLines).toEqual([]);
        expect(JSON.parse(encodeAgentOutput(result))).toEqual({
          status: "thread-not-found",
          threadId,
          ...identity,
        });
      } else {
        expect(result).toBeUndefined();
        expect(process.exitCode).toBe(1);
        expect((yield* TestConsole.errorLines).map(String)).toEqual([
          scenario === "descriptor mismatch"
            ? "Agent request rejected: Server descriptor does not match the selected environment. No token was issued or transmitted."
            : "Agent request rejected: Live server request failed. No credentials or server response body are included in this error.",
        ]);
      }
    }).pipe(Effect.provide(TestConsole.layer)),
  );
});

describe("agent HTTP action receipt", () => {
  it.effect("restores using archived metadata before any transcript read", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      const archived = {
        id: "archived-a",
        projectId: "project-a",
        title: "Archived fixture",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: "archived-a", parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        latestRunId: null,
        activeRunId: null,
        status: "idle",
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        hasActionableProposedPlan: false,
        itemCount: 0,
        visibleItemCount: 0,
        createdAt: now,
        updatedAt: now,
        archivedAt: now,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
      };
      const action = decodeAgentAction(
        json({
          environmentId: "env-a",
          runtime: { pid: 123, startedAt: now },
          command: { type: "thread.unarchive", commandId: "restore-a", threadId: archived.id },
        }),
      );
      let dispatched = false;
      let shellReads = 0;
      let transcriptReadsBeforeDispatch = 0;
      const result = yield* Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, { kind: "act", action }, state.auth);
      }).pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url) => {
            const path = new URL(String(url)).pathname;
            if (path.includes("/.well-known/")) return Response.json(descriptor);
            if (path === "/api/orchestration/shell") {
              shellReads++;
              return Response.json({ ...shell, projects: [project] });
            }
            if (path.endsWith("/archived-a/shell")) return Response.json(archived);
            if (path.endsWith("/dispatch")) {
              dispatched = true;
              return Response.json({ sequence: 13 });
            }
            if (!dispatched) transcriptReadsBeforeDispatch++;
            throw new Error("Transcript deliberately unavailable");
          }),
        ),
      );
      expect(result).toMatchObject({ status: "accepted", commandId: "restore-a", sequence: 13 });
      expect(dispatched).toBe(true);
      expect(shellReads).toBe(2);
      expect(transcriptReadsBeforeDispatch).toBe(0);
      expect(state.revoked).toEqual(["session-a"]);
    }),
  );

  it.effect("rejects oversized receipt identity before HTTP dispatch", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      let dispatches = 0;
      const action = decodeAgentAction(
        json({
          environmentId: "env-a",
          runtime: { pid: 123, startedAt: now },
          command: {
            type: "project.create",
            commandId: "x".repeat(200 * 1024),
            projectId: "project-a",
            title: "Scratch",
            workspaceRoot: "/scratch",
          },
        }),
      );
      expect(() =>
        encodeAgentOutput({
          status: "accepted",
          commandId: action.command.commandId,
          sequence: 13,
        }),
      ).toThrow();
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const target = yield* resolveAgentTarget("/sandbox");
          return yield* executeAgentRequest(target, { kind: "act", action }, state.auth);
        }).pipe(
          Effect.provide(testLayer),
          Effect.provideService(
            FetchHttpClient.Fetch,
            mockFetch(async (url) => {
              if (String(url).endsWith("/mutate")) {
                dispatches++;
                return Response.json(project);
              }
              return Response.json(String(url).includes("/.well-known/") ? descriptor : shell);
            }),
          ),
        ),
      );
      expect(dispatches).toBe(0);
      expect(result._tag).toBe("Failure");
      expect(state.revoked).toEqual(["session-a"]);
    }),
  );
  it.effect("reports an explicit auth refusal as rejected, not a provider failure", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      const action = decodeAgentAction(
        json({
          environmentId: "env-a",
          runtime: { pid: 123, startedAt: now },
          command: {
            type: "project.create",
            commandId: "command-denied",
            projectId: "project-a",
            title: "Scratch",
            workspaceRoot: "/scratch",
          },
        }),
      );
      const result = yield* Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, { kind: "act", action }, state.auth);
      }).pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url) => {
            if (String(url).endsWith("/mutate"))
              return Response.json(
                new EnvironmentAuthInvalidError({
                  code: "auth_invalid",
                  reason: "invalid_credential",
                  traceId: "trace-a",
                }),
                { status: 401 },
              );
            return Response.json(String(url).includes("/.well-known/") ? descriptor : shell);
          }),
        ),
      );
      expect(result).toMatchObject({
        status: "rejected",
        commandId: "command-denied",
        rejection: { code: "auth_invalid", traceId: "trace-a" },
      });
      expect(state.revoked).toEqual(["session-a"]);
    }),
  );
  it.effect("does not retry an uncertain dispatch and still revokes the session", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      let dispatchCount = 0;
      const request = decodeAgentAction(
        json({
          environmentId: "env-a",
          runtime: { pid: 123, startedAt: now },
          command: {
            type: "project.create",
            commandId: "command-a",
            projectId: "project-a",
            title: "Scratch",
            workspaceRoot: "/scratch",
          },
        }),
      );
      const program = Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, { kind: "act", action: request }, state.auth);
      });
      const result = yield* program.pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url) => {
            if (String(url).endsWith("/mutate")) {
              dispatchCount++;
              throw new Error("private-test-token transport failure");
            }
            return Response.json(String(url).includes("/.well-known/") ? descriptor : shell);
          }),
        ),
      );
      expect(result).toMatchObject({
        status: "unknown",
        commandId: "command-a",
        target: { projectId: "project-a" },
      });
      expect(json(result)).not.toContain("private-test-token");
      expect(dispatchCount).toBe(1);
      expect(state.revoked).toEqual(["session-a"]);
    }),
  );
  it("generates schema discovery from existing command definitions", () => {
    expect(json(agentCommandSchema("thread.create"))).toContain("runtimeMode");
    expect(json(agentCommandSchema("message.dispatch"))).toContain("targetRunId");
    expect(() => agentCommandSchema("thread.delete")).toThrow();
  });
  it.effect("keeps accepted receipts when readback fails without retrying", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      let dispatches = 0;
      const action = decodeAgentAction(
        json({
          environmentId: "env-a",
          runtime: { pid: 123, startedAt: now },
          command: {
            type: "project.create",
            commandId: "command-accepted",
            projectId: "project-a",
            title: "Scratch",
            workspaceRoot: "/scratch",
          },
        }),
      );
      const result = yield* Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, { kind: "act", action }, state.auth);
      }).pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url) => {
            if (String(url).includes("/.well-known/")) return Response.json(descriptor);
            if (String(url).endsWith("/mutate")) {
              dispatches++;
              return Response.json(project);
            }
            if (dispatches > 0) throw new Error("readback unavailable");
            return Response.json(shell);
          }),
        ),
      );
      expect(result).toMatchObject({
        status: "accepted",
        commandId: "command-accepted",
        sequence: null,
        providerCompletion: "not-confirmed",
        projectionObserved: false,
        readbackError: "Receipt accepted; subsequent readback failed.",
      });
      expect(dispatches).toBe(1);
      expect(state.revoked).toEqual(["session-a"]);
    }),
  );
});

describe("agent request mode", () => {
  it.effect("reads bounded provider summaries with only orchestration-read scope", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      const request = decodeAgentRequest('{"kind":"providers","instance":"codex_work"}');
      const requestedUrls: string[] = [];
      const result = yield* Effect.gen(function* () {
        const target = yield* resolveAgentTarget("/sandbox");
        return yield* executeAgentRequest(target, request, state.auth);
      }).pipe(
        Effect.provide(testLayer),
        Effect.provideService(
          FetchHttpClient.Fetch,
          mockFetch(async (url) => {
            const address = String(url);
            requestedUrls.push(address);
            if (address.includes("/.well-known/")) return Response.json(descriptor);
            if (address.includes("/api/providers"))
              return Response.json({
                providers: [
                  {
                    instanceId: "codex_work",
                    driver: "codex",
                    displayName: "Work Codex",
                    enabled: true,
                    status: "ready",
                    availability: "available",
                    message: "Desktop daemon connected",
                    messageTruncated: false,
                    version: "1.0.0",
                    auth: { status: "authenticated", type: "oauth", label: "Signed in" },
                    modelCount: 4,
                    skillCount: 2,
                    desktopBacked: true,
                  },
                ],
                providerCount: 1,
                providersOmitted: 0,
              });
            throw new Error("Unexpected provider request path.");
          }),
        ),
      );
      expect(result).toMatchObject({
        environmentId: "env-a",
        runtime: { pid: 123, startedAt: now },
        providers: [{ instanceId: "codex_work", desktopBacked: true, modelCount: 4 }],
      });
      expect(state.issued[0]?.scopes).toEqual([AuthOrchestrationReadScope]);
      expect(requestedUrls.some((url) => url.includes("instanceId=codex_work"))).toBe(true);
      expect(json(result)).not.toContain("private-test-token");
    }),
  );

  it.effect("dispatches confirmed actions through the existing identity validator", () =>
    Effect.gen(function* () {
      const state = fakeAuth();
      let dispatches = 0;
      const request = decodeAgentRequest(
        json({
          kind: "act",
          confirm: true,
          environmentId: "another-environment",
          runtime: { pid: 123, startedAt: now },
          command: {
            type: "project.create",
            commandId: "command-a",
            projectId: "project-a",
            title: "Scratch",
            workspaceRoot: "/scratch",
          },
        }),
      );
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const target = yield* resolveAgentTarget("/sandbox");
          return yield* executeAgentRequest(target, request, state.auth);
        }).pipe(
          Effect.provide(testLayer),
          Effect.provideService(
            FetchHttpClient.Fetch,
            mockFetch(async (url) => {
              const address = String(url);
              if (address.includes("/.well-known/")) return Response.json(descriptor);
              if (address.endsWith("/mutate")) {
                dispatches++;
                return Response.json(project);
              }
              return Response.json(shell);
            }),
          ),
        ),
      );
      expect(result._tag).toBe("Failure");
      expect(dispatches).toBe(0);
      expect(state.issued[0]?.scopes).toEqual([
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
      ]);
      expect(state.revoked).toEqual(["session-a"]);
    }),
  );
});
