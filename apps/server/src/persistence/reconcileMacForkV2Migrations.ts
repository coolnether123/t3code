import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { recordMacForkMigrations } from "./macForkMigrations.ts";

// Both deployed Mac builds used this ledger. The mapped migration sources are byte-identical
// to upstream at their canonical ids. Fork-only changes keep their own history and schema.
const macMigrations = [
  [81, "ProjectSections", null],
  [82, "ProjectSectionHistory", null],
  [83, "MessageFeedback", null],
  [84, "ProjectionMessageSearchText", 81],
  [85, "TurnItemConversationIndex", 82],
  [86, "CommandReadIndexes", 83],
  [87, "LastExecutedRunIndex", 84],
  [88, "TurnItemCounts", 85],
  [89, "ScheduledTaskSection", null],
  [90, "ProjectSectionSortOrder", null],
  [91, "QueuedTurnInputIndex", 86],
  [92, "ProjectionProjectsCustomTitle", 87],
  [93, "TurnItemTypeStatusIndex", 88],
  [94, "ShellThreadReadIndexes", 89],
  [95, "AuthConnectDevices", 90],
  [96, "AuthConnectDeniedRequests", 91],
  [97, "QueuedTurnInputIndexJsonValid", 92],
  [98, "ProviderTurnAttemptIndex", 93],
  [99, "TurnItemMessageOrdinalIndex", 94],
  [100, "TurnItemInlineWorkOutput", 95],
  [101, "RepairStaleTitleRegeneration", 96],
] as const;

export const reconcileMacForkV2Migrations = Effect.fn("reconcileMacForkV2Migrations")(function* (
  migrationManifest: ReadonlyArray<readonly [id: number, name: string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (ledger.length === 0) return;
  const [first] = macMigrations;
  const marker = yield* sql`
    SELECT 1 FROM effect_sql_migrations WHERE migration_id = ${first[0]} AND name = ${first[1]}
  `;
  if (marker.length === 0) return;

  const sharedV2 = migrationManifest.filter(([id]) => id >= 55 && id < first[0]);
  const expected = [...sharedV2, ...macMigrations];
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations
        WHERE migration_id >= 55 ORDER BY migration_id
      `;
      // Another startup may already have reconciled the ledger while this one waited.
      if (
        history.find((row) => row.migration_id === first[0])?.name === "ProjectionMessageSearchText"
      ) {
        return;
      }
      if (
        history.length !== expected.length ||
        expected.some(([id, name], index) => {
          const recorded = history[index];
          return recorded?.migration_id !== id || recorded.name !== name;
        })
      ) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "The Mac fork migration ledger differs from the supported 81–101 history.",
        });
      }

      yield* sql`CREATE TABLE t3_fork_v2_migration_history (
        migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
      )`;
      yield* sql`INSERT INTO t3_fork_v2_migration_history (migration_id, name, created_at)
        SELECT migration_id, name, created_at FROM effect_sql_migrations
        WHERE migration_id >= ${first[0]}`;
      yield* recordMacForkMigrations();
      for (const [oldId, , upstreamId] of macMigrations) {
        if (upstreamId === null) {
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${oldId}`;
        } else {
          // Ascending order frees each destination before it is reused and preserves created_at.
          yield* sql`UPDATE effect_sql_migrations SET migration_id = ${upstreamId} WHERE migration_id = ${oldId}`;
        }
      }
    }),
  );
});
