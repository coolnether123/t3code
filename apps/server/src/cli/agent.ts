import * as NodeProcess from "node:process";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  EnvironmentId,
  EnvironmentAuthInvalidError,
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
  ProviderInstanceId,
  ThreadId,
  requiredScopesForProjectMutation,
  type AuthEnvironmentScope,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";
import {
  AGENT_ACTION_MAX_BYTES,
  AGENT_COMMAND_TYPES,
  AGENT_OUTPUT_MAX_BYTES,
  AGENT_RECEIPT_METADATA_MAX_BYTES,
  AGENT_REQUEST_MAX_BYTES,
  AGENT_TURN_LIMIT_SCHEMA,
  AGENT_OFFSET_SCHEMA,
  AgentCliError,
  assertAgentActionConfirmed,
  agentCommandSchema,
  compactAgentSnapshot,
  compactAgentProviders,
  decodeAgentRequest,
  decodeAgentAction,
  encodeAgentOutput,
  validateAgentRequest,
  validateAgentAction,
  validateAgentIdentity,
  validateAgentOrigin,
  validateAgentReceiptMetadata,
  type AgentRequest,
} from "./agentProtocol.ts";

const fail = (message: string) => Effect.fail(new AgentCliError({ message }));
const isAgentCliError = Schema.is(AgentCliError);
/** Expected CLI refusals must let pending native close callbacks drain on Windows. */
export const handleAgentCliFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchIf(isAgentCliError, (error) =>
      Effect.gen(function* () {
        yield* Console.error(`Agent request rejected: ${error.message}`);
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
      }),
    ),
  );
const isDispatchRejection = Schema.is(
  Schema.Union([
    EnvironmentAuthInvalidError,
    EnvironmentRequestInvalidError,
    EnvironmentScopeRequiredError,
  ]),
);
const checked = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) =>
      isAgentCliError(error) ? error : new AgentCliError({ message: "Invalid agent request." }),
  });
const boundedHttp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeout(Duration.seconds(10)),
    Effect.mapError(
      () =>
        new AgentCliError({
          message:
            "Live server request failed. No credentials or server response body are included in this error.",
        }),
    ),
  );

export const resolveAgentTarget = Effect.fn("resolveAgentTarget")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(baseDir))
    return yield* fail("--base-dir must be an explicit absolute path.");
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
    baseDirIsExplicit: true,
  });
  const runtime = yield* readPersistedServerRuntimeState(paths.serverRuntimeStatePath).pipe(
    Effect.mapError(
      () =>
        new AgentCliError({
          message: "Cannot read runtime state from the selected data directory.",
        }),
    ),
  );
  if (Option.isNone(runtime))
    return yield* fail(
      "No running server is recorded for this data directory. Agent commands have no offline fallback.",
    );
  const localIdText = yield* fs
    .readFileString(paths.environmentIdPath)
    .pipe(
      Effect.mapError(
        () => new AgentCliError({ message: "Cannot read the selected environment identity." }),
      ),
    );
  const environmentId = yield* checked(() => EnvironmentId.make(localIdText.trim()));
  const origin = yield* checked(() => validateAgentOrigin(runtime.value.origin));
  const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
  const descriptor = yield* boundedHttp(client.metadata.descriptor());
  if (descriptor.environmentId !== environmentId)
    return yield* fail(
      "Server descriptor does not match the selected environment. No token was issued or transmitted.",
    );
  return {
    environmentId,
    runtime: { pid: runtime.value.pid, startedAt: runtime.value.startedAt },
    origin,
    descriptor,
    runtimeStatePath: paths.serverRuntimeStatePath,
    dbPath: paths.dbPath,
  };
});
type AgentTarget = Effect.Success<ReturnType<typeof resolveAgentTarget>>;

export const withAgentSession = <A, E, R>(
  auth: Pick<EnvironmentAuth.EnvironmentAuth["Service"], "issueSession" | "revokeSession">,
  operate: boolean | ReadonlyArray<AuthEnvironmentScope>,
  run: (token: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    auth
      .issueSession({
        ttl: Duration.minutes(2),
        label: "t3 agent cli",
        scopes:
          typeof operate === "boolean"
            ? operate
              ? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]
              : [AuthOrchestrationReadScope]
            : [...new Set([AuthOrchestrationReadScope, ...operate])],
      })
      .pipe(
        Effect.mapError(
          () => new AgentCliError({ message: "Could not issue a short-lived agent session." }),
        ),
      ),
    (issued) => run(issued.token),
    (issued) =>
      auth
        .revokeSession(issued.sessionId)
        .pipe(
          Effect.catch(() =>
            Effect.logWarning(
              "Agent session cleanup failed; the session expires after two minutes.",
            ),
          ),
        ),
  );

/** Existing environment-wide authorization and HTTP commands, without an offline engine. */
export const executeAgentRequest = Effect.fn("executeAgentRequest")(function* (
  target: AgentTarget,
  request: AgentRequest,
  auth: Pick<EnvironmentAuth.EnvironmentAuth["Service"], "issueSession" | "revokeSession">,
) {
  const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: target.origin });
  return yield* withAgentSession(
    auth,
    request.kind === "act" &&
      (request.action.command.type === "project.create" ||
        request.action.command.type === "project.update")
      ? requiredScopesForProjectMutation(request.action.command)
      : request.kind === "act",
    (token) =>
      Effect.gen(function* () {
        const headers = {
          authorization: `Bearer ${token}`,
          [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        } as const;
        if (request.kind === "otis-caller") {
          const refusal = "T3 could not vouch for this caller, so start a new turn in the thread.";
          const answer = yield* boundedHttp(
            client.orchestration.verifyOtisCaller({
              headers,
              payload: { thread: request.threadId, token: request.token },
            }),
          ).pipe(Effect.mapError(() => new AgentCliError({ message: refusal })));
          if (
            answer.threadId !== request.threadId ||
            answer.environmentId !== target.environmentId ||
            answer.runtime.pid !== target.runtime.pid ||
            answer.runtime.startedAt !== target.runtime.startedAt
          ) {
            return yield* fail(refusal);
          }
          return answer;
        }
        const readShell = Effect.fn("agent.readShell")(function* () {
          const response = yield* boundedHttp(
            client.orchestration.shellSnapshot({ headers, query: {} }),
          );
          if ("resumable" in response)
            return yield* fail("Expected a full orchestration snapshot.");
          return response;
        });
        const context = {
          environmentId: target.environmentId,
          runtime: target.runtime,
          origin: target.origin,
        };
        if (request.kind === "capabilities") {
          const shell = yield* readShell();
          const otisCaller = yield* boundedHttp(
            client.orchestration.otisCallerStatus({ headers }),
          ).pipe(Effect.option);
          const capabilities = target.descriptor.capabilities;
          const commands = AGENT_COMMAND_TYPES.filter((type) => {
            if (type === "thread.pin" || type === "thread.unpin")
              return capabilities.threadPinning === true;
            if (type === "thread.settle" || type === "thread.unsettle")
              return capabilities.threadSettlement === true;
            return true;
          });
          if (request.command !== undefined && !commands.some((type) => type === request.command))
            return yield* fail("Command is not advertised by this running server.");
          return {
            ...context,
            serverVersion: target.descriptor.serverVersion,
            snapshotSequence: shell.snapshotSequence,
            ...(Option.isNone(otisCaller) ? {} : { otisCaller: otisCaller.value }),
            commands,
            commandSchema: request.command
              ? yield* checked(() => agentCommandSchema(request.command!))
              : undefined,
            actionEnvelope: {
              environmentId: target.environmentId,
              runtime: target.runtime,
              command: "Use capabilities --command <type> for its existing JSON Schema.",
            },
            authentication: {
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              scopeBoundary: "environment-wide, not thread-bound",
              ttlSeconds: 120,
              cleanup: "session revoked on exit",
            },
            limits: {
              actionBytes: AGENT_ACTION_MAX_BYTES,
              outputBytes: AGENT_OUTPUT_MAX_BYTES,
              receiptMetadataBytes: AGENT_RECEIPT_METADATA_MAX_BYTES,
              turnLimit: 5,
            },
            restrictions: [
              "--confirm required for act",
              "Unique commandId for each distinct payload; never automatically retry an action",
              "New threads default to full-access mode and use the project's existing checkout",
              "No bootstrap, deletes, checkpoint rewinds, runtime mode changes, or session-wide approval",
              "Metadata updates change titles only",
              "Send preserves existing runtimeMode; steer/interrupt require the observed active turn ID",
              "Receipt confirms persisted acceptance, not provider execution or completion",
              "Local preflight identity checks are not atomic server-side concurrency guards",
              "No visible browser navigation or subscription-based wait",
            ],
          };
        }
        if (request.kind === "providers") {
          const providerSnapshot = yield* boundedHttp(
            client.providers.snapshot({
              headers,
              payload: request.instanceId === undefined ? {} : { instanceId: request.instanceId },
            }),
          );
          return compactAgentProviders(target, providerSnapshot);
        }
        const shell = yield* readShell();
        if (request.kind === "snapshot") {
          const threadId = request.threadId;
          const detail =
            threadId === undefined
              ? undefined
              : yield* boundedHttp(
                  client.orchestration.agentThreadSnapshot({ headers, query: { threadId } }).pipe(
                    Effect.filterOrFail(
                      (snapshot) =>
                        !("status" in snapshot) ||
                        (snapshot.threadId === threadId &&
                          snapshot.environmentId === target.environmentId &&
                          snapshot.runtime.pid === target.runtime.pid &&
                          snapshot.runtime.startedAt === target.runtime.startedAt),
                      () => new AgentCliError({ message: "Thread snapshot identity changed." }),
                    ),
                  ),
                );
          if (detail !== undefined && "status" in detail) return detail;
          return { ...context, ...compactAgentSnapshot(target, shell, detail, request.offset) };
        }
        const { action } = request;
        const loadThread = (id: ThreadId) =>
          boundedHttp(
            client.orchestration.threadBoundedSnapshot({
              headers,
              params: { threadId: id },
              query: {},
            }),
          );
        const command = action.command;
        const detail =
          "threadId" in command &&
          command.type !== "thread.create" &&
          command.type !== "thread.unarchive"
            ? yield* loadThread(command.threadId)
            : undefined;
        const actionShell =
          action.command.type === "thread.unarchive"
            ? {
                ...shell,
                archivedThreads: [
                  yield* boundedHttp(
                    client.orchestration.threadShell({
                      headers,
                      params: { threadId: action.command.threadId },
                    }),
                  ),
                ],
              }
            : shell;
        yield* checked(() =>
          validateAgentAction(action, target, actionShell, detail, target.descriptor.capabilities),
        );
        const runtimeNow = yield* readPersistedServerRuntimeState(target.runtimeStatePath).pipe(
          Effect.mapError(
            () =>
              new AgentCliError({ message: "Runtime state cannot be checked before dispatch." }),
          ),
        );
        if (Option.isNone(runtimeNow))
          return yield* fail("Server runtime disappeared before dispatch.");
        yield* checked(() =>
          validateAgentIdentity(action, {
            environmentId: target.environmentId,
            runtime: runtimeNow.value,
          }),
        );
        const descriptorNow = yield* boundedHttp(client.metadata.descriptor());
        if (descriptorNow.environmentId !== action.environmentId)
          return yield* fail("Server identity changed before dispatch.");
        const commandTarget = {
          ...("threadId" in command ? { threadId: command.threadId } : {}),
          ...("projectId" in command ? { projectId: command.projectId } : {}),
          ...("messageId" in command ? { messageId: command.messageId } : {}),
          ...("runId" in command ? { runId: command.runId } : {}),
          ...("requestId" in command ? { requestId: command.requestId } : {}),
        };
        const receiptMetadata = {
          ...context,
          commandId: command.commandId,
          commandType: command.type,
          target: commandTarget,
        };
        yield* checked(() => validateAgentReceiptMetadata(receiptMetadata));
        const receipt = yield* Effect.result(
          Effect.gen(function* () {
            switch (command.type) {
              case "project.create":
                yield* client.projects.mutate({ headers, payload: command });
                return { sequence: null };
              case "project.update":
                yield* client.projects.mutate({ headers, payload: command });
                return { sequence: null };
              case "project.delete":
                yield* client.projects.mutate({ headers, payload: command });
                return { sequence: null };
              default:
                // The client distributes command variants across overloads; schema decoding owns validation.
                return yield* client.orchestration.dispatch({
                  headers,
                  payload: command,
                  responseMode: "decoded-only",
                } as Parameters<typeof client.orchestration.dispatch>[0] & {
                  readonly responseMode: "decoded-only";
                });
            }
          }).pipe(Effect.timeout(Duration.seconds(10))),
        );
        if (receipt._tag === "Failure" && isDispatchRejection(receipt.failure))
          return {
            ...receiptMetadata,
            status: "rejected",
            rejection: { code: receipt.failure.code, traceId: receipt.failure.traceId },
            message:
              "The server rejected the request before orchestration dispatch. No action was retried.",
          };
        if (receipt._tag === "Failure")
          return {
            ...receiptMetadata,
            status: "unknown",
            message:
              "Dispatch did not return a receipt. It may have been accepted. Inspect the target before any further action; this CLI did not retry.",
          };
        const readback = yield* Effect.result(
          Effect.gen(function* () {
            const nextShell = yield* readShell();
            const nextDetail =
              "threadId" in command ? yield* loadThread(command.threadId) : undefined;
            return compactAgentSnapshot(target, nextShell, nextDetail);
          }),
        );
        return {
          ...receiptMetadata,
          status: "accepted",
          sequence: "sequence" in receipt.success ? receipt.success.sequence : null,
          providerCompletion: "not-confirmed",
          projectionObserved:
            readback._tag === "Success" &&
            receipt.success.sequence !== null &&
            readback.success.snapshotSequence >= receipt.success.sequence,
          readback: readback._tag === "Success" ? readback.success : undefined,
          readbackError:
            readback._tag === "Failure"
              ? "Receipt accepted; subsequent readback failed."
              : undefined,
        };
      }),
  );
});

export const readAgentActionFile = Effect.fn("readAgentActionFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(filePath, { flag: "r" });
      const info = yield* file.stat;
      if (info.type !== "File" || info.size > BigInt(AGENT_ACTION_MAX_BYTES))
        return yield* fail("Action must be a regular file no larger than 256 KiB.");
      const bytes = new Uint8Array(AGENT_ACTION_MAX_BYTES + 1);
      let length = 0;
      while (length < bytes.byteLength) {
        const size = Number(yield* file.read(bytes.subarray(length)));
        if (size === 0) break;
        length += size;
      }
      if (length === 0) return yield* fail("Action file is empty.");
      if (length > AGENT_ACTION_MAX_BYTES) return yield* fail("Action file exceeds 256 KiB.");
      return yield* checked(() =>
        decodeAgentAction(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
        ),
      );
    }),
  ).pipe(
    Effect.mapError((error) =>
      isAgentCliError(error) ? error : new AgentCliError({ message: "Cannot read action file." }),
    ),
  );
});

const printOutput = Effect.fn("printAgentOutput")(function* (output: unknown) {
  const json = yield* checked(() => encodeAgentOutput(output));
  yield* Console.log(json);
});

const readAgentRequestFromStdin = Effect.tryPromise({
  try: async () => {
    const chunks: Array<Uint8Array> = [];
    let byteLength = 0;
    for await (const chunk of NodeProcess.stdin) {
      const bytes = Buffer.from(chunk);
      byteLength += bytes.byteLength;
      if (byteLength > AGENT_REQUEST_MAX_BYTES)
        throw new AgentCliError({ message: "Request exceeds 256 KiB." });
      chunks.push(bytes);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  },
  catch: (error) =>
    isAgentCliError(error)
      ? error
      : new AgentCliError({ message: "Cannot read one JSON request from stdin." }),
}).pipe(Effect.flatMap((json) => checked(() => decodeAgentRequest(json))));

const runAgent = Effect.fn("runAgent")(
  function* (baseDir: string, request: AgentRequest) {
    yield* checked(() => validateAgentRequest(request));
    const logLevel = yield* GlobalFlag.LogLevel;
    const target = yield* resolveAgentTarget(baseDir);
    // Resolve the existing auth store only after checking the unauthenticated descriptor.
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, logLevel);
    const path = yield* Path.Path;
    if (
      path.normalize(config.dbPath) !== path.normalize(target.dbPath) ||
      path.normalize(config.serverRuntimeStatePath) !== path.normalize(target.runtimeStatePath)
    )
      return yield* fail(
        "Resolved auth storage differs from the selected runtime. No session was issued.",
      );
    const result = yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      return yield* executeAgentRequest(target, request, auth);
    }).pipe(
      Effect.provide(EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config)))),
    );
    yield* printOutput(result);
  },
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
);

const baseDirFlag = Flag.String("base-dir").pipe(
  Flag.withDescription("Required absolute T3 data directory for the running local environment."),
);
const threadFlag = Flag.String("thread").pipe(Flag.withSchema(ThreadId), Flag.optional);
const instanceFlag = Flag.String("instance").pipe(
  Flag.withSchema(ProviderInstanceId),
  Flag.optional,
);
const capabilitiesCommand = Command.make("capabilities", {
  baseDir: baseDirFlag,
  command: Flag.Literals("command", AGENT_COMMAND_TYPES).pipe(Flag.optional),
}).pipe(
  Command.withDescription("Show live semantic actions and optional existing command JSON Schema."),
  Command.withHandler((flags) =>
    runAgent(flags.baseDir, {
      kind: "capabilities",
      ...Option.match(flags.command, { onNone: () => ({}), onSome: (command) => ({ command }) }),
    }).pipe(handleAgentCliFailure),
  ),
);
const snapshotCommand = Command.make("snapshot", {
  baseDir: baseDirFlag,
  thread: threadFlag,
  turnLimit: Flag.Int("turn-limit").pipe(
    Flag.withSchema(AGENT_TURN_LIMIT_SCHEMA),
    Flag.withDefault(3),
  ),
  beforeCursor: Flag.String("before-cursor").pipe(Flag.optional),
  offset: Flag.Int("offset").pipe(
    Flag.withSchema(AGENT_OFFSET_SCHEMA),
    Flag.withDefault(0),
    Flag.withDescription(
      "Project/thread list offset, 25 entries per list; use listPage.nextOffset.",
    ),
  ),
}).pipe(
  Command.withDescription(
    "Read bounded projects/tasks, or one task's messages, activity and request IDs.",
  ),
  Command.withHandler((flags) => {
    return runAgent(flags.baseDir, {
      kind: "snapshot",
      turnLimit: flags.turnLimit,
      offset: flags.offset,
      ...Option.match(flags.thread, { onNone: () => ({}), onSome: (threadId) => ({ threadId }) }),
      ...Option.match(flags.beforeCursor, {
        onNone: () => ({}),
        onSome: (beforeCursor) => ({ beforeCursor }),
      }),
    }).pipe(handleAgentCliFailure);
  }),
);
const providersCommand = Command.make("providers", {
  baseDir: baseDirFlag,
  instance: instanceFlag,
}).pipe(
  Command.withDescription("Show bounded status for configured provider instances without probing."),
  Command.withHandler((flags) =>
    runAgent(flags.baseDir, {
      kind: "providers",
      ...Option.match(flags.instance, {
        onNone: () => ({}),
        onSome: (instanceId) => ({ instanceId }),
      }),
    }).pipe(handleAgentCliFailure),
  ),
);
const actCommand = Command.make("act", {
  baseDir: baseDirFlag,
  file: Flag.String("file"),
  confirm: Flag.Boolean("confirm"),
}).pipe(
  Command.withDescription(
    "Dispatch one confirmed typed action, then read back its target. Never retries.",
  ),
  Command.withHandler(
    Effect.fn(function* (flags) {
      yield* checked(() => assertAgentActionConfirmed(flags.confirm));
      const action = yield* readAgentActionFile(flags.file);
      yield* runAgent(flags.baseDir, { kind: "act", action });
    }, handleAgentCliFailure),
  ),
);
const requestCommand = Command.make("request", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Read one bounded JSON request from stdin and return one JSON result."),
  Command.withHandler(
    Effect.fn(function* (flags) {
      const request = yield* readAgentRequestFromStdin;
      yield* runAgent(flags.baseDir, request);
    }, handleAgentCliFailure),
  ),
);

export const agentCommand = Command.make("agent").pipe(
  Command.withDescription(
    "Inspect and control a running T3 environment through its authenticated semantic API.",
  ),
  Command.withSubcommands([
    capabilitiesCommand,
    snapshotCommand,
    providersCommand,
    actCommand,
    requestCommand,
  ]),
);
