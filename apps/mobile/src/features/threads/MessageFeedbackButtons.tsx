import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  MessageFeedback,
  MessageFeedbackSetInput,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, Text, View, type ColorValue } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { SymbolView } from "../../components/ui/AppSymbol";
import { messageFeedbackEnvironment } from "../../state/messageFeedback";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { uuidv4 } from "../../lib/uuid";

export function MessageFeedbackButtons(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly iconColor: ColorValue;
  readonly buttonSize: number;
  readonly iconSize: number;
}) {
  const query = useEnvironmentQuery(
    messageFeedbackEnvironment.list({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, messageId: props.messageId },
    }),
  );
  const allowed = useAtomValue(messageFeedbackEnvironment.set.permissionAtom(props.environmentId));
  const setFeedback = useAtomCommand(messageFeedbackEnvironment.set, { reportFailure: false });
  const [saved, setSaved] = useState<MessageFeedback | null>(null);
  const [pending, setPending] = useState<MessageFeedbackSetInput | null>(null);
  const [busy, setBusy] = useState(false);
  const feedback = saved ?? query.data?.items[0]?.feedback;
  const disabled = !allowed || busy || !query.isSuccess;
  const submit = async (input: MessageFeedbackSetInput) => {
    setBusy(true);
    setPending(input);
    const result = await setFeedback({ environmentId: props.environmentId, input });
    setBusy(false);
    if (result._tag !== "Success") return;
    setSaved(result.value);
    setPending(null);
    query.refresh();
  };
  const change = (vote: MessageFeedback["vote"], comment?: string) =>
    void submit({
      requestId: uuidv4(),
      threadId: props.threadId,
      messageId: props.messageId,
      vote,
      comment: comment ?? feedback?.comment ?? "",
    });
  return (
    <View className="flex-row items-center gap-1">
      {(["up", "down"] as const).map((vote) => (
        <Pressable
          key={vote}
          accessibilityRole="button"
          accessibilityLabel={vote === "up" ? "Thumbs up" : "Thumbs down"}
          accessibilityState={{
            selected: feedback?.vote === vote,
            disabled: disabled || pending !== null,
          }}
          disabled={disabled || pending !== null}
          hitSlop={6}
          style={{ width: props.buttonSize, height: props.buttonSize }}
          className={
            feedback?.vote === vote
              ? "items-center justify-center rounded bg-secondary"
              : "items-center justify-center"
          }
          onPress={() => change(feedback?.vote === vote ? null : vote)}
        >
          <SymbolView
            name={vote === "up" ? "hand.thumbsup" : "hand.thumbsdown"}
            size={props.iconSize}
            tintColor={props.iconColor}
          />
        </Pressable>
      ))}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Add feedback comment"
        disabled={disabled || pending !== null}
        hitSlop={6}
        style={{ width: props.buttonSize, height: props.buttonSize }}
        className="items-center justify-center"
        onPress={() =>
          Dialog.prompt({
            title: "Optional feedback",
            initialValue: feedback?.comment ?? "",
            confirmText: "Save comment",
            onConfirm: (comment) => change(feedback?.vote ?? null, comment),
          })
        }
      >
        <SymbolView name="text.bubble" size={props.iconSize} tintColor={props.iconColor} />
      </Pressable>
      {pending && !busy ? (
        <Pressable accessibilityRole="button" onPress={() => void submit(pending)}>
          <Text>Retry saving feedback</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
