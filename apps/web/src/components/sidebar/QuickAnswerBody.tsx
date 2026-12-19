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
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { ComposerPendingApprovalActions } from "~/components/chat/ComposerPendingApprovalActions";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn, newMessageId } from "~/lib/utils";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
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

export type SidebarWaiting = NonNullable<ReturnType<typeof sidebarWaiting>>;

const EMPTY_PENDING_REQUESTS_ATOM = Atom.make(null).pipe(
  Atom.withLabel("quick-answer-pending-requests:empty"),
);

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
  touchFriendly,
  onTextChange,
  onEnter,
  onVoiceActivity,
}: {
  thread: EnvironmentThreadShell;
  field: string;
  label: string;
  text: string;
  disabled: boolean;
  touchFriendly: boolean;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep parent surfaces open until dictation transcribes into the field
  useEffect(() => {
    reportVoiceActivity(voiceActive);
    return () => reportVoiceActivity(false);
  }, [voiceActive]);

  return (
    <div className="flex items-start gap-1.5">
      <div className="min-w-0 flex-1">
        <TextFieldDictationCover speech={speech}>
          <Textarea
            ref={textareaRef}
            aria-label={label}
            disabled={disabled}
            size="sm"
            rows={2}
            className={touchFriendly ? "min-h-11 sm:min-h-9" : undefined}
            value={text}
            onChange={(event) => onTextChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              onEnter();
            }}
          />
        </TextFieldDictationCover>
      </div>
      <div className={touchFriendly ? "[&_button]:min-h-11 sm:[&_button]:min-h-9" : undefined}>
        <TextFieldSpeechControls speech={speech} disabled={disabled} />
      </div>
    </div>
  );
}

export interface QuickAnswerBodyProps {
  readonly thread: EnvironmentThreadShell;
  readonly waiting: SidebarWaiting;
  readonly onOpenChat?: (ref: ScopedThreadRef) => void;
  readonly onAnswered?: () => void;
  readonly onKeepOpenChange?: (keepOpen: boolean) => void;
  readonly onDraftPresentChange?: (hasDraft: boolean) => void;
  readonly touchFriendly?: boolean;
  readonly showOpenChatFallback?: boolean;
}

export function QuickAnswerBody({
  thread,
  waiting,
  onOpenChat,
  onAnswered,
  onKeepOpenChange,
  onDraftPresentChange,
  touchFriendly = false,
  showOpenChatFallback = true,
}: QuickAnswerBodyProps) {
  const gt = useGT();
  const { environmentId, id: threadId } = thread;
  const requestRef = scopeThreadRef(environmentId, threadId);
  const requests = useAtomValue(
    waiting.kind === "request"
      ? environmentThreadDetails.pendingRequestsAtom(requestRef)
      : EMPTY_PENDING_REQUESTS_ATOM,
  );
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
    onDraftPresentChange?.(draftPresent.current);
    onKeepOpenChange?.(draftPresent.current || submitting.current || voiceFields.current.size > 0);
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
  const run = async (sendAction: () => Promise<{ _tag: string }>) => {
    if (submitting.current || !canOperate) return;
    submitting.current = true;
    updateKeepOpen();
    setFailed(false);
    setSending(true);
    try {
      if ((await sendAction())._tag === "Success") {
        setText("");
        setAnswers({});
        draftPresent.current = false;
        onAnswered?.();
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
            dispatchMode:
              threadRuntimeIsActive(thread.runtime) &&
              thread.runtime?.status !== "waiting" &&
              thread.blockedOnThreadWait !== true
                ? "queue"
                : "auto",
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
  const touchTargetClass = touchFriendly ? "min-h-11 sm:min-h-9" : undefined;

  return (
    <div className="flex flex-col gap-3">
      {prompt && questions.length === 0 ? <QuestionText text={prompt} /> : null}
      {canAnswerInput
        ? questions.map((question) => (
            <div key={question.id} className="flex flex-col gap-2">
              <QuestionText text={question.question} />
              {question.options.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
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
                        className={touchTargetClass}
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
                  touchFriendly={touchFriendly}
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
          touchFriendly={touchFriendly}
          onTextChange={updateText}
          onEnter={send}
          onVoiceActivity={(active) => voiceActivity("reply", active)}
        />
      ) : null}
      <div
        className={cn(
          "flex flex-wrap items-center justify-end gap-2",
          touchFriendly && "[&_button]:min-h-11 sm:[&_button]:min-h-9",
        )}
      >
        {showOpenChatFallback && !canAnswerInput && !canWrite && !canApprove && onOpenChat ? (
          <Button
            data-answer-action
            size="sm"
            variant="outline"
            className={touchTargetClass}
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
          <Button
            data-answer-action
            size="sm"
            className={touchTargetClass}
            disabled={disabled || !ready}
            onClick={send}
          >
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
  );
}
