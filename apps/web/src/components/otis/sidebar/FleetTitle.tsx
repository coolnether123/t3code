import { EnvironmentId, ThreadId, type OtisNode } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useQuietThreadShell } from "~/state/entities";

export function useFleetTitle(node: OtisNode | undefined): string | undefined {
  const chat = node?.title.trim().toLowerCase() === "chat" ? node.chat : null;
  const shell = useQuietThreadShell(
    chat?.host === "t3"
      ? scopeThreadRef(EnvironmentId.make(chat.environmentId), ThreadId.make(chat.threadId))
      : null,
  );
  return shell?.title.trim() || node?.title;
}

export function FleetTitle({ title, detail }: { title: string; detail?: string | null }) {
  return (
    <SharedTooltipTrigger
      render={<span className="block min-w-0 truncate" />}
      label={detail ? title + "\n" + detail : title}
      className="whitespace-pre-line"
    >
      {title}
    </SharedTooltipTrigger>
  );
}
