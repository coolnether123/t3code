import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export function OtisChat({
  environmentId,
  isActive = false,
  onOpen,
  onResolvedThreadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly isActive?: boolean;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onResolvedThreadId?: (threadId: ThreadId | null) => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.openOtis.permissionAtom(environmentId));
  const open = useAtomCommand(serverEnvironment.openOtis);
  const [missing, setMissing] = useState(false);
  const [pending, setPending] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server-pinned Otis #1 thread ID for this environment so the sidebar can hide it
  useEffect(() => {
    if (!allowed) {
      onResolvedThreadId?.(null);
      return;
    }
    let cancelled = false;
    void open({ environmentId, input: { create: false } }).then((result) => {
      if (!cancelled && result._tag === "Success") {
        onResolvedThreadId?.(result.value);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [allowed, environmentId, onResolvedThreadId, open]);

  async function select(create: boolean) {
    setPending(true);
    try {
      const result = await open({ environmentId, input: { create } });
      if (result._tag === "Success") {
        onResolvedThreadId?.(result.value);
        setMissing(result.value === null);
        if (result.value !== null) onOpen(result.value);
      }
    } finally {
      setPending(false);
    }
  }
  if (!allowed) return null;
  return (
    <div className="px-1 pb-1">
      <button
        type="button"
        disabled={pending}
        aria-current={isActive ? "page" : undefined}
        className={`w-full rounded-md px-2 py-1.5 text-left text-sm font-medium hover:bg-accent ${
          isActive ? "bg-accent text-accent-foreground" : ""
        }`}
        onClick={() => void select(false)}
      >
        {gt`Otis #1`}
      </button>
      {missing && (
        <div className="space-y-2 p-2 text-xs">
          <p>{gt`Create an Otis #1 chat in A:\\Dev with full access?`}</p>
          <Button
            size="sm"
            disabled={pending}
            onClick={() => void select(true)}
          >{gt`Create chat`}</Button>
          <Button size="sm" variant="ghost" onClick={() => setMissing(false)}>{gt`Cancel`}</Button>
        </div>
      )}
    </div>
  );
}
