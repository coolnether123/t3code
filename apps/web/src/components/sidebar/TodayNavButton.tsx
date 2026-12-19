import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { inSorting } from "@t3tools/client-runtime/state/today";
import { useGT } from "gt-react";
import { CalendarCheck2Icon } from "lucide-react";
import { useEffect } from "react";
import { serverEnvironment } from "../../state/server";
import { useTodaySnapshot, webTodayController } from "../../state/today";

export function TodayNavButton({
  environmentId,
  isActive = false,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly isActive?: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.today.permissionAtom(environmentId));
  const snapshot = useTodaySnapshot(environmentId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- warms the Today client cache when the primary environment connects so opening /today renders immediately
  useEffect(() => {
    if (!allowed) return;
    webTodayController.prefetch(environmentId);
  }, [allowed, environmentId]);

  if (!allowed) return null;

  const warmed = snapshot.Personal.loadedAt !== null || snapshot.Work.loadedAt !== null;
  const openCount = warmed
    ? snapshot.Personal.rows.filter((row) => !inSorting(row)).length +
      snapshot.Work.rows.filter((row) => !inSorting(row)).length
    : null;

  const warmOnIntent = () => {
    webTodayController.prefetch(environmentId);
  };

  return (
    <div className="px-1 pb-1">
      <button
        type="button"
        aria-current={isActive ? "page" : undefined}
        className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium hover:bg-accent ${
          isActive ? "bg-accent text-accent-foreground" : ""
        }`}
        onPointerEnter={warmOnIntent}
        onFocus={warmOnIntent}
        onClick={onOpen}
      >
        <span className="flex min-w-0 items-center gap-2">
          <CalendarCheck2Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{gt`Today`}</span>
        </span>
        {openCount !== null && openCount > 0 && (
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
            {openCount}
          </span>
        )}
      </button>
    </div>
  );
}
