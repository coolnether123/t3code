import { msg, useGT } from "gt-react";
import type { OrchestrationV2ThreadTranscript, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState } from "react";
import { m } from "../i18n/messages";
import { useThreadActions } from "../hooks/useThreadActions";
import { orchestrationEnvironment } from "../state/orchestration";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import ChatMarkdown from "./ChatMarkdown";

export function ArchivedChatView({
  threadRef,
  title,
}: {
  threadRef: ScopedThreadRef;
  title: string;
}) {
  const gt = useGT();
  const transcript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const { unarchiveThread } = useThreadActions();
  const [content, setContent] = useState<OrchestrationV2ThreadTranscript | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const loadTranscript = useEffectEvent(() =>
    transcript({ environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId } }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the full archived transcript without mounting a composer or chat mutation keybindings
  useEffect(() => {
    let active = true;
    void loadTranscript().then((result) => {
      if (!active) return;
      if (result._tag === "Success") setContent(result.value);
      else setError(m(msg`Could not load this archived chat.`));
    });
    return () => {
      active = false;
    };
  }, []);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-3 border-b p-4">
        <div>
          <h1>{title}</h1>
          <p className="text-sm text-muted-foreground">{gt`Archived chat. Read-only until restored.`}</p>
        </div>
        <Button
          disabled={restoring}
          onClick={async () => {
            setRestoring(true);
            const result = await unarchiveThread(threadRef);
            setRestoring(false);
            if (result._tag === "Failure") setError(gt`Could not restore this chat.`);
          }}
        >{gt`Restore`}</Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {error ? <p role="alert">{error}</p> : null}
        {content === null && !error ? <p>{gt`Loading archived chat...`}</p> : null}
        {content?.items.map(({ item, sourceThreadId, sourceItemId }) =>
          item.type === "user_message" || item.type === "assistant_message" ? (
            <article key={`${sourceThreadId}:${sourceItemId}`} className="mb-6">
              <h2 className="mb-2 text-sm text-muted-foreground">
                {item.type === "user_message" ? gt`You` : gt`Agent`}
              </h2>
              <ChatMarkdown
                text={item.text}
                cwd={undefined}
                environmentId={threadRef.environmentId}
              />
            </article>
          ) : null,
        )}
      </div>
    </div>
  );
}
