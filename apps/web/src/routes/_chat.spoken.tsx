import { useGT } from "gt-react";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { createFileRoute } from "@tanstack/react-router";
import type { EnvironmentId, SpokenLine } from "@t3tools/contracts";
import { SpokenPage } from "../components/spoken/SpokenPage";
import { SidebarInset, useSidebarVisibility } from "../components/ui/sidebar";
import { useQuietThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { spokenCommand, spokenView, useSpokenWaiting } from "../state/spoken";
import { useAtomCommand } from "../state/use-atom-command";
import { randomUUID } from "~/lib/utils";

export const Route = createFileRoute("/_chat/spoken")({ component: SpokenRoute });

function SpokenRoute() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    <SidebarInset>
      {environmentId && <EnvironmentRoom key={environmentId} environmentId={environmentId} />}
    </SidebarInset>
  );
}

function EnvironmentRoom({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const waiting = useSpokenWaiting((state) => state.entries);
  const visibleSidebar = useSidebarVisibility();
  const [history, setHistory] = useState<{ before: number; saved: readonly SpokenLine[] }>();
  const view = useEnvironmentQuery(spokenView({ environmentId, input: { mode: "live" } }));
  const older = useEnvironmentQuery(
    history
      ? spokenView({ environmentId, input: { mode: "history", before: history.before } })
      : null,
  );
  const command = useAtomCommand(spokenCommand);
  const allowed = useAtomValue(spokenCommand.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const room = view.data?.room;
  if (!room)
    return (
      <section className="px-4 py-3 pl-(--workspace-titlebar-content-left)">
        <h1 className="text-xl font-semibold">{gt`Spoken`}</h1>
        <p role="status">
          {view.isPending ? gt`Connecting to the Deck…` : gt`The Deck is not answering.`}
        </p>
      </section>
    );
  const page = history ? older.data?.room : room;
  // Deck appends catch-up sources after the chronological page.
  const before = page?.has_more ? page.messages[0]?.arrived : undefined;
  const saved = [...(history?.saved ?? []), ...(older.data?.room?.messages ?? [])];
  const messages = new Map([...saved, ...room.messages].map((line) => [line.id, line]));
  return (
    <SpokenPage
      waiting={waiting}
      threads={threads}
      room={{ ...room, messages: [...messages.values()] }}
      insetTitle={!visibleSidebar}
      error={
        error
          ? gt`The Deck did not confirm that action.`
          : history && older.data?.available === false
            ? gt`The Deck is not answering.`
            : undefined
      }
      earlier={
        history && older.data?.available === false
          ? older.refresh
          : before === undefined
            ? undefined
            : () => setHistory({ before, saved: [...messages.values()] })
      }
      disabled={!allowed || !view.data?.writable || busy}
      send={async (action) => {
        setBusy(true);
        try {
          const result = await command({
            environmentId,
            input: { ...action, request_id: randomUUID() },
          });
          setError(result._tag !== "Success" || !result.value);
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}
