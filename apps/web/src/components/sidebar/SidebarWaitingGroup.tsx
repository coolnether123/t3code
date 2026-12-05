import { useGT } from "gt-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { Badge } from "../ui/badge";
import { projectSectionDropId } from "./projectSections.logic";
import type { WaitingOnYouEntry } from "./waitingOnYou.logic";

function WaitingMark(props: { readonly count: number }) {
  return (
    <Badge variant="warning" size="sm" data-waiting-mark>
      {props.count}
    </Badge>
  );
}

export function SidebarWaitingGroup(props: {
  readonly onOpenSpoken?: (() => void) | undefined;
  readonly entries: readonly WaitingOnYouEntry[];
  readonly onReveal: (entry: WaitingOnYouEntry) => void;
}) {
  const gt = useGT();
  if (props.entries.length === 0 && !props.onOpenSpoken) return null;
  const sections = new Map<string, { entry: WaitingOnYouEntry; count: number }>();
  for (const entry of props.entries) {
    const key = projectSectionDropId(
      scopeProjectRef(entry.thread.environmentId, entry.thread.projectId),
      entry.sectionId,
    );
    const section = sections.get(key);
    if (section) section.count++;
    else sections.set(key, { entry, count: 1 });
  }
  return (
    <li data-waiting-on-you className="border-b border-sidebar-border py-2">
      {props.onOpenSpoken ? (
        <button
          type="button"
          onClick={props.onOpenSpoken}
          className="flex min-h-8 w-full items-center justify-between rounded px-2 text-sm font-medium hover:bg-sidebar-row-hover"
        >
          {gt`Waiting on you `}
          <span className="text-muted-foreground">{gt`Spoken &rsaquo;`}</span>
        </button>
      ) : (
        <div className="px-2 pb-1 text-sm font-medium text-sidebar-foreground">{gt`Waiting on you`}</div>
      )}
      <ul aria-label={gt`Waiting on you`} className="flex flex-col gap-px">
        {Array.from(sections, ([key, { entry, count }]) => (
          <li key={key}>
            <button
              type="button"
              data-waiting-row={key}
              onClick={() => props.onReveal(entry)}
              className="flex min-h-7 w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="min-w-0 flex-1 wrap-anywhere font-medium text-sidebar-foreground">
                {entry.sectionName}
              </span>
              <WaitingMark count={count} />
            </button>
          </li>
        ))}
      </ul>
    </li>
  );
}
