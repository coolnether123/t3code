import * as Schema from "effect/Schema";
import { IsoDateTime, MessageId, RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const MessageFeedbackVote = Schema.NullOr(Schema.Literals(["up", "down"]));
export const MessageFeedback = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  messageId: MessageId,
  runId: Schema.NullOr(RunId),
  modelSelection: Schema.NullOr(ModelSelection),
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  vote: MessageFeedbackVote,
  comment: Schema.String.check(Schema.isMaxLength(8000)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type MessageFeedback = typeof MessageFeedback.Type;

export const MessageFeedbackSetInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  messageId: MessageId,
  vote: MessageFeedbackVote,
  comment: Schema.String.check(Schema.isMaxLength(8000)),
});
export type MessageFeedbackSetInput = typeof MessageFeedbackSetInput.Type;

export const MessageFeedbackListInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  messageId: Schema.optional(MessageId),
  runId: Schema.optional(RunId),
  after: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  limit: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(500),
    ),
  ),
  history: Schema.optional(Schema.Boolean),
});
export type MessageFeedbackListInput = typeof MessageFeedbackListInput.Type;
export const MessageFeedbackListResult = Schema.Struct({
  items: Schema.Array(Schema.Struct({ sequence: Schema.Number, feedback: MessageFeedback })),
  nextCursor: Schema.NullOr(Schema.Number),
});
export type MessageFeedbackListResult = typeof MessageFeedbackListResult.Type;

export class MessageFeedbackError extends Schema.TaggedError<MessageFeedbackError>()(
  "MessageFeedbackError",
  {
    reason: Schema.Literals(["not_assistant_message", "request_conflict", "storage"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Feedback was not saved. Try again.";
  }
}
