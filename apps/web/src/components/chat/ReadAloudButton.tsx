import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Loader2Icon, PlayIcon, Volume2Icon } from "lucide-react";
import {
  readAloudButtonAction,
  resolveEffectiveReadAloudSettings,
} from "@t3tools/client-runtime/read-aloud";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { readAloudController, setReadAloudOrigin, warmReadAloud } from "../../speech/readAloud";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";

/** Shows `title` and the error when reading message `id` failed. */
export function toastReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error")
    toastManager.add({ type: "error", title, description: result.error });
}

export function ReadAloudButton({
  id,
  text,
  environmentId,
  threadRef,
}: {
  id: string;
  text: string;
  environmentId?: EnvironmentId | null | undefined;
  threadRef?: ScopedThreadRef | null | undefined;
}) {
  const settings = useClientSettings((value) => value.readAloud);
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
    action === "stop" || action === "cancel"
      ? gt`Stop reading`
      : action === "play"
        ? gt`Play ready audio`
        : action === "resume"
          ? gt`Resume reading`
          : gt`Read aloud`;
  const tooltip =
    action === "cancel"
      ? state.totalChunks
        ? gt`Generating (${{ completed: state.completedChunks ?? 0 }}/${{ total: state.totalChunks }}), click to cancel`
        : gt`Cancel speech generation`
      : state.id === id && state.error
        ? state.error
        : label;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            // The player above the composer shows what is being read; this marks which reply.
            variant={isReady ? "secondary" : active ? "ghost" : "ghost-muted"}
            aria-label={label}
            aria-pressed={active}
            onClick={async () => {
              if (threadRef) {
                setReadAloudOrigin(id, {
                  threadRef,
                  threadTitle: text.trim().slice(0, 80),
                  routeThreadKey: scopedThreadKey(threadRef),
                });
              }
              await readAloudController.toggle(id, text, effectiveSettings);
              toastReadAloudError(id, gt`Could not read aloud`);
            }}
          >
            {isLoading ? (
              <Loader2Icon className="size-3 animate-spin text-primary" />
            ) : isReady ? (
              <PlayIcon className="size-3 fill-current text-success" />
            ) : (
              <Volume2Icon className="size-3" />
            )}
          </Button>
        }
      />
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
