import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";

const macForkOnly = [
  [81, "ProjectSections"],
  [82, "ProjectSectionHistory"],
  [83, "MessageFeedback"],
  [89, "ScheduledTaskSection"],
  [90, "ProjectSectionSortOrder"],
] as const;

const macDatabase = Effect.gen(function* () {
  yield* runMigrations({ toMigrationInclusive: 96 });
  const sql = yield* SqlClient.SqlClient;
  for (let upstreamId = 96; upstreamId >= 81; upstreamId--) {
    const publishedId = upstreamId + (upstreamId <= 85 ? 3 : 5);
    yield* sql`UPDATE effect_sql_migrations SET migration_id = ${publishedId},
      created_at = '2026-10-28 15:00:00' WHERE migration_id = ${upstreamId}`;
  }
  for (const [id, name] of macForkOnly) {
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
  }

  yield* sql`ALTER TABLE projection_projects ADD COLUMN sections_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN unsorted_section_collapsed INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN section_history_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN section_sort_order TEXT NOT NULL DEFAULT 'recent'`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN section_id TEXT`;
  yield* sql`CREATE TABLE message_feedback_current (
    thread_id TEXT NOT NULL, message_id TEXT NOT NULL, run_id TEXT, sequence INTEGER NOT NULL,
    payload_json TEXT NOT NULL, PRIMARY KEY(thread_id, message_id)
  )`;
  yield* sql`INSERT INTO message_feedback_current VALUES ('thread', 'message', NULL, 1, '{"fixture":true}')`;
});

const ledger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ migration_id: number; name: string; created_at: string }>`
    SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id
  `;
});

it.effect("upgrades the shipped Mac V2 history without replaying mapped migrations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* macDatabase;
    const forkHistory = (yield* ledger).filter(({ migration_id }) => migration_id >= 81);

    const newMigrations = yield* runMigrations();
    assert.deepEqual(
      newMigrations,
      migrationManifest.filter(([id]) => id >= 97),
    );
    const upgraded = yield* ledger;
    assert.deepEqual(
      upgraded.map(({ migration_id, name }) => [migration_id, name] as const),
      migrationManifest,
    );
    assert.equal(
      upgraded.find(({ migration_id }) => migration_id === 81)?.created_at,
      "2026-10-28 15:00:00",
    );
    assert.deepEqual(
      yield* sql`SELECT migration_id, name, created_at FROM t3_fork_v2_migration_history
      ORDER BY migration_id`,
      forkHistory,
    );
    assert.deepEqual(yield* sql`SELECT payload_json FROM message_feedback_current`, [
      { payload_json: '{"fixture":true}' },
    ]);
    yield* sql`SELECT sections_json, unsorted_section_collapsed, section_history_json, section_sort_order
      FROM projection_projects`;
    yield* sql`SELECT section_id FROM scheduled_tasks`;
    const macLedger = yield* sql<{ migration_id: number; name: string }>`
      SELECT migration_id, name FROM t3_mac_fork_migrations ORDER BY migration_id
    `;
    assert.deepEqual(
      macLedger.map(({ migration_id, name }) => [migration_id, name]),
      macForkOnly,
    );
    assert.deepEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("leaves an unfamiliar Mac ledger intact", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* macDatabase;
    yield* sql`UPDATE effect_sql_migrations SET name = 'Unrecognized' WHERE migration_id = 88`;
    const before = yield* ledger;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
    assert.deepEqual(yield* ledger, before);
    assert.isEmpty(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 't3_fork_v2_migration_history'`,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
