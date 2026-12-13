import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export function OtisChat({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.openOtis.permissionAtom(environmentId));
  const open = useAtomCommand(serverEnvironment.openOtis);
  const [missing, setMissing] = useState(false);
  const [pending, setPending] = useState(false);
  async function select(create: boolean) {
    setPending(true);
    try {
      const result = await open({ environmentId, input: { create } });
      if (result._tag === "Success") {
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
        className="w-full rounded-md px-2 py-1.5 text-left text-sm font-medium hover:bg-sidebar-accent"
        onClick={() => void select(false)}
      >
        Otis
      </button>
      {missing && (
        <div className="space-y-2 p-2 text-xs">
          <p>{gt`Create an Otis chat in A:\\Dev with full access and Claude Opus 5.5 on high effort?`}</p>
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
