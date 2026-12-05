import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { runMacForkMigrations } from "../macForkMigrations.ts";

it.effect("leaves old scheduled tasks unassigned without changing their run or thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 88 });
    yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
      task_id: "old-task",
      title: "Old task",
      prompt: "Run",
      enabled: 1,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "project",
      thread_id: "existing-thread",
      thread_mode: "continue",
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: "2026-11-12T00:00:00.000Z",
      updated_at: "2026-11-12T00:00:00.000Z",
      next_run_at: "2026-11-13T00:00:00.000Z",
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}`;
    const before = yield* sql`SELECT * FROM scheduled_tasks`;
    assert.isTrue(
      (yield* runMacForkMigrations()).some(
        ([id, name]) => id === 89 && name === "ScheduledTaskSection",
      ),
    );
    assert.deepStrictEqual(yield* sql`SELECT * FROM scheduled_tasks`, [
      { ...before[0], section_id: null },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
