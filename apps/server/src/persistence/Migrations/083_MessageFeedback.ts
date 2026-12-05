import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE message_feedback_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    run_id TEXT,
    payload_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX message_feedback_events_thread_idx ON message_feedback_events(thread_id, sequence)`;
  yield* sql`CREATE INDEX message_feedback_events_run_idx ON message_feedback_events(run_id, sequence)`;
  yield* sql`CREATE TABLE message_feedback_current (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    run_id TEXT,
    sequence INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY(thread_id, message_id)
  )`;
  yield* sql`CREATE INDEX message_feedback_current_run_idx ON message_feedback_current(run_id, sequence)`;
});
