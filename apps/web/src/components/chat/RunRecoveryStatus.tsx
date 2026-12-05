import { useGT } from "gt-react";
import type { OrchestrationV2Run } from "@t3tools/contracts";
import { runRecoveryRows } from "@t3tools/shared/orchestrationV2Recovery";

export function RunRecoveryStatus({ runs }: { readonly runs: ReadonlyArray<OrchestrationV2Run> }) {
  const gt = useGT();
  const rows = runRecoveryRows(runs);
  if (rows.length === 0) return null;
  return (
    <details className="border-b border-border/60 px-4 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer">{gt`Run recovery · ${{ label: rows.at(-1)?.label }}`}</summary>
      <ul aria-label={gt`Run recovery status`} className="mt-2 max-h-40 space-y-1 overflow-y-auto">
        {rows.map((row) => (
          <li key={row.runId}>
            {gt`Run ${{ ordinal: row.ordinal }} · ${{ label: row.label }}`}
            {row.status === "reconciling"
              ? gt` · ${{ unknownCalls: row.unknownCalls }} unknown calls, ${{ children: row.children }} children, ${{ pendingRequests: row.pendingRequests }} held requests`
              : ""}
          </li>
        ))}
      </ul>
      <p className="mt-2">{gt`Unknown results must be checked against receipts before repeating a call. Existing approvals and security holds still apply.`}</p>
    </details>
  );
}
