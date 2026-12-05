import type { OrchestrationV2Run } from "@t3tools/contracts";
import { runRecoveryRows } from "@t3tools/shared/orchestrationV2Recovery";

export function RunRecoveryStatus({ runs }: { readonly runs: ReadonlyArray<OrchestrationV2Run> }) {
  const rows = runRecoveryRows(runs);
  if (rows.length === 0) return null;
  return (
    <details className="border-b border-border/60 px-4 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer">Run recovery · {rows.at(-1)?.label}</summary>
      <ul aria-label="Run recovery status" className="mt-2 max-h-40 space-y-1 overflow-y-auto">
        {rows.map((row) => (
          <li key={row.runId}>
            Run {row.ordinal} · {row.label}
            {row.status === "reconciling"
              ? ` · ${row.unknownCalls} unknown calls, ${row.children} children, ${row.pendingRequests} held requests`
              : ""}
          </li>
        ))}
      </ul>
      <p className="mt-2">
        Unknown results must be checked against receipts before repeating a call. Existing approvals
        and security holds still apply.
      </p>
    </details>
  );
}
