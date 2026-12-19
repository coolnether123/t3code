import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  GuestMessageId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { MilestoneId } from "./milestones.ts";
import { OrchestrationV2RuntimeRequest } from "./orchestrationV2.ts";
import { ProviderApprovalDecision } from "./providerPolicy.ts";

export const NOTIFICATIONS_STREAM_ROUTE = "/api/notifications/stream";
export const NOTIFICATIONS_PENDING_ROUTE = "/api/notifications/pending";
export const NOTIFICATIONS_RESPOND_ROUTE = "/api/notifications/respond";

export const NotificationAlertCategory = Schema.Literals([
  "approval",
  "input",
  "completion",
  "failure",
  "guest",
]);
export type NotificationAlertCategory = typeof NotificationAlertCategory.Type;

export const NotificationAlertOption = Schema.Struct({
  label: Schema.String,
  value: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  decision: Schema.optional(ProviderApprovalDecision),
  questionId: Schema.optional(Schema.String),
});
export type NotificationAlertOption = typeof NotificationAlertOption.Type;

export const NotificationAlertResponseMode = Schema.Literals(["live", "message", "not_resumable"]);
export type NotificationAlertResponseMode = typeof NotificationAlertResponseMode.Type;

export const NotificationAlert = Schema.Struct({
  category: NotificationAlertCategory,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  threadTitle: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  text: Schema.String,
  requestId: Schema.NullOr(RuntimeRequestId),
  requestKind: Schema.NullOr(OrchestrationV2RuntimeRequest.fields.kind),
  guestMessageId: Schema.optional(Schema.NullOr(GuestMessageId)),
  userOnly: Schema.Boolean,
  questionIds: Schema.Array(Schema.String),
  options: Schema.Array(NotificationAlertOption),
  allowCustomAnswer: Schema.Boolean,
  responseMode: Schema.NullOr(NotificationAlertResponseMode),
  supportsFeedback: Schema.Boolean,
  isWaitingQuestion: Schema.Boolean,
  occurredAt: IsoDateTime,
});
export type NotificationAlert = typeof NotificationAlert.Type;

export const NotificationStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("connected"),
    environmentId: EnvironmentId,
    cursor: Schema.String,
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("alert"),
    cursor: Schema.String,
    milestoneId: MilestoneId,
    ...NotificationAlert.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("resolved"),
    cursor: Schema.String,
    milestoneId: MilestoneId,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    projectId: Schema.NullOr(ProjectId),
    requestId: Schema.optional(Schema.NullOr(RuntimeRequestId)),
    guestMessageId: Schema.optional(Schema.NullOr(GuestMessageId)),
    kind: Schema.optional(Schema.Literals(["approval", "user_input", "guest"])),
    resolution: Schema.String,
    occurredAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("position"),
    cursor: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("gap"),
    cursor: Schema.String,
  }),
]);
export type NotificationStreamEvent = typeof NotificationStreamEvent.Type;

export const NotificationPendingResponse = Schema.Struct({
  environmentId: EnvironmentId,
  cursor: Schema.String,
  alerts: Schema.Array(NotificationAlert),
});
export type NotificationPendingResponse = typeof NotificationPendingResponse.Type;

export const NotificationRespondAction = Schema.Literals([
  "approve",
  "decline",
  "reply",
  "message",
]);
export type NotificationRespondAction = typeof NotificationRespondAction.Type;

export const NotificationRespondRequest = Schema.Struct({
  threadId: ThreadId,
  requestId: Schema.optional(RuntimeRequestId),
  action: NotificationRespondAction,
  text: Schema.optional(Schema.String),
  questionId: Schema.optional(TrimmedNonEmptyString),
});
export type NotificationRespondRequest = typeof NotificationRespondRequest.Type;

export const NotificationRespondResponse = Schema.Struct({
  ok: Schema.Literal(true),
  threadId: ThreadId,
  action: NotificationRespondAction,
  sequence: Schema.Number,
  requestId: Schema.optional(RuntimeRequestId),
  messageId: Schema.optional(MessageId),
});
export type NotificationRespondResponse = typeof NotificationRespondResponse.Type;
