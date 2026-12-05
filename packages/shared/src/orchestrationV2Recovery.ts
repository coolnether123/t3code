import type { OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type Recovery = OrchestrationV2Run["recovery"];

/** Lifecycle effects may have read a run before its recovery or Stop was recorded. */
export function preserveRunRecovery(current: Recovery, next: Recovery): Recovery {
  if (current === undefined) return next;
  if (
    current.status === "stopped_by_user" ||
    next === undefined ||
    DateTime.isGreaterThan(current.updatedAt, next.updatedAt)
  )
    return current;
  return next;
}

export function runRecoveryRows(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "recovery">>,
) {
  return runs.flatMap((run) =>
    run.recovery === undefined
      ? []
      : [
          {
            runId: run.id,
            ordinal: run.ordinal,
            status: run.recovery.status,
            label:
              run.recovery.status === "stopped_by_user"
                ? "Stopped by you"
                : run.recovery.status === "reconciling"
                  ? "Reconciling"
                  : "Resumed",
            unknownCalls: run.recovery.unknownCallIds.length,
            children: run.recovery.childAgentIds.length,
            pendingRequests: run.recovery.pendingRequestIds.length,
          },
        ],
  );
}
