import type { EnvironmentId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, useGT } from "gt-react";
import { GaugeIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { SubscriptionQuotaList } from "../usage/UsageLimits";
import { useSubscriptionQuota } from "../usage/useSubscriptionQuota";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function usageLimitsBannerItem(
  id: string,
  selection: Parameters<typeof UsageLimitsBannerBody>[0],
  onDismiss: () => void,
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  return {
    id,
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Usage limits")),
    dismissLabel: resolve(msg("Dismiss usage limits")),
    onDismiss,
    children: <UsageLimitsBannerBody {...selection} />,
  };
}

function UsageLimitsBannerBody({
  account,
  driver,
  environmentId,
  now,
}: {
  readonly account: string;
  readonly driver: string;
  readonly environmentId: EnvironmentId;
  readonly now: number;
}) {
  const gt = useGT();
  const { quota, error, refresh, isPending } = useSubscriptionQuota(environmentId, account, now);
  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body className="pt-1 pb-1.5 pe-2">
        {quota ? (
          <SubscriptionQuotaList
            quota={quota}
            driver={driver}
            environmentId={environmentId}
            onRedeemed={refresh}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            {error ?? (isPending ? gt("Loading…") : gt("Unavailable"))}
          </p>
        )}
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}

export function modelFallbackBannerItem(
  {
    fallbackModelName,
    defaultProviderName,
    defaultModelName,
    resetsAt,
    timestampFormat,
    onUseDefault,
    onDismiss,
  }: {
    readonly fallbackModelName: string;
    readonly defaultProviderName: string;
    readonly defaultModelName: string;
    readonly resetsAt: string | null;
    readonly timestampFormat: TimestampFormat;
    readonly onUseDefault: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  return {
    id: "fallback-model",
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Using {model}", { model: fallbackModelName })),
    description: resetsAt
      ? resolve(
          msg("{provider} is out of usage · resets {time}", {
            provider: defaultProviderName,
            time: formatUpcomingTimestamp(
              resetsAt,
              timestampFormat,
              Date.now(),
              undefined,
              resolve,
            ),
          }),
        )
      : resolve(msg("{provider} is out of usage", { provider: defaultProviderName })),
    actions: (
      <Button size="xs" variant="ghost" onClick={onUseDefault}>
        {resolve(msg("Use {model}", { model: defaultModelName }))}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss fallback model notice")),
    onDismiss,
  };
}
