import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import ProjectSections from "./Migrations/081_ProjectSections.ts";
import ProjectSectionHistory from "./Migrations/082_ProjectSectionHistory.ts";
import MessageFeedback from "./Migrations/083_MessageFeedback.ts";
import ScheduledTaskSection from "./Migrations/089_ScheduledTaskSection.ts";
import ProjectSectionSortOrder from "./Migrations/090_ProjectSectionSortOrder.ts";

const table = "t3_mac_fork_migrations";
const migrations = [
  [81, "ProjectSections", ProjectSections],
  [82, "ProjectSectionHistory", ProjectSectionHistory],
  [83, "MessageFeedback", MessageFeedback],
  [89, "ScheduledTaskSection", ScheduledTaskSection],
  [90, "ProjectSectionSortOrder", ProjectSectionSortOrder],
] as const;

export const hasPendingMacForkMigrations = Effect.fn("hasPendingMacForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const exists = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}
  `;
  if (exists.length === 0) return true;
  const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
  `;
  if (
    recorded.length > migrations.length ||
    recorded.some((row, index) => {
      const expected = migrations[index];
      return expected === undefined || expected[0] !== row.migration_id || expected[1] !== row.name;
    })
  ) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: "Unrecognized Mac fork schema migration history.",
    });
  }
  return recorded.length < migrations.length;
});

const migrate = Migrator.make({});

export const runMacForkMigrations = Effect.fn("runMacForkMigrations")(function* () {
  if (!(yield* hasPendingMacForkMigrations())) return [];
  return yield* migrate({
    table,
    loader: Effect.succeed(
      migrations.map(([id, name, migration]) => [id, name, Effect.succeed(migration)] as const),
    ),
  });
});

export const recordMacForkMigrations = Effect.fn("recordMacForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The old Mac ledger is archived in this same transaction.
  yield* sql`CREATE TABLE ${sql(table)} (
    migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
  )`;
  for (const [id, name] of migrations) {
    yield* sql`INSERT INTO ${sql(table)} (migration_id, name, created_at)
      SELECT migration_id, name, created_at FROM t3_fork_v2_migration_history
      WHERE migration_id = ${id} AND name = ${name}`;
  }
});
