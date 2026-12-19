import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  IsoDateTime,
  MessageId,
  MilestoneId,
  NOTIFICATIONS_PENDING_ROUTE,
  NOTIFICATIONS_RESPOND_ROUTE,
  NOTIFICATIONS_STREAM_ROUTE,
  NodeId,
  NotificationPendingResponse,
  NotificationRespondResponse,
  NotificationStreamEvent,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type AuthEnvironmentScope,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, type HttpServerRequest } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as NotificationsHttp from "./http.ts";

const decodeStreamEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(NotificationStreamEvent)),
);
const decodePending = Schema.decodeUnknownSync(Schema.toCodecJson(NotificationPendingResponse));
const decodeRespond = Schema.decodeUnknownSync(Schema.toCodecJson(NotificationRespondResponse));

const ENV_ID = EnvironmentId.make("env:pc");
const PROJECT_ID = ProjectId.make("project:otis");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const NOW_ISO = IsoDateTime.make("2026-12-19T10:00:00.000Z");
const NOW_UTC = DateTime.makeUnsafe(NOW_ISO);

function makeShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: `Thread ${id}`,
    providerInstanceId: INSTANCE_ID,
    modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: RunId.make(`run:${id}`),
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: {
      id: MessageId.make(`msg:vis:${id}`),
      role: "assistant",
      text: "Done with the build.",
      updatedAt: NOW_UTC,
    },
    latestUserMessageAt: NOW_UTC,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: NOW_UTC,
    updatedAt: NOW_UTC,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

interface ThreadFixture {
  readonly shell: OrchestrationV2ThreadShell;
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runs?: ReadonlyArray<{ readonly status: string }>;
  readonly guestShare?: {
    readonly id: GuestShareId;
    readonly guestName: string | null;
    readonly messages: ReadonlyArray<{
      readonly id: GuestMessageId;
      readonly text: string;
      readonly status: "pending" | "sent" | "dismissed";
      readonly submittedAt: IsoDateTime;
    }>;
  } | null;
}

interface HarnessOptions {
  readonly fixtures: ReadonlyArray<ThreadFixture>;
  readonly sessionsByHeader?: ReadonlyMap<
    string,
    {
      readonly sessionId: AuthSessionId;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    }
  >;
  readonly invalidations?: ReadonlyMap<AuthSessionId, Deferred.Deferred<void>>;
}

function makeHarness(options: HarnessOptions) {
  return Effect.gen(function* () {
    const fixtureById = new Map(options.fixtures.map((fixture) => [fixture.shell.id, fixture]));
    const dispatched: OrchestrationV2ServerCommand[] = [];
    let sequence = 10;

    const sessionsByHeader =
      options.sessionsByHeader ??
      new Map([
        [
          "Bearer valid-token",
          {
            sessionId: AuthSessionId.make("session:bearer"),
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          },
        ],
        [
          "cookie:t3_session_pc=valid-cookie",
          {
            sessionId: AuthSessionId.make("session:cookie"),
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          },
        ],
        [
          "Bearer read-only",
          {
            sessionId: AuthSessionId.make("session:readonly"),
            scopes: [AuthOrchestrationReadScope],
          },
        ],
      ]);

    const authLayer = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
      authenticateHttpRequest: (request: HttpServerRequest.HttpServerRequest) => {
        const authHeader = request.headers.authorization;
        const cookieHeader = request.headers.cookie;
        const match =
          (authHeader ? sessionsByHeader.get(authHeader) : undefined) ??
          (cookieHeader ? sessionsByHeader.get(`cookie:${cookieHeader}`) : undefined);
        if (!match) {
          return Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({}));
        }
        return Effect.succeed({
          sessionId: match.sessionId,
          subject: "user",
          method: authHeader ? "bearer-access-token" : "browser-session-cookie",
          scopes: match.scopes,
        });
      },
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

    const sessionStoreLayer = Layer.succeed(SessionStore.SessionStore, {
      awaitInvalidation: (sessionId: AuthSessionId) => {
        const gate = options.invalidations?.get(sessionId);
        return gate ? Deferred.await(gate) : Effect.never;
      },
    } as unknown as SessionStore.SessionStore["Service"]);

    const envIdentityLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(ENV_ID),
    } as unknown as ServerEnvironment.ServerEnvironmentIdentity["Service"]);

    const threadsLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
      getShellSnapshot: () =>
        Effect.succeed({
          snapshotSequence: sequence,
          threads: options.fixtures.map((fixture) => fixture.shell),
          projects: [],
        }),
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(fixtureById.get(threadId)?.shell ?? null),
      getThreadRecords: (threadId: ThreadId) => {
        const fixture = fixtureById.get(threadId);
        if (!fixture) {
          return Effect.fail(
            new ThreadManagement.ThreadManagementThreadNotFoundError({
              projectId: PROJECT_ID,
              threadId,
            }),
          );
        }
        return Effect.succeed({
          thread: {
            ...fixture.shell,
            guestShare: fixture.guestShare ?? null,
          },
          runtimeRequests: fixture.runtimeRequests ?? [],
          turnItems: fixture.turnItems ?? [],
          runs: fixture.runs ?? [],
        });
      },
      dispatch: (command: OrchestrationV2ServerCommand) => {
        dispatched.push(command);
        sequence += 1;
        return Effect.succeed({ sequence });
      },
    } as unknown as ThreadManagement.ThreadManagementService["Service"]);

    const hub = yield* MilestoneHub.MilestoneHub;
    const appLayer = NotificationsHttp.layer.pipe(
      Layer.provideMerge(Layer.succeed(MilestoneHub.MilestoneHub, hub)),
      Layer.provideMerge(authLayer),
      Layer.provideMerge(sessionStoreLayer),
      Layer.provideMerge(envIdentityLayer),
      Layer.provideMerge(threadsLayer),
      Layer.provideMerge(
        Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layer),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));

    return { handler, hub, dispatched };
  });
}

async function readSseStream(response: Response) {
  const reader = response.body?.getReader();
  assert.isDefined(reader);
  const decoder = new TextDecoder();
  let buffer = "";
  const buffered: NotificationStreamEvent[] = [];

  const nextEvent = async (): Promise<NotificationStreamEvent | null> => {
    if (buffered.length > 0) return buffered.shift()!;
    for (;;) {
      const { value, done } = await reader!.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        buffered.push(decodeStreamEvent(line.slice("data: ".length)));
      }
      if (buffered.length > 0) return buffered.shift()!;
      if (done) return null;
    }
  };

  return {
    readCount: async (count: number) => {
      const out: NotificationStreamEvent[] = [];
      while (out.length < count) {
        const event = await nextEvent();
        if (event === null) break;
        out.push(event);
      }
      return out;
    },
    readToEnd: async () => {
      const out: NotificationStreamEvent[] = [];
      for (;;) {
        const event = await nextEvent();
        if (event === null) break;
        out.push(event);
      }
      return out;
    },
    close: () => reader!.cancel(),
  };
}

it.live(
  "streams enriched alerts, resolved events, suppresses quiet completions, and revokes on session invalidation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const approveReqId = RuntimeRequestId.make("req:approve-1");
        const inputReqId = RuntimeRequestId.make("req:input-1");
        const approveThreadId = ThreadId.make("thread:approve");
        const inputThreadId = ThreadId.make("thread:input");
        const quietThreadId = ThreadId.make("thread:quiet");
        const failThreadId = ThreadId.make("thread:fail");
        const waitingThreadId = ThreadId.make("thread:waiting");

        const revokeGate = yield* Deferred.make<void>();
        const bearerSessionId = AuthSessionId.make("session:bearer");

        const { handler, hub } = yield* makeHarness({
          invalidations: new Map([[bearerSessionId, revokeGate]]),
          fixtures: [
            {
              shell: makeShell("thread:approve", {
                title: "Deploy production",
                pendingRuntimeRequest: {
                  id: approveReqId,
                  kind: "command",
                  createdAt: NOW_UTC,
                  text: "Fallback text",
                },
              }),
              runtimeRequests: [
                {
                  id: approveReqId,
                  nodeId: NodeId.make("node:1"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:1"),
                    supportsFeedback: true,
                  },
                  createdAt: NOW_UTC,
                  resolvedAt: null,
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("item:approve"),
                  threadId: approveThreadId,
                  runId: RunId.make("run:approve"),
                  nodeId: NodeId.make("node:1"),
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: null,
                  status: "pending",
                  startedAt: NOW_UTC,
                  completedAt: null,
                  updatedAt: NOW_UTC,
                  type: "approval_request",
                  requestId: approveReqId,
                  requestKind: "command",
                  prompt: "Run deploy.ps1",
                  reason: "Modifies production services",
                  options: [
                    { decision: "accept", label: "Approve" },
                    { decision: "decline", label: "Decline" },
                  ],
                },
              ],
            },
            {
              shell: makeShell("thread:input", {
                title: "Pick target branch",
                pendingRuntimeRequest: {
                  id: inputReqId,
                  kind: "user_input",
                  createdAt: NOW_UTC,
                },
              }),
              runtimeRequests: [
                {
                  id: inputReqId,
                  nodeId: NodeId.make("node:2"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: NOW_UTC,
                  resolvedAt: null,
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("item:input"),
                  threadId: inputThreadId,
                  runId: RunId.make("run:input"),
                  nodeId: NodeId.make("node:2"),
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: null,
                  status: "pending",
                  startedAt: NOW_UTC,
                  completedAt: null,
                  updatedAt: NOW_UTC,
                  type: "user_input_request",
                  requestId: inputReqId,
                  responseMode: "message",
                  questions: [
                    {
                      id: "branch",
                      header: "Branch",
                      question: "Which branch should I deploy?",
                      options: [
                        { label: "main", description: "Production branch", value: "main" },
                        { label: "staging", description: "Staging branch", value: "staging" },
                      ],
                      allowCustomAnswer: true,
                    },
                  ],
                },
              ],
            },
            {
              shell: makeShell("thread:quiet", {
                title: "Quiet check",
                latestRunQuiet: true,
              }),
            },
            {
              shell: makeShell("thread:fail", {
                title: "Broken build",
                status: "failed",
                lastError: "Exit code 1 in vitest",
              }),
            },
            {
              shell: makeShell("thread:waiting", {
                title: "Follow up",
                waitingQuestion: {
                  id: MessageId.make("msg:wait-1"),
                  text: "Should I push the tag too?",
                },
              }),
            },
          ],
        });

        // Auth gating: unauthenticated returns 401
        const unauth = yield* Effect.promise(() =>
          handler(new Request(`http://localhost${NOTIFICATIONS_STREAM_ROUTE}`)),
        );
        assert.strictEqual(unauth.status, 401);

        // Open authenticated SSE stream with Bearer token
        const streamRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_STREAM_ROUTE}?includeSubagents=0`, {
              headers: { authorization: "Bearer valid-token" },
            }),
          ),
        );
        assert.strictEqual(streamRes.status, 200);
        assert.strictEqual(streamRes.headers.get("content-type"), "text/event-stream");

        const streamReader = yield* Effect.promise(() => readSseStream(streamRes));
        yield* Effect.addFinalizer(() => Effect.promise(() => streamReader.close()));

        // Wait for the initial connected event before publishing live milestones.
        const initial = yield* Effect.promise(() => streamReader.readCount(1));
        assert.strictEqual(initial[0]?.type, "connected");

        // Publish milestones across approval, user_input, resolved, quiet completion (suppressed),
        // waitingQuestion completion (emitted as input alert), and failure.
        yield* hub.publish({
          id: MilestoneId.make("m:1"),
          type: "thread.needs_input",
          occurredAt: NOW_ISO,
          projectId: PROJECT_ID,
          threadId: approveThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          requestId: approveReqId,
          kind: "approval",
        });
        yield* hub.publish({
          id: MilestoneId.make("m:2"),
          type: "thread.needs_input",
          occurredAt: NOW_ISO,
          projectId: PROJECT_ID,
          threadId: inputThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          requestId: inputReqId,
          kind: "user_input",
        });
        yield* hub.publish({
          id: MilestoneId.make("m:3"),
          type: "thread.input_resolved",
          occurredAt: NOW_ISO,
          projectId: PROJECT_ID,
          threadId: approveThreadId,
          parentThreadId: null,
          actor: { type: "user" },
          isSubagentChild: false,
          requestId: approveReqId,
          kind: "approval",
          resolution: "resolved",
        });
        yield* hub.publish({
          id: MilestoneId.make("m:4"),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId: PROJECT_ID,
          threadId: quietThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          runId: RunId.make("run:quiet"),
          outcome: "completed",
        });
        yield* hub.publish({
          id: MilestoneId.make("m:5"),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId: PROJECT_ID,
          threadId: waitingThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          runId: RunId.make("run:waiting"),
          outcome: "completed",
        });
        yield* hub.publish({
          id: MilestoneId.make("m:6"),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId: PROJECT_ID,
          threadId: failThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          runId: RunId.make("run:fail"),
          outcome: "failed",
        });

        // Read all 5 live events (4 alerts + 1 resolved; quiet completion is suppressed).
        const liveEvents = yield* Effect.promise(() => streamReader.readCount(5));
        // Invalidate the session and confirm the SSE stream closes immediately.
        yield* Deferred.succeed(revokeGate, undefined);
        const tail = yield* Effect.promise(() => streamReader.readToEnd());
        assert.strictEqual(tail.length, 0);

        const events = [...initial, ...liveEvents];
        assert.strictEqual(events[0]?.type, "connected");

        const alerts = events.filter(
          (event): event is Extract<NotificationStreamEvent, { readonly type: "alert" }> =>
            event.type === "alert",
        );
        const resolved = events.filter(
          (event): event is Extract<NotificationStreamEvent, { readonly type: "resolved" }> =>
            event.type === "resolved",
        );

        assert.strictEqual(alerts.length, 4);
        assert.strictEqual(alerts[0]?.category, "approval");
        assert.strictEqual(alerts[0]?.text, "Run deploy.ps1\nModifies production services");
        assert.strictEqual(alerts[0]?.supportsFeedback, true);
        assert.strictEqual(alerts[0]?.options.length, 2);

        assert.strictEqual(alerts[1]?.category, "input");
        assert.strictEqual(alerts[1]?.text, "Which branch should I deploy?");
        assert.deepStrictEqual(alerts[1]?.questionIds, ["branch"]);
        assert.strictEqual(alerts[1]?.responseMode, "message");
        assert.strictEqual(alerts[1]?.allowCustomAnswer, true);

        assert.strictEqual(alerts[2]?.category, "input");
        assert.strictEqual(alerts[2]?.isWaitingQuestion, true);
        assert.strictEqual(alerts[2]?.text, "Should I push the tag too?");

        assert.strictEqual(alerts[3]?.category, "failure");
        assert.strictEqual(alerts[3]?.text, "Exit code 1 in vitest");

        // Quiet completion must not appear.
        assert.isFalse(alerts.some((alert) => alert.threadId === quietThreadId));

        assert.strictEqual(resolved.length, 1);
        assert.strictEqual(resolved[0]?.requestId, approveReqId);
        assert.strictEqual(resolved[0]?.resolution, "resolved");
      }),
    ).pipe(Effect.provide(MilestoneHub.layer)),
);

it.live(
  "returns pending snapshot (cookie auth) and handles approve, decline, reply, message with createdBy user and auth scopes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const approveReqId = RuntimeRequestId.make("req:p-approve");
        const singleInputReqId = RuntimeRequestId.make("req:p-input");
        const multiInputReqId = RuntimeRequestId.make("req:p-multi");
        const approveThreadId = ThreadId.make("thread:p-approve");
        const singleInputThreadId = ThreadId.make("thread:p-input");
        const multiInputThreadId = ThreadId.make("thread:p-multi");
        const waitingThreadId = ThreadId.make("thread:p-waiting");

        const { handler, dispatched } = yield* makeHarness({
          fixtures: [
            {
              shell: makeShell("thread:p-approve", {
                title: "Approval thread",
                pendingRuntimeRequest: {
                  id: approveReqId,
                  kind: "command",
                  createdAt: NOW_UTC,
                  text: "Restart service?",
                },
              }),
              runtimeRequests: [
                {
                  id: approveReqId,
                  nodeId: NodeId.make("node:a"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:a"),
                    supportsFeedback: true,
                  },
                  createdAt: NOW_UTC,
                  resolvedAt: null,
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("item:a"),
                  threadId: approveThreadId,
                  runId: RunId.make("run:a"),
                  nodeId: NodeId.make("node:a"),
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: null,
                  status: "pending",
                  startedAt: NOW_UTC,
                  completedAt: null,
                  updatedAt: NOW_UTC,
                  type: "approval_request",
                  requestId: approveReqId,
                  requestKind: "command",
                  prompt: "Restart service?",
                },
              ],
            },
            {
              shell: makeShell("thread:p-input", {
                title: "Single question thread",
                pendingRuntimeRequest: {
                  id: singleInputReqId,
                  kind: "user_input",
                  createdAt: NOW_UTC,
                },
              }),
              runtimeRequests: [
                {
                  id: singleInputReqId,
                  nodeId: NodeId.make("node:b"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: NOW_UTC,
                  resolvedAt: null,
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("item:b"),
                  threadId: singleInputThreadId,
                  runId: RunId.make("run:b"),
                  nodeId: NodeId.make("node:b"),
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: null,
                  status: "pending",
                  startedAt: NOW_UTC,
                  completedAt: null,
                  updatedAt: NOW_UTC,
                  type: "user_input_request",
                  requestId: singleInputReqId,
                  responseMode: "message",
                  questions: [
                    {
                      id: "env",
                      header: "Env",
                      question: "Target environment?",
                      options: [],
                    },
                  ],
                },
              ],
            },
            {
              shell: makeShell("thread:p-multi", {
                title: "Multi question thread",
                pendingRuntimeRequest: {
                  id: multiInputReqId,
                  kind: "user_input",
                  createdAt: NOW_UTC,
                },
              }),
              runtimeRequests: [
                {
                  id: multiInputReqId,
                  nodeId: NodeId.make("node:c"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: NOW_UTC,
                  resolvedAt: null,
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("item:c"),
                  threadId: multiInputThreadId,
                  runId: RunId.make("run:c"),
                  nodeId: NodeId.make("node:c"),
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: null,
                  status: "pending",
                  startedAt: NOW_UTC,
                  completedAt: null,
                  updatedAt: NOW_UTC,
                  type: "user_input_request",
                  requestId: multiInputReqId,
                  responseMode: "message",
                  questions: [
                    { id: "q1", header: "Q1", question: "First?", options: [] },
                    { id: "q2", header: "Q2", question: "Second?", options: [] },
                  ],
                },
              ],
            },
            {
              shell: makeShell("thread:p-waiting", {
                title: "Waiting question + guest",
                waitingQuestion: {
                  id: MessageId.make("msg:w"),
                  text: "Ready to ship?",
                },
                pendingGuestMessageCount: 1,
              }),
              guestShare: {
                id: GuestShareId.make("share:1"),
                guestName: "Sam",
                messages: [
                  {
                    id: GuestMessageId.make("guest-msg:1"),
                    text: "Can you check this diff?",
                    status: "pending",
                    submittedAt: NOW_ISO,
                  },
                ],
              },
            },
          ],
        });

        // Pending snapshot works with Tailscale cookie auth!
        const pendingRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_PENDING_ROUTE}`, {
              headers: { cookie: "t3_session_pc=valid-cookie" },
            }),
          ),
        );
        assert.strictEqual(pendingRes.status, 200);
        const pendingJson = decodePending(yield* Effect.promise(() => pendingRes.json()));
        assert.strictEqual(pendingJson.environmentId, ENV_ID);
        assert.isTrue(pendingJson.cursor.length > 0);
        assert.strictEqual(pendingJson.alerts.length, 5);
        assert.isTrue(pendingJson.alerts.some((a) => a.category === "approval"));
        assert.isTrue(
          pendingJson.alerts.some((a) => a.category === "input" && a.isWaitingQuestion),
        );
        assert.isTrue(
          pendingJson.alerts.some((a) => a.category === "guest" && a.text.includes("Sam")),
        );

        // Read-only scope is rejected with 403 on POST /respond
        const forbidden = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer read-only",
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: approveThreadId, action: "approve" }),
            }),
          ),
        );
        assert.strictEqual(forbidden.status, 403);

        // Approve dispatches runtime-request.respond with createdBy: "user"
        const approveRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer valid-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: approveThreadId,
                requestId: approveReqId,
                action: "approve",
              }),
            }),
          ),
        );
        assert.strictEqual(approveRes.status, 200);
        const approveBody = decodeRespond(yield* Effect.promise(() => approveRes.json()));
        assert.strictEqual(approveBody.requestId, approveReqId);

        // Decline with feedback stamps feedback and createdBy: "user"
        const declineRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                cookie: "t3_session_pc=valid-cookie",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: approveThreadId,
                requestId: approveReqId,
                action: "decline",
                text: "Wait until after standup",
              }),
            }),
          ),
        );
        assert.strictEqual(declineRes.status, 200);

        // Reply on single-question user_input auto-resolves questionId
        const replyRes = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer valid-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: singleInputThreadId,
                requestId: singleInputReqId,
                action: "reply",
                text: "staging",
              }),
            }),
          ),
        );
        assert.strictEqual(replyRes.status, 200);

        // Multi-question user_input without questionId is rejected with 400
        const multiReject = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer valid-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: multiInputThreadId,
                requestId: multiInputReqId,
                action: "reply",
                text: "yes",
              }),
            }),
          ),
        );
        assert.strictEqual(multiReject.status, 400);

        // Approve on user_input is rejected with 400
        const wrongAction = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer valid-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: singleInputThreadId,
                requestId: singleInputReqId,
                action: "approve",
              }),
            }),
          ),
        );
        assert.strictEqual(wrongAction.status, 400);

        // Reply on waitingQuestion thread (no requestId) dispatches message.dispatch with createdBy: "user"
        const waitingReply = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer valid-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: waitingThreadId,
                action: "reply",
                text: "Yes, ship it!",
              }),
            }),
          ),
        );
        assert.strictEqual(waitingReply.status, 200);
        const waitingBody = decodeRespond(yield* Effect.promise(() => waitingReply.json()));
        assert.isDefined(waitingBody.messageId);

        // Direct message action dispatches message.dispatch with createdBy: "user"
        const directMsg = yield* Effect.promise(() =>
          handler(
            new Request(`http://localhost${NOTIFICATIONS_RESPOND_ROUTE}`, {
              method: "POST",
              headers: {
                authorization: "Bearer valid-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: approveThreadId,
                action: "message",
                text: "Check logs first",
              }),
            }),
          ),
        );
        assert.strictEqual(directMsg.status, 200);

        assert.strictEqual(dispatched.length, 5);
        assert.deepStrictEqual(
          dispatched.map((cmd) => ({
            type: cmd.type,
            createdBy: "createdBy" in cmd ? cmd.createdBy : undefined,
          })),
          [
            { type: "runtime-request.respond", createdBy: "user" },
            { type: "runtime-request.respond", createdBy: "user" },
            { type: "runtime-request.respond", createdBy: "user" },
            { type: "message.dispatch", createdBy: "user" },
            { type: "message.dispatch", createdBy: "user" },
          ],
        );
        const secondCmd = dispatched[1];
        if (secondCmd?.type === "runtime-request.respond") {
          assert.strictEqual(secondCmd.decision, "decline");
          assert.strictEqual(secondCmd.feedback, "Wait until after standup");
        }
        const thirdCmd = dispatched[2];
        if (thirdCmd?.type === "runtime-request.respond") {
          assert.deepStrictEqual(thirdCmd.answers, { env: "staging" });
        }
      }),
    ).pipe(Effect.provide(MilestoneHub.layer)),
);
