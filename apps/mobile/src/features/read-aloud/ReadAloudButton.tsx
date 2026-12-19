import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import {
  readAloudButtonAction,
  resolveEffectiveReadAloudSettings,
  type ReadAloudHighlight,
} from "@t3tools/client-runtime/read-aloud";
import { useEnvironments } from "../../state/environments";
import { readAloudController, warmReadAloud } from "./playback";
import { useReadAloudSettings } from "./useReadAloudSettings";

/**
 * The block and word being read in message `id` (the button's id), as markdown ranges of the
 * text that message renders plus text cues, or null while another message or none is read.
 */
export function useReadAloudHighlight(id: string): ReadAloudHighlight | null {
  return useSyncExternalStore(readAloudController.subscribeHighlight, () => {
    const highlight = readAloudController.getHighlight();
    return highlight?.id === id ? highlight : null;
  });
}

/** Shows `title` and the error when reading message `id` failed. */
export function alertReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error") Dialog.alert(title, result.error);
}

export function ReadAloudButton({
  id,
  text,
  environmentId,
  buttonSize,
  iconSize,
}: {
  id: string;
  text: string;
  environmentId?: EnvironmentId | null | undefined;
  buttonSize: number;
  iconSize: number;
}) {
  const settings = useReadAloudSettings();
  const { environments } = useEnvironments();
  const fallbackEnvironmentId = environmentId ?? environments[0]?.environmentId ?? null;
  const effectiveSettings = resolveEffectiveReadAloudSettings(settings, fallbackEnvironmentId);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while replies are on screen hides its startup from the first click.
  useEffect(() => warmReadAloud(effectiveSettings), [effectiveSettings]);
  const gt = useGT();
  if (effectiveSettings.provider === "off") return null;
  const action = readAloudButtonAction(state, id);
  const active = action !== "read";
  const isLoading = state.id === id && state.status === "loading";
  const isReady = state.id === id && state.status === "ready";
  const label =
    action === "cancel"
      ? gt`Cancel speech generation`
      : action === "stop"
        ? gt`Stop reading`
        : action === "play"
          ? gt`Play ready audio`
          : action === "resume"
            ? gt`Resume reading`
            : gt`Read aloud`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, busy: isLoading }}
      className="items-center justify-center"
      style={{ width: buttonSize, height: buttonSize }}
      onPress={async () => {
        await readAloudController.toggle(id, text, effectiveSettings);
        alertReadAloudError(id, gt`Could not read aloud`);
      }}
    >
      {isLoading ? (
        <AppActivityIndicator size="small" colorClassName="accent-foreground" />
      ) : isReady ? (
        <SymbolView name="play.fill" size={iconSize} tintColorClassName="accent-foreground" />
      ) : (
        <SymbolView
          name="speaker.wave.2"
          size={iconSize}
          tintColorClassName={active ? "accent-foreground" : "accent-foreground-secondary"}
        />
      )}
    </Pressable>
  );
}
