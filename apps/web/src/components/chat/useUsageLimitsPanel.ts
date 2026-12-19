import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { toastManager } from "../ui/toast";
import { usageLimitsBannerItem } from "./ComposerUsageLimits";

const noLiveProvidersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>(null);

/** Keep opened data live. Retain hidden panels during reconnect; clear when quota-spending work resumes. */
export function useUsageLimitsPanel(input: {
  readonly environmentId: EnvironmentId;
  readonly providerEnvironmentId: EnvironmentId | undefined;
  readonly threadKey: string;
  readonly panelKey: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly account: string;
  readonly providerDriver: ServerProvider["driver"] | null;
  readonly supported: boolean;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const {
    environmentId,
    providerEnvironmentId,
    threadKey,
    panelKey,
    providerInstanceId,
    model,
    providerDriver,
    providers,
    sources,
    account,
  } = input;
  const messages = useMessages();
  const [panel, setPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  if (panel !== null && panelKey !== null && panel.key !== panelKey) {
    setPanel(null);
  }
  const openPanel =
    panel !== null && panelKey !== null && panel.key === panelKey ? panel : null;
  // `providers` ignores checkedAt; read the raw timestamps only while the panel is open.
  const liveProvidersAtom =
    providerEnvironmentId === undefined
      ? null
      : serverEnvironment.providersValueAtom(providerEnvironmentId);
  const liveProviders =
    useAtomValue(
      openPanel !== null && liveProvidersAtom !== null ? liveProvidersAtom : noLiveProvidersAtom,
    ) ?? providers;
  const banner =
    openPanel !== null && providerDriver !== null && providerInstanceId !== null
      ? usageLimitsBannerItem(
          ["usage-limits", openPanel.key, openPanel.now].join(":"),
          {
            account,
            driver: providerDriver,
            environmentId,
            now: openPanel.now,
            providerInstanceId,
            model,
            providers: liveProviders,
            sources,
          },
          () => setPanel(null),
          messages,
        )
      : null;
  const offered =
    providerDriver !== null &&
    (input.supported || ["claude", "codex", "gemini", "antigravity"].includes(providerDriver));

  const open = useStableCallback(() => {
    if (offered && panelKey !== null) {
      setPanel({ key: panelKey, threadKey, now: Date.now() });
      return true;
    }
    setPanel(null);
    toastManager.add({
      type: "info",
      title: messages(msg("Usage limits are unavailable for this provider")),
    });
    return false;
  });
  // Async responses may clear only their originating thread's panel.
  const clearFor = useStableCallback((originThreadKey: string) =>
    setPanel((current) =>
      current !== null && current.threadKey === originThreadKey ? null : current,
    ),
  );

  return { banner, offered, open, clearFor };
}
