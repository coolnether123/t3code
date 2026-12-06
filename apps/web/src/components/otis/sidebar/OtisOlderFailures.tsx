import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useRef, useState } from "react";
import { randomUUID } from "~/lib/utils";
import { runFleetAction } from "./fleetData";

export function OtisOlderFailures({
  environmentId,
  nodeIds,
  depth,
  open,
  onToggle,
}: {
  environmentId: EnvironmentId;
  nodeIds: readonly string[];
  depth: number;
  open: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const requests = useRef(new Map<string, string>());
  const Chevron = open ? ChevronDown : ChevronRight;

  async function dismiss() {
    if (sending) return;
    setSending(true);
    setFailed(false);
    for (const nodeId of nodeIds) {
      const requestId = requests.current.get(nodeId) ?? randomUUID();
      requests.current.set(nodeId, requestId);
      try {
        const receipt = await runFleetAction(environmentId, { type: "seen", nodeId, requestId });
        if ("accepted" in receipt && !receipt.accepted) setFailed(true);
      } catch {
        setFailed(true);
      }
    }
    setSending(false);
  }

  const label =
    nodeIds.length === 1 ? gt`1 older failure` : gt`${{ count: nodeIds.length }} older failures`;
  return (
    <div style={{ paddingInlineStart: Math.min(depth, 4) * 12 }}>
      <div className="flex items-center">
        <button
          type="button"
          data-fleet-link=""
          className="min-w-0 flex-1 whitespace-nowrap text-muted-foreground"
          aria-expanded={open}
          onClick={onToggle}
        >
          <Chevron size={14} />
          {label}
        </button>
        <button
          type="button"
          data-fleet-action=""
          className="shrink-0 px-2 text-xs"
          aria-label={gt`Dismiss older failures`}
          disabled={sending}
          onClick={() => void dismiss()}
        >
          {gt`Dismiss`}
        </button>
      </div>
      {failed && (
        <p role="alert" className="px-2 text-xs text-destructive">
          {gt`Otis could not dismiss every older failure. Try again.`}
        </p>
      )}
    </div>
  );
}
