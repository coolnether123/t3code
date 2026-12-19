import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  IsoDateTime,
  MessageId,
  NOTIFICATIONS_PENDING_ROUTE,
  NOTIFICATIONS_RESPOND_ROUTE,
  NOTIFICATIONS_STREAM_ROUTE,
  NotificationPendingResponse,
  NotificationRespondRequest,
  NotificationRespondResponse,
  NotificationStreamEvent,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type MilestoneEvent,
  type NotificationAlert,
  type NotificationAlertOption,
  type NotificationAlertResponseMode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as ByteSize from "effect/ByteSize";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

const NO_STORE = { "cache-control": "no-store" };
const MAX_RESPOND_BODY_BYTES = 64 * 1024;
const MAX_ALERT_TEXT_CHARS = 1_000;

const encodeStreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(NotificationStreamEvent)),
);
const encodePendingResponse = Schema.encodeEffect(Schema.toCodecJson(NotificationPendingResponse));
const encodeRespondResponse = Schema.encodeEffect(Schema.toCodecJson(NotificationRespondResponse));
const decodeRespondRequest = Schema.decodeUnknownEffect(NotificationRespondRequest);

const refusal = (status: number, error: string, message?: string) =>
  HttpServerResponse.jsonUnsafe(message === undefined ? { error } : { error, message }, {
    status,
    headers: NO_STORE,
  });

const newCommandId = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(`cmd:notify:${yield* random.uuidV4()}`);
});
const newMessageId = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return MessageId.make(`msg:notify:${yield* random.uuidV4()}`);
});

function clampText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_ALERT_TEXT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_ALERT_TEXT_CHARS - 1).trimEnd()}…`;
}

function isApprovalRequestKind(kind: OrchestrationV2RuntimeRequest["kind"]): boolean {
  return (
    kind === "command" || kind === "file-read" || kind === "file-change" || kind === "permission"
  );
}

function isUserInputRequestKind(kind: OrchestrationV2RuntimeRequest["kind"]): boolean {
  return kind === "user_input" || kind === "mcp-elicitation";
}

function shouldSuppressCompletion(shell: OrchestrationV2ThreadShell): boolean {
  return (
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    shell.latestRunStopRequested === true ||
    shell.latestRunQuiet === true ||
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
    monitorHoldsWakeCompletion(shell)
  );
}

function responseModeOf(
  request: OrchestrationV2RuntimeRequest | undefined,
  turnItem: OrchestrationV2TurnItem | undefined,
): NotificationAlertResponseMode | null {
  if (turnItem?.type === "user_input_request" && turnItem.responseMode === "message") {
    return "message";
  }
  if (request === undefined) return null;
  return request.responseCapability.type;
}

function findRequestTurnItem(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  requestId: RuntimeRequestId,
): OrchestrationV2TurnItem | undefined {
  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!;
    if (
      (item.type === "approval_request" || item.type === "user_input_request") &&
      item.requestId === requestId
    ) {
      return item;
    }
  }
  return undefined;
}

function buildRuntimeRequestAlert(input: {
  readonly environmentId: EnvironmentId;
  readonly shell: OrchestrationV2ThreadShell;
  readonly requestId: RuntimeRequestId;
  readonly request: OrchestrationV2RuntimeRequest | undefined;
  readonly turnItem: OrchestrationV2TurnItem | undefined;
  readonly fallbackKind: "approval" | "user_input";
  readonly occurredAt: string;
}): NotificationAlert {
  const { environmentId, shell, requestId, request, turnItem, fallbackKind, occurredAt } = input;
  const requestKind =
    request?.kind ??
    (shell.pendingRuntimeRequest?.id === requestId ? shell.pendingRuntimeRequest.kind : null) ??
    (fallbackKind === "approval" ? "command" : "user_input");
  const category = isApprovalRequestKind(requestKind) ? "approval" : "input";
  const supportsFeedback =
    request?.responseCapability.type === "live" &&
    request.responseCapability.supportsFeedback === true;
  const userOnly =
    shell.pendingRuntimeRequest?.id === requestId && shell.pendingRuntimeRequest.userOnly === true;

  let text = "";
  let questionIds: string[] = [];
  let options: NotificationAlertOption[] = [];
  let allowCustomAnswer = category === "approval" ? supportsFeedback : true;

  if (turnItem?.type === "approval_request") {
    text = [turnItem.prompt, turnItem.reason].filter(Boolean).join("\n");
    options = (turnItem.options ?? []).map((option) => ({
      label: option.label,
      decision: option.decision,
    }));
  } else if (turnItem?.type === "user_input_request") {
    text = turnItem.questions.map((question) => question.question).join("\n");
    questionIds = turnItem.questions.map((question) => question.id);
    options = turnItem.questions.flatMap((question) =>
      question.options.map((option) => ({
        label: option.label,
        ...(option.value === undefined ? {} : { value: option.value }),
        ...(option.description ? { description: option.description } : {}),
        questionId: question.id,
      })),
    );
    allowCustomAnswer =
      turnItem.questions.length === 0 ||
      turnItem.questions.some((question) => question.allowCustomAnswer !== false);
  }

  if (!text.trim()) {
    text =
      (shell.pendingRuntimeRequest?.id === requestId
        ? shell.pendingRuntimeRequest.text
        : undefined) ?? shell.title;
  }

  return {
    category,
    environmentId,
    threadId: shell.id,
    threadTitle: shell.title,
    projectId: shell.projectId,
    text: clampText(text),
    requestId,
    requestKind,
    guestMessageId: null,
    userOnly,
    questionIds,
    options,
    allowCustomAnswer,
    responseMode: responseModeOf(request, turnItem),
    supportsFeedback,
    isWaitingQuestion: false,
    occurredAt: IsoDateTime.make(occurredAt),
  };
}

function buildWaitingQuestionAlert(input: {
  readonly environmentId: EnvironmentId;
  readonly shell: OrchestrationV2ThreadShell;
  readonly occurredAt: string;
}): NotificationAlert | null {
  const question = input.shell.waitingQuestion;
  if (!question || !question.text.trim()) return null;
  return {
    category: "input",
    environmentId: input.environmentId,
    threadId: input.shell.id,
    threadTitle: input.shell.title,
    projectId: input.shell.projectId,
    text: clampText(question.text),
    requestId: null,
    requestKind: null,
    guestMessageId: null,
    userOnly: false,
    questionIds: [],
    options: [],
    allowCustomAnswer: true,
    responseMode: "message",
    supportsFeedback: false,
    isWaitingQuestion: true,
    occurredAt: IsoDateTime.make(input.occurredAt),
  };
}

const authenticate = Effect.fn("notifications.authenticate")(function* (
  requiredScope: AuthEnvironmentScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const verified = yield* auth.authenticateHttpRequest(request).pipe(
    Effect.map((session) => ({ _tag: "ok" as const, session })),
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      Effect.succeed({
        _tag: "error" as const,
        response: refusal(401, EnvironmentAuth.serverAuthCredentialReason(error)),
      }),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
      Effect.succeed({
        _tag: "error" as const,
        response: refusal(500, "auth_internal_error"),
      }),
    ),
  );
  if (verified._tag === "error") return verified.response;
  if (!verified.session.scopes.includes(requiredScope)) {
    return refusal(403, "insufficient_scope");
  }
  return { request, session: verified.session };
});

const enrichRequestAlert = Effect.fn("notifications.enrichRequestAlert")(function* (input: {
  readonly environmentId: EnvironmentId;
  readonly shell: OrchestrationV2ThreadShell;
  readonly requestId: RuntimeRequestId;
  readonly fallbackKind: "approval" | "user_input";
  readonly occurredAt: string;
}) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const records = yield* threads
    .getThreadRecords(input.shell.id, ["runtimeRequests", "turnItems"])
    .pipe(Effect.option);
  const request =
    records._tag === "Some"
      ? records.value.runtimeRequests.find((entry) => entry.id === input.requestId)
      : undefined;
  const turnItem =
    records._tag === "Some"
      ? findRequestTurnItem(records.value.turnItems, input.requestId)
      : undefined;
  return buildRuntimeRequestAlert({
    environmentId: input.environmentId,
    shell: input.shell,
    requestId: input.requestId,
    request,
    turnItem,
    fallbackKind: input.fallbackKind,
    occurredAt: input.occurredAt,
  });
});

const enrichMilestoneEvent = Effect.fn("notifications.enrichMilestoneEvent")(function* (input: {
  readonly environmentId: EnvironmentId;
  readonly event: MilestoneEvent;
  readonly cursor: string;
}) {
  const { environmentId, event, cursor } = input;
  const threads = yield* ThreadManagement.ThreadManagementService;

  switch (event.type) {
    case "thread.needs_input": {
      if (event.threadId === null) return null;
      const shellOpt = yield* threads.getThreadShell(event.threadId).pipe(Effect.option);
      const shell = shellOpt._tag === "Some" ? shellOpt.value : null;
      if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) return null;
      const alert = yield* enrichRequestAlert({
        environmentId,
        shell,
        requestId: event.requestId,
        fallbackKind: event.kind,
        occurredAt: event.occurredAt,
      });
      const eventOut: NotificationStreamEvent = {
        type: "alert",
        cursor,
        milestoneId: event.id,
        ...alert,
      };
      return eventOut;
    }

    case "thread.input_resolved": {
      if (event.threadId === null) return null;
      const eventOut: NotificationStreamEvent = {
        type: "resolved",
        cursor,
        milestoneId: event.id,
        environmentId,
        threadId: event.threadId,
        projectId: event.projectId,
        requestId: event.requestId,
        guestMessageId: null,
        kind: event.kind,
        resolution: event.resolution,
        occurredAt: event.occurredAt,
      };
      return eventOut;
    }

    case "thread.run_settled": {
      if (event.threadId === null) return null;
      if (event.outcome !== "completed" && event.outcome !== "failed") return null;
      const shellOpt = yield* threads.getThreadShell(event.threadId).pipe(Effect.option);
      const shell = shellOpt._tag === "Some" ? shellOpt.value : null;
      if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) return null;

      if (event.outcome === "failed") {
        const text = clampText(shell.lastError?.trim() || shell.title);
        const eventOut: NotificationStreamEvent = {
          type: "alert",
          cursor,
          milestoneId: event.id,
          category: "failure",
          environmentId,
          threadId: shell.id,
          threadTitle: shell.title,
          projectId: shell.projectId,
          text,
          requestId: null,
          requestKind: null,
          guestMessageId: null,
          userOnly: false,
          questionIds: [],
          options: [],
          allowCustomAnswer: false,
          responseMode: null,
          supportsFeedback: false,
          isWaitingQuestion: false,
          occurredAt: event.occurredAt,
        };
        return eventOut;
      }

      if (shouldSuppressCompletion(shell)) return null;

      const waitingAlert = buildWaitingQuestionAlert({
        environmentId,
        shell,
        occurredAt: event.occurredAt,
      });
      if (waitingAlert !== null) {
        const eventOut: NotificationStreamEvent = {
          type: "alert",
          cursor,
          milestoneId: event.id,
          ...waitingAlert,
        };
        return eventOut;
      }

      const completionText = clampText(shell.latestVisibleMessage?.text?.trim() || shell.title);
      const eventOut: NotificationStreamEvent = {
        type: "alert",
        cursor,
        milestoneId: event.id,
        category: "completion",
        environmentId,
        threadId: shell.id,
        threadTitle: shell.title,
        projectId: shell.projectId,
        text: completionText,
        requestId: null,
        requestKind: null,
        guestMessageId: null,
        userOnly: false,
        questionIds: [],
        options: [],
        allowCustomAnswer: false,
        responseMode: null,
        supportsFeedback: false,
        isWaitingQuestion: false,
        occurredAt: event.occurredAt,
      };
      return eventOut;
    }

    case "thread.guest_request": {
      if (event.threadId === null) return null;
      const recordsOpt = yield* threads.getThreadRecords(event.threadId, []).pipe(Effect.option);
      if (recordsOpt._tag === "None") return null;
      const thread = recordsOpt.value.thread;
      if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
      const guestMessage = thread.guestShare?.messages.find(
        (message) => message.id === event.guestMessageId,
      );
      const sender = thread.guestShare?.guestName ?? event.actor.label ?? "Guest";
      const text = clampText(
        guestMessage?.text?.trim()
          ? `${sender}: ${guestMessage.text.trim()}`
          : `${sender} sent a request.`,
      );
      const eventOut: NotificationStreamEvent = {
        type: "alert",
        cursor,
        milestoneId: event.id,
        category: "guest",
        environmentId,
        threadId: thread.id,
        threadTitle: thread.title,
        projectId: thread.projectId,
        text,
        requestId: null,
        requestKind: null,
        guestMessageId: event.guestMessageId,
        userOnly: false,
        questionIds: [],
        options: [],
        allowCustomAnswer: false,
        responseMode: null,
        supportsFeedback: false,
        isWaitingQuestion: false,
        occurredAt: event.occurredAt,
      };
      return eventOut;
    }

    case "thread.guest_request_resolved": {
      if (event.threadId === null) return null;
      const eventOut: NotificationStreamEvent = {
        type: "resolved",
        cursor,
        milestoneId: event.id,
        environmentId,
        threadId: event.threadId,
        projectId: event.projectId,
        requestId: null,
        guestMessageId: event.guestMessageId,
        kind: "guest",
        resolution: event.resolution,
        occurredAt: event.occurredAt,
      };
      return eventOut;
    }

    default:
      return null;
  }
});

const streamRoute = HttpRouter.add(
  "GET",
  NOTIFICATIONS_STREAM_ROUTE,
  Effect.gen(function* () {
    const auth = yield* authenticate(AuthOrchestrationReadScope);
    if (HttpServerResponse.isHttpServerResponse(auth)) return auth;

    const params = new URLSearchParams(auth.request.url.split("?", 2)[1] ?? "");
    const cursor = params.get("cursor");
    const includeSubagents = params.get("includeSubagents") === "1";

    const hub = yield* MilestoneHub.MilestoneHub;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;
    const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
    const revoked = Option.isSome(sessions)
      ? sessions.value
          .awaitInvalidation(auth.session.sessionId, auth.session.proofKeyThumbprint)
          .pipe(Effect.ignore)
      : Effect.never;

    const filter = {
      types: [
        "thread.needs_input" as const,
        "thread.input_resolved" as const,
        "thread.run_settled" as const,
        "thread.guest_request" as const,
        "thread.guest_request_resolved" as const,
      ],
      includeSubagentChildren: includeSubagents,
    };

    const events = Stream.unwrap(
      Effect.gen(function* () {
        const follow = yield* hub.follow({
          cursor: cursor && cursor.trim().length > 0 ? cursor.trim() : null,
          filter,
        });
        const connected: NotificationStreamEvent = {
          type: "connected",
          environmentId,
          cursor: follow.cursor,
          truncated: follow.truncated,
        };
        const mapped = follow.items.pipe(
          Stream.mapEffect((item) => {
            if (item._tag === "Position") {
              return Effect.succeed<NotificationStreamEvent | null>({
                type: "position",
                cursor: item.cursor,
              });
            }
            if (item._tag === "Gap") {
              return Effect.succeed<NotificationStreamEvent | null>({
                type: "gap",
                cursor: item.cursor,
              });
            }
            return enrichMilestoneEvent({
              environmentId,
              event: item.event,
              cursor: item.cursor,
            }).pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads));
          }),
          Stream.filter((item): item is NotificationStreamEvent => item !== null),
        );
        return Stream.make(connected).pipe(Stream.concat(mapped));
      }),
    ).pipe(
      Stream.catchCause(() => Stream.empty),
      Stream.interruptWhen(revoked),
    );

    return eventStreamResponse(events, encodeStreamEvent);
  }),
);

const pendingRoute = HttpRouter.add(
  "GET",
  NOTIFICATIONS_PENDING_ROUTE,
  Effect.gen(function* () {
    const auth = yield* authenticate(AuthOrchestrationReadScope);
    if (HttpServerResponse.isHttpServerResponse(auth)) return auth;

    const params = new URLSearchParams(auth.request.url.split("?", 2)[1] ?? "");
    const includeSubagents = params.get("includeSubagents") === "1";

    const hub = yield* MilestoneHub.MilestoneHub;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;

    const { cursor } = yield* hub.read({ cursor: null, limit: 1 });
    const snapshotOpt = yield* threads.getShellSnapshot({ location: "active" }).pipe(Effect.option);
    if (snapshotOpt._tag === "None") {
      return refusal(500, "pending_read_failed");
    }

    const alerts: NotificationAlert[] = [];
    for (const shell of snapshotOpt.value.threads) {
      if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
      if (!includeSubagents && shell.lineage.relationshipToParent === "subagent") continue;

      const pendingReq = shell.pendingRuntimeRequest;
      if (
        pendingReq !== null &&
        pendingReq.kind !== "dynamic_tool_call" &&
        pendingReq.kind !== "auth_refresh"
      ) {
        const alert = yield* enrichRequestAlert({
          environmentId,
          shell,
          requestId: pendingReq.id,
          fallbackKind: isApprovalRequestKind(pendingReq.kind) ? "approval" : "user_input",
          occurredAt: DateTime.formatIso(pendingReq.createdAt),
        });
        alerts.push(alert);
      } else if (shell.waitingQuestion) {
        const waitingAlert = buildWaitingQuestionAlert({
          environmentId,
          shell,
          occurredAt: DateTime.formatIso(shell.latestRunCompletedAt ?? shell.updatedAt),
        });
        if (waitingAlert !== null) alerts.push(waitingAlert);
      }

      if ((shell.pendingGuestMessageCount ?? 0) > 0) {
        const recordsOpt = yield* threads.getThreadRecords(shell.id, []).pipe(Effect.option);
        if (recordsOpt._tag === "Some") {
          const share = recordsOpt.value.thread.guestShare;
          const sender = share?.guestName ?? "Guest";
          for (const message of share?.messages ?? []) {
            if (message.status !== "pending") continue;
            alerts.push({
              category: "guest",
              environmentId,
              threadId: shell.id,
              threadTitle: shell.title,
              projectId: shell.projectId,
              text: clampText(
                message.text.trim()
                  ? `${sender}: ${message.text.trim()}`
                  : `${sender} sent a request.`,
              ),
              requestId: null,
              requestKind: null,
              guestMessageId: message.id,
              userOnly: false,
              questionIds: [],
              options: [],
              allowCustomAnswer: false,
              responseMode: null,
              supportsFeedback: false,
              isWaitingQuestion: false,
              occurredAt: message.submittedAt,
            });
          }
        }
      }
    }

    const encoded = yield* encodePendingResponse({ environmentId, cursor, alerts }).pipe(
      Effect.option,
    );
    if (encoded._tag === "None") return refusal(500, "pending_encode_failed");
    return HttpServerResponse.jsonUnsafe(encoded.value, { headers: NO_STORE });
  }),
);

const respondRoute = HttpRouter.add(
  "POST",
  NOTIFICATIONS_RESPOND_ROUTE,
  Effect.gen(function* () {
    const auth = yield* authenticate(AuthOrchestrationOperateScope);
    if (HttpServerResponse.isHttpServerResponse(auth)) return auth;

    if (Number(auth.request.headers["content-length"] ?? "0") > MAX_RESPOND_BODY_BYTES) {
      return refusal(413, "payload_too_large");
    }
    const rawBody = yield* auth.request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(MAX_RESPOND_BODY_BYTES),
      ),
      Effect.option,
    );
    if (rawBody._tag === "None") return refusal(400, "invalid_json");

    const parsed = yield* decodeRespondRequest(rawBody.value).pipe(Effect.option);
    if (parsed._tag === "None") return refusal(400, "invalid_request");
    const payload = parsed.value;

    const threads = yield* ThreadManagement.ThreadManagementService;
    const recordsOpt = yield* threads
      .getThreadRecords(payload.threadId, ["runtimeRequests", "turnItems", "runs"])
      .pipe(Effect.option);
    if (recordsOpt._tag === "None") {
      return refusal(404, "thread_not_found");
    }
    const { thread, runtimeRequests, turnItems, runs } = recordsOpt.value;
    if (thread.deletedAt !== null) return refusal(404, "thread_not_found");
    if (thread.archivedAt !== null) return refusal(409, "thread_archived");

    const pendingRequests = runtimeRequests.filter((request) => request.status === "pending");
    const trimmedText = payload.text?.trim() ?? "";
    const hasActiveRun = runs.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "queued" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    );

    const dispatchMessage = Effect.gen(function* () {
      if (!trimmedText) {
        return refusal(400, "text_required", "Message text is required.");
      }
      const commandId = yield* newCommandId;
      const messageId = yield* newMessageId;
      const result = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: payload.threadId,
          messageId,
          text: trimmedText,
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          dispatchMode: hasActiveRun
            ? { type: "queue_after_active" }
            : { type: "start_immediately" },
        })
        .pipe(Effect.result);
      if (Result.isFailure(result)) {
        return refusal(409, "dispatch_failed", result.failure.message);
      }
      const encoded = yield* encodeRespondResponse({
        ok: true,
        threadId: payload.threadId,
        action: payload.action,
        sequence: result.success.sequence,
        messageId,
      }).pipe(Effect.option);
      if (encoded._tag === "None") return refusal(500, "response_encode_failed");
      return HttpServerResponse.jsonUnsafe(encoded.value, { headers: NO_STORE });
    });

    if (payload.action === "message") {
      return yield* dispatchMessage;
    }

    if (payload.action === "approve" || payload.action === "decline") {
      const target =
        payload.requestId !== undefined
          ? runtimeRequests.find((request) => request.id === payload.requestId)
          : pendingRequests.find((request) => isApprovalRequestKind(request.kind));
      if (target === undefined) {
        return refusal(404, "request_not_found");
      }
      if (!isApprovalRequestKind(target.kind)) {
        return refusal(
          400,
          "invalid_action_for_request",
          "Approve and decline actions only apply to approval requests.",
        );
      }
      if (target.status !== "pending") {
        return refusal(409, "request_not_pending");
      }
      if (target.responseCapability.type !== "live") {
        return refusal(409, "request_not_live");
      }
      if (
        payload.action === "decline" &&
        trimmedText.length > 0 &&
        target.responseCapability.supportsFeedback !== true
      ) {
        return refusal(400, "feedback_not_supported");
      }
      const commandId = yield* newCommandId;
      const result = yield* threads
        .dispatch({
          type: "runtime-request.respond",
          commandId,
          threadId: payload.threadId,
          requestId: target.id,
          decision: payload.action === "approve" ? "accept" : "decline",
          ...(payload.action === "decline" && trimmedText.length > 0
            ? { feedback: trimmedText }
            : {}),
          createdBy: "user",
          creationSource: "mobile",
        })
        .pipe(Effect.result);
      if (Result.isFailure(result)) {
        return refusal(409, "dispatch_failed", result.failure.message);
      }
      const encoded = yield* encodeRespondResponse({
        ok: true,
        threadId: payload.threadId,
        action: payload.action,
        sequence: result.success.sequence,
        requestId: target.id,
      }).pipe(Effect.option);
      if (encoded._tag === "None") return refusal(500, "response_encode_failed");
      return HttpServerResponse.jsonUnsafe(encoded.value, { headers: NO_STORE });
    }

    // payload.action === "reply"
    if (!trimmedText) {
      return refusal(400, "text_required", "Reply text is required.");
    }
    const target =
      payload.requestId !== undefined
        ? runtimeRequests.find((request) => request.id === payload.requestId)
        : pendingRequests.find((request) => isUserInputRequestKind(request.kind));

    if (target === undefined) {
      if (payload.requestId !== undefined) {
        return refusal(404, "request_not_found");
      }
      // No pending runtime user_input request — treat as reply to a waitingQuestion.
      return yield* dispatchMessage;
    }

    if (!isUserInputRequestKind(target.kind)) {
      return refusal(
        400,
        "invalid_action_for_request",
        "Reply action applies to user input requests or waiting questions, not approvals.",
      );
    }
    if (target.status !== "pending") {
      return refusal(409, "request_not_pending");
    }
    if (target.responseCapability.type === "not_resumable") {
      return refusal(409, "request_not_resumable");
    }

    const turnItem = findRequestTurnItem(turnItems, target.id);
    if (turnItem?.type !== "user_input_request" || turnItem.questions.length === 0) {
      return refusal(400, "question_not_found");
    }

    let questionId = payload.questionId;
    if (questionId !== undefined) {
      if (!turnItem.questions.some((question) => question.id === questionId)) {
        return refusal(400, "question_not_found");
      }
      const otherRequired = turnItem.questions.some(
        (question) =>
          question.id !== questionId &&
          question.required !== false &&
          question.initialAnswer === undefined,
      );
      if (otherRequired) {
        return refusal(400, "multiple_questions_require_thread");
      }
    } else if (turnItem.questions.length === 1) {
      questionId = turnItem.questions[0]!.id;
    } else {
      return refusal(400, "question_id_required");
    }

    const answers: Record<string, string> = {};
    for (const question of turnItem.questions) {
      if (question.id === questionId) {
        answers[question.id] = trimmedText;
      } else if (question.initialAnswer !== undefined) {
        answers[question.id] = question.initialAnswer;
      }
    }

    const commandId = yield* newCommandId;
    const result = yield* threads
      .dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId: payload.threadId,
        requestId: target.id,
        answers,
        createdBy: "user",
        creationSource: "mobile",
      })
      .pipe(Effect.result);
    if (Result.isFailure(result)) {
      return refusal(409, "dispatch_failed", result.failure.message);
    }
    const encoded = yield* encodeRespondResponse({
      ok: true,
      threadId: payload.threadId,
      action: payload.action,
      sequence: result.success.sequence,
      requestId: target.id,
    }).pipe(Effect.option);
    if (encoded._tag === "None") return refusal(500, "response_encode_failed");
    return HttpServerResponse.jsonUnsafe(encoded.value, { headers: NO_STORE });
  }),
);

export const layer = Layer.mergeAll(streamRoute, pendingRoute, respondRoute);
