import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as MessageFeedback from "./MessageFeedback.ts";

const layer = MessageFeedback.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const threadId = ThreadId.make("feedback-thread");
const messageId = MessageId.make("feedback-message");

it.effect(
  "keeps durable vote changes and comments without waking or changing the conversation",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const feedback = yield* MessageFeedback.MessageFeedback;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES ('feedback-run', ${threadId}, 1, 'codex', 'completed', '2026-11-09T00:00:00.000Z', ${JSON.stringify({ modelSelection: { instanceId: "codex", model: "gpt-6.1-sol", options: { reasoningEffort: "high" } } })})`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${messageId}, ${threadId}, 'feedback-run', 'assistant', 0, '2026-11-09T00:00:00.000Z', '2026-11-09T00:00:00.000Z', '{}')`;
      const before = yield* sql`SELECT * FROM orchestration_v2_projection_runs`;
      const input = { requestId: "vote-1", threadId, messageId, vote: "up" as const, comment: "" };
      const first = yield* feedback.set(input);
      expect(first.modelSelection?.options).toEqual([{ id: "reasoningEffort", value: "high" }]);
      expect(first.effort).toBe("high");
      expect(yield* feedback.set(input)).toEqual(first);
      yield* feedback.set({
        ...input,
        requestId: "vote-2",
        vote: "down",
        comment: "Missed the attachment.",
      });
      const current = yield* feedback.list({ threadId });
      expect(current.items).toHaveLength(1);
      expect(current.items[0]?.feedback.vote).toBe("down");
      expect(current.items[0]?.feedback.createdAt).toBe(first.createdAt);
      yield* feedback.set({ ...input, requestId: "vote-3", vote: null, comment: "" });
      expect((yield* feedback.list({ threadId })).items[0]?.feedback.vote).toBeNull();
      const page = yield* feedback.list({ history: true, limit: 2 });
      expect(page.items).toHaveLength(2);
      expect(page.nextCursor).not.toBeNull();
      expect((yield* feedback.list({ history: true, after: page.nextCursor! })).items).toHaveLength(
        1,
      );
      expect((yield* feedback.list({ threadId: ThreadId.make("other") })).items).toHaveLength(0);
      expect(yield* sql`SELECT * FROM orchestration_v2_projection_runs`).toEqual(before);
      expect(yield* sql`SELECT * FROM orchestration_v2_events`).toEqual([]);
      expect(yield* sql`SELECT * FROM orchestration_v2_effect_outbox`).toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects another thread, a user message, and request-id reuse without losing existing feedback",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const feedback = yield* MessageFeedback.MessageFeedback;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${messageId}, ${threadId}, 'assistant', 0, '2026-11-09T00:00:00.000Z', '2026-11-09T00:00:00.000Z', '{}'),
    ('human-message', ${threadId}, 'user', 0, '2026-11-09T00:00:00.000Z', '2026-11-09T00:00:00.000Z', '{}')`;
      const input = { requestId: "vote-1", threadId, messageId, vote: "up" as const, comment: "" };
      yield* feedback.set(input);
      expect((yield* Effect.flip(feedback.set({ ...input, vote: "down" }))).reason).toBe(
        "request_conflict",
      );
      expect(
        (yield* Effect.flip(
          feedback.set({ ...input, requestId: "wrong-thread", threadId: ThreadId.make("other") }),
        )).reason,
      ).toBe("not_assistant_message");
      expect(
        (yield* Effect.flip(
          feedback.set({
            ...input,
            requestId: "human",
            messageId: MessageId.make("human-message"),
          }),
        )).reason,
      ).toBe("not_assistant_message");
      expect((yield* feedback.list({ history: true })).items).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
);
