import {
  MessageFeedback as Feedback,
  MessageFeedbackError,
  ModelSelection,
  type MessageFeedbackSetInput,
  type MessageFeedbackListInput,
  type MessageFeedbackListResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class MessageFeedback extends Context.Service<
  MessageFeedback,
  {
    readonly set: (input: MessageFeedbackSetInput) => Effect.Effect<Feedback, MessageFeedbackError>;
    readonly list: (
      input: MessageFeedbackListInput,
    ) => Effect.Effect<MessageFeedbackListResult, MessageFeedbackError>;
  }
>()("t3/orchestration-v2/MessageFeedback") {}

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Feedback));
const decodeFeedback = Schema.decodeUnknownEffect(Feedback);
const encode = Schema.encodeEffect(Schema.fromJsonString(Feedback));
const decodeSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));
const isFeedbackError = Schema.is(MessageFeedbackError);
const storageError = (cause: unknown) =>
  isFeedbackError(cause) ? cause : new MessageFeedbackError({ reason: "storage", cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const set = Effect.fn("MessageFeedback.set")(function* (input: MessageFeedbackSetInput) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const previous = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM message_feedback_events WHERE request_id = ${input.requestId}`;
        if (previous[0]) {
          const saved = yield* decode(previous[0].payload_json);
          if (
            saved.threadId !== input.threadId ||
            saved.messageId !== input.messageId ||
            saved.vote !== input.vote ||
            saved.comment !== input.comment
          ) {
            return yield* new MessageFeedbackError({ reason: "request_conflict" });
          }
          return saved;
        }
        const messages = yield* sql<{ run_id: string | null; selection: string | null }>`
        SELECT messages.run_id,
          COALESCE(json_extract(nodes.payload_json, '$.modelSelection'), json_extract(runs.payload_json, '$.modelSelection')) AS selection
        FROM orchestration_v2_projection_messages AS messages
        LEFT JOIN orchestration_v2_projection_runs AS runs ON runs.run_id = messages.run_id AND runs.thread_id = messages.thread_id
        LEFT JOIN orchestration_v2_projection_nodes AS nodes ON nodes.node_id = messages.node_id AND nodes.thread_id = messages.thread_id
        WHERE messages.message_id = ${input.messageId} AND messages.thread_id = ${input.threadId} AND messages.role = 'assistant'
      `;
        const message = messages[0];
        if (!message) return yield* new MessageFeedbackError({ reason: "not_assistant_message" });
        const current = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM message_feedback_current WHERE thread_id = ${input.threadId} AND message_id = ${input.messageId}`;
        const prior = current[0] ? yield* decode(current[0].payload_json) : null;
        const now = DateTime.formatIso(yield* DateTime.now);
        const selection =
          message.selection === null ? null : yield* decodeSelection(message.selection);
        const effort = selection?.options?.find((option) =>
          ["reasoningEffort", "reasoning_effort", "effort"].includes(option.id),
        )?.value;
        const feedback = yield* decodeFeedback({
          ...input,
          runId: message.run_id,
          modelSelection: selection,
          model: selection?.model ?? null,
          effort: typeof effort === "string" ? effort : null,
          createdAt: prior?.createdAt ?? now,
          updatedAt: now,
        });
        const payload = yield* encode(feedback);
        const inserted = yield* sql<{
          sequence: number;
        }>`INSERT INTO message_feedback_events(request_id, thread_id, message_id, run_id, payload_json)
        VALUES (${input.requestId}, ${input.threadId}, ${input.messageId}, ${feedback.runId}, ${payload}) RETURNING sequence`;
        yield* sql`INSERT INTO message_feedback_current(thread_id, message_id, run_id, sequence, payload_json)
        VALUES (${input.threadId}, ${input.messageId}, ${feedback.runId}, ${inserted[0]!.sequence}, ${payload})
        ON CONFLICT(thread_id, message_id) DO UPDATE SET run_id = excluded.run_id, sequence = excluded.sequence, payload_json = excluded.payload_json`;
        return feedback;
      }),
    );
  }, Effect.mapError(storageError));

  const list = Effect.fn("MessageFeedback.list")(function* (input: MessageFeedbackListInput) {
    const limit = input.limit ?? 100;
    const table = input.history ? "message_feedback_events" : "message_feedback_current";
    const rows = yield* sql<{
      sequence: number;
      payload_json: string;
    }>`SELECT sequence, payload_json FROM ${sql(table)}
      WHERE sequence > ${input.after ?? 0}
        AND (${input.threadId ?? null} IS NULL OR thread_id = ${input.threadId ?? null})
        AND (${input.messageId ?? null} IS NULL OR message_id = ${input.messageId ?? null})
        AND (${input.runId ?? null} IS NULL OR run_id = ${input.runId ?? null})
      ORDER BY sequence LIMIT ${limit + 1}`;
    const items = yield* Effect.forEach(rows.slice(0, limit), (row) =>
      Effect.map(decode(row.payload_json), (feedback) => ({ sequence: row.sequence, feedback })),
    );
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.sequence : null };
  }, Effect.mapError(storageError));
  return MessageFeedback.of({ set, list });
});

export const layer = Layer.effect(MessageFeedback, make);
