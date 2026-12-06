import { EnvironmentId, ThreadId, type OtisNode } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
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
    <span className="block min-w-0 truncate" title={detail ? title + "\n" + detail : title}>
      {title}
    </span>
  );
}
