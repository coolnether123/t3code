import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import type {
  MessageFeedback,
  MessageFeedbackSetInput,
  MessageId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { MessageSquareIcon, ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { useState } from "react";
import { newMessageId } from "~/lib/utils";
import { messageFeedbackEnvironment } from "~/state/messageFeedback";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Textarea } from "../ui/textarea";

export function MessageFeedbackButtons({
  threadRef,
  messageId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    messageFeedbackEnvironment.list({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, messageId },
    }),
  );
  const allowed = useAtomValue(
    messageFeedbackEnvironment.set.permissionAtom(threadRef.environmentId),
  );
  const setFeedback = useAtomCommand(messageFeedbackEnvironment.set, { reportFailure: false });
  const [saved, setSaved] = useState<MessageFeedback | null>(null);
  const [pending, setPending] = useState<MessageFeedbackSetInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const feedback = saved ?? query.data?.items[0]?.feedback;
  const disabled = !allowed || busy || !query.isSuccess;

  const submit = async (input: MessageFeedbackSetInput) => {
    setBusy(true);
    setPending(input);
    const result = await setFeedback({ environmentId: threadRef.environmentId, input });
    setBusy(false);
    if (result._tag !== "Success") return;
    setSaved(result.value);
    setPending(null);
    query.refresh();
  };
  const change = (vote: MessageFeedback["vote"], comment?: string) =>
    void submit({
      requestId: newMessageId(),
      threadId: threadRef.threadId,
      messageId,
      vote,
      comment: comment ?? feedback?.comment ?? "",
    });

  return (
    <>
      <Button
        type="button"
        size="icon-xs"
        variant={feedback?.vote === "up" ? "secondary" : "ghost"}
        aria-label={gt`Thumbs up`}
        aria-pressed={feedback?.vote === "up"}
        disabled={disabled || pending !== null}
        onClick={() => change(feedback?.vote === "up" ? null : "up")}
      >
        <ThumbsUpIcon className="size-3" />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant={feedback?.vote === "down" ? "secondary" : "ghost"}
        aria-label={gt`Thumbs down`}
        aria-pressed={feedback?.vote === "down"}
        disabled={disabled || pending !== null}
        onClick={() => change(feedback?.vote === "down" ? null : "down")}
      >
        <ThumbsDownIcon className="size-3" />
      </Button>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant={feedback?.comment ? "secondary" : "ghost"}
              aria-label={gt`Add feedback comment`}
              disabled={disabled || pending !== null}
              onClick={() => setDraft(feedback?.comment ?? "")}
            />
          }
        >
          <MessageSquareIcon className="size-3" />
        </PopoverTrigger>
        <PopoverPopup width="md" align="start">
          <div className="flex flex-col gap-2">
            <label htmlFor={`feedback-${messageId}`}>{gt`Optional feedback`}</label>
            <Textarea
              id={`feedback-${messageId}`}
              value={draft}
              maxLength={8000}
              rows={3}
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                disabled={disabled || pending !== null}
                onClick={() => {
                  change(feedback?.vote ?? null, draft);
                  setOpen(false);
                }}
              >{gt`Save comment`}</Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
      {pending && !busy ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => void submit(pending)}
        >{gt`Retry saving feedback`}</Button>
      ) : null}
      <span role="status" className="sr-only">
        {busy
          ? gt`Saving feedback`
          : pending
            ? gt`Feedback not saved yet`
            : saved
              ? gt`Feedback saved`
              : ""}
      </span>
    </>
  );
}
