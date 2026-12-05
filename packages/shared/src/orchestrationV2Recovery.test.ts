import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { preserveRunRecovery, runRecoveryRows } from "./orchestrationV2Recovery.ts";
import { RunId } from "@t3tools/contracts";

describe("run recovery records", () => {
  it("labels every recovery state without treating a queued continuation as resumed", () => {
    const recovery = {
      status: "reconciling" as const,
      updatedAt: DateTime.makeUnsafe("2026-11-09T08:52:00Z"),
      unknownCallIds: ["call-1"],
      childAgentIds: ["child-1"],
      pendingRequestIds: ["request-1"],
    };
    const rows = runRecoveryRows([
      { id: RunId.make("run-0"), ordinal: 0 },
      { id: RunId.make("run-1"), ordinal: 1, recovery },
      { id: RunId.make("run-2"), ordinal: 2, recovery: { ...recovery, status: "resumed" } },
      { id: RunId.make("run-3"), ordinal: 3, recovery: { ...recovery, status: "stopped_by_user" } },
    ]);
    expect(rows.map((row) => row.label)).toEqual(["Reconciling", "Resumed", "Stopped by you"]);
    expect(rows[0]).toMatchObject({ unknownCalls: 1, children: 1, pendingRequests: 1 });
  });
  it("preserves newer recovery and explicit stops across stale lifecycle updates", () => {
    const first = {
      status: "reconciling" as const,
      updatedAt: DateTime.makeUnsafe("2026-11-09T08:52:00Z"),
      unknownCallIds: ["call-1"],
      childAgentIds: [],
      pendingRequestIds: [],
    };
    const stopped = {
      ...first,
      status: "stopped_by_user" as const,
      updatedAt: DateTime.makeUnsafe("2026-11-09T08:53:00Z"),
    };
    expect(preserveRunRecovery(first, undefined)).toEqual(first);
    expect(preserveRunRecovery(stopped, first)).toEqual(stopped);
    expect(
      preserveRunRecovery(stopped, {
        ...first,
        updatedAt: DateTime.makeUnsafe("2026-11-09T08:54:00Z"),
      }),
    ).toEqual(stopped);
    expect(preserveRunRecovery(first, stopped)).toEqual(stopped);
  });
});
