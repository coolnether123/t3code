import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent } from "react";

import { ComposerPendingApprovalActions } from "~/components/chat/ComposerPendingApprovalActions";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTitle } from "~/components/ui/popover";
import { Textarea } from "~/components/ui/textarea";
import { newMessageId } from "~/lib/utils";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

export function sidebarWaiting(thread: EnvironmentThreadShell) {
  const request = thread.source.pendingRuntimeRequest;
  if (request?.kind === "dynamic_tool_call" || request?.kind === "auth_refresh") return null;
  if (request) {
    return {
      kind: "request" as const,
      id: request.id,
      text: request.text,
      userOnly: request.userOnly,
    };
  }
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
    return { kind: "request" as const, id: undefined, text: undefined, userOnly: undefined };
  }
  const question = thread.source.waitingQuestion;
  return question ? { kind: "message" as const, id: question.id, text: question.text } : null;
}

type Waiting = NonNullable<ReturnType<typeof sidebarWaiting>>;

export function useSidebarAnswerAnchor(enabled: boolean) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keepOpen = useRef(false);
  const pointerInside = useRef(false);
  const restoringFocus = useRef(false);

  const cancelClose = () => clearTimeout(timer.current);
  const close = (restore = false) => {
    cancelClose();
    if (restore && anchor && popup.current?.contains(document.activeElement)) {
      restoringFocus.current = true;
      anchor.focus({ preventScroll: true });
      restoringFocus.current = false;
    }
    setAnchor(null);
    keepOpen.current = false;
    pointerInside.current = false;
  };
  const scheduleClose = () => {
    cancelClose();
    timer.current = setTimeout(() => {
      if (
        !keepOpen.current &&
        !pointerInside.current &&
        !popup.current?.contains(document.activeElement)
      ) {
        setAnchor(null);
      }
    }, 400);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the pointer timer when its sidebar row unmounts
  useEffect(() => () => clearTimeout(timer.current), []);

  return {
    anchor: enabled ? anchor : null,
    popup,
    close,
    setKeepOpen(value: boolean) {
      keepOpen.current = value;
    },
    enterPopup() {
      pointerInside.current = true;
      cancelClose();
    },
    leavePopup() {
      pointerInside.current = false;
      scheduleClose();
    },
    open(element: HTMLElement) {
      if (!enabled || restoringFocus.current) return;
      cancelClose();
      if (anchor === null) keepOpen.current = false;
      setAnchor(element);
    },
    scheduleClose,
    onRowKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (!anchor || event.target !== event.currentTarget) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      } else if (event.key === "Tab" && !event.shiftKey) {
        const first =
          popup.current?.querySelector<HTMLElement>("textarea:not(:disabled)") ??
          popup.current?.querySelector<HTMLElement>("button[data-answer-action]:not(:disabled)") ??
          popup.current?.querySelector<HTMLElement>("button:not(:disabled)");
        if (first) {
          event.preventDefault();
          first.focus();
        }
      }
    },
  };
}

type AnswerAnchor = ReturnType<typeof useSidebarAnswerAnchor>;

function QuestionText({ text }: { text: string }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const isLong = text.length > 220;
  return (
    <div className="flex flex-col items-start gap-1">
      <p className="text-sm whitespace-pre-wrap wrap-anywhere">
        {expanded || !isLong ? text : text.slice(0, 220).trimEnd() + "…"}
      </p>
      {isLong ? (
        <Button size="xs" variant="ghost" onClick={() => setExpanded(!expanded)}>
          {expanded ? gt`Show less` : gt`Show more`}
        </Button>
      ) : null}
    </div>
  );
}

function AnswerField({
  thread,
  field,
  label,
  text,
  disabled,
  onTextChange,
  onEnter,
  onVoiceActivity,
}: {
  thread: EnvironmentThreadShell;
  field: string;
  label: string;
  text: string;
  disabled: boolean;
  onTextChange: (text: string) => void;
  onEnter: () => void;
  onVoiceActivity: (active: boolean) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const speech = useTextFieldSpeech({
    environmentId: thread.environmentId,
    projectId: thread.projectId,
    ownerKey: JSON.stringify(["sidebar-answer", thread.environmentId, thread.id, field]),
    label: thread.title,
    text,
    textareaRef,
    onTextChange,
    disabled,
  });
  const voiceActive = speech.setup.open || speech.state.phase !== "idle";
  const reportVoiceActivity = useEffectEvent(onVoiceActivity);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the popup must stay open until dictation transcribes into the field
  useEffect(() => {
    reportVoiceActivity(voiceActive);
    return () => reportVoiceActivity(false);
  }, [voiceActive]);

  return (
    <div className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <Textarea
          ref={textareaRef}
          aria-label={label}
          disabled={disabled}
          size="sm"
          rows={2}
          value={text}
          onChange={(event) => onTextChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onEnter();
          }}
        />
      </div>
      <TextFieldSpeechControls speech={speech} disabled={disabled} />
    </div>
  );
}

export function SidebarAnswerPopover({
  anchor,
  thread,
  waiting,
  onOpenChat,
}: {
  anchor: AnswerAnchor;
  thread: EnvironmentThreadShell;
  waiting: Waiting;
  onOpenChat: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { environmentId, id: threadId } = thread;
  const requestRef = scopeThreadRef(environmentId, threadId);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(requestRef));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [text, setText] = useState("");
  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const submitting = useRef(false);
  const draftPresent = useRef(false);
  const voiceFields = useRef(new Set<string>());
  const updateKeepOpen = () => {
    anchor.setKeepOpen(draftPresent.current || submitting.current || voiceFields.current.size > 0);
  };
  const updateText = (value: string) => {
    draftPresent.current = value.length > 0;
    updateKeepOpen();
    setText(value);
  };
  const updateAnswer = (id: string, value: PendingUserInputDraftAnswer) => {
    const next = { ...answers, [id]: value };
    draftPresent.current = Object.values(next).some(
      (draft) => draft.customAnswer?.length || draft.selectedOptionValues?.length,
    );
    updateKeepOpen();
    setAnswers(next);
  };
  const run = async (send: () => Promise<{ _tag: string }>) => {
    if (submitting.current || !canOperate) return;
    submitting.current = true;
    updateKeepOpen();
    setFailed(false);
    setSending(true);
    try {
      if ((await send())._tag === "Success") {
        anchor.close(true);
      } else {
        setFailed(true);
      }
    } finally {
      submitting.current = false;
      updateKeepOpen();
      setSending(false);
    }
  };
  const approval =
    waiting.kind === "request" && !waiting.userOnly
      ? requests?.approvals.find(
          (item) => waiting.id === undefined || item.requestId === waiting.id,
        )
      : undefined;
  const input =
    waiting.kind === "request" && !waiting.userOnly
      ? requests?.userInputs.find(
          (item) => waiting.id === undefined || item.requestId === waiting.id,
        )
      : undefined;
  const questions = input?.questions ?? [];
  const draftFor = (question: (typeof questions)[number]) =>
    Object.hasOwn(answers, question.id)
      ? answers[question.id]
      : question.initialAnswer === undefined
        ? undefined
        : { customAnswer: question.initialAnswer };
  const userInputAnswers = questions.map((question) => ({
    id: question.id,
    required: question.required !== false,
    value: resolvePendingUserInputAnswer(question, draftFor(question)),
  }));
  const canAnswerInput = input !== undefined && input.responseCapability !== "not_resumable";
  const canApprove = approval?.responseCapability === "live";
  const canWrite = waiting.kind === "message" || (canApprove && approval.supportsFeedback);
  const ready = canAnswerInput
    ? userInputAnswers.every((answer) => !answer.required || answer.value !== null)
    : canWrite && text.trim().length > 0;
  const sendApproval = (decision: ProviderApprovalDecision, feedback?: string) => {
    if (!canApprove) return Promise.resolve();
    return run(() =>
      respondToApproval({
        environmentId,
        input: {
          threadId,
          requestId: approval.requestId,
          decision,
          ...(feedback === undefined ? {} : { feedback }),
        },
      }),
    );
  };
  const send = () => {
    if (!ready) return;
    if (canAnswerInput) {
      void run(() =>
        respondToUserInput({
          environmentId,
          input: {
            threadId,
            requestId: input.requestId,
            answers: Object.fromEntries(
              userInputAnswers.flatMap(({ id, value }) => (value === null ? [] : [[id, value]])),
            ),
          },
        }),
      );
    } else if (waiting.kind === "message") {
      void run(() =>
        startTurn({
          environmentId,
          input: {
            threadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: text.trim(),
              attachments: [],
            },
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            modelSelection: thread.modelSelection,
            dispatchMode: threadRuntimeIsActive(thread.runtime) ? "queue" : "auto",
            createdAt: new Date().toISOString(),
          },
        }),
      );
    } else {
      void sendApproval("decline", text.trim());
    }
  };
  const prompt = waiting.text ?? approval?.detail ?? approval?.reason;
  const replyLabel = waiting.kind === "message" ? gt`Reply` : gt`Answer`;
  const disabled = !canOperate || sending;
  const voiceActivity = (field: string, active: boolean) => {
    if (active) voiceFields.current.add(field);
    else voiceFields.current.delete(field);
    updateKeepOpen();
  };

  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        if (!open && details.reason === "escape-key") anchor.close(true);
        if (!open && details.reason === "outside-press" && !draftPresent.current) anchor.close();
      }}
    >
      <PopoverPopup
        ref={anchor.popup}
        anchor={anchor.anchor}
        side="right"
        align="start"
        sideOffset={6}
        width="md"
        initialFocus={false}
        finalFocus={false}
        onPointerEnter={anchor.enterPopup}
        onPointerLeave={anchor.leavePopup}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) anchor.scheduleClose();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          anchor.close(true);
        }}
      >
        <div className="flex flex-col gap-3">
          <PopoverTitle>{thread.title}</PopoverTitle>
          {prompt && questions.length === 0 ? <QuestionText text={prompt} /> : null}
          {canAnswerInput
            ? questions.map((question) => (
                <div key={question.id} className="flex flex-col gap-2">
                  <QuestionText text={question.question} />
                  {question.options.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {question.options.map((option) => {
                        const value = option.value ?? option.label;
                        const selected = isPendingUserInputOptionSelected(
                          question,
                          draftFor(question),
                          value,
                        );
                        return (
                          <Button
                            key={value}
                            data-answer-action
                            size="sm-multiline"
                            variant={selected ? "default" : "outline"}
                            aria-pressed={selected}
                            title={option.description}
                            disabled={disabled}
                            onClick={() =>
                              updateAnswer(
                                question.id,
                                togglePendingUserInputOptionSelection(
                                  question,
                                  draftFor(question),
                                  value,
                                ),
                              )
                            }
                          >
                            {option.label}
                          </Button>
                        );
                      })}
                    </div>
                  ) : null}
                  {question.allowCustomAnswer !== false ? (
                    <AnswerField
                      thread={thread}
                      field={question.id}
                      label={question.question}
                      text={draftFor(question)?.customAnswer ?? ""}
                      disabled={disabled}
                      onTextChange={(value) =>
                        updateAnswer(
                          question.id,
                          setPendingUserInputCustomAnswer(question, draftFor(question), value),
                        )
                      }
                      onEnter={send}
                      onVoiceActivity={(active) => voiceActivity(question.id, active)}
                    />
                  ) : null}
                </div>
              ))
            : null}
          {canWrite ? (
            <AnswerField
              thread={thread}
              field="reply"
              label={replyLabel}
              text={text}
              disabled={disabled}
              onTextChange={updateText}
              onEnter={send}
              onVoiceActivity={(active) => voiceActivity("reply", active)}
            />
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {!canAnswerInput && !canWrite && !canApprove ? (
              <Button
                data-answer-action
                size="sm"
                variant="outline"
                onClick={() => onOpenChat(requestRef)}
              >
                {gt`Open chat`}
              </Button>
            ) : null}
            {canApprove ? (
              <ComposerPendingApprovalActions
                environmentId={environmentId}
                requestId={approval.requestId}
                canRespond={canOperate}
                isResponding={sending}
                options={approval.options}
                onRespondToApproval={(_id, decision) => sendApproval(decision)}
              />
            ) : null}
            {canAnswerInput || canWrite ? (
              <Button data-answer-action size="sm" disabled={disabled || !ready} onClick={send}>
                {canApprove ? gt`Decline with feedback` : gt`Send`}
              </Button>
            ) : null}
          </div>
          {failed ? (
            <p role="alert" className="text-sm text-destructive">
              {gt`Reply could not be sent. Try again.`}
            </p>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
