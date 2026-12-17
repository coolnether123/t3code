import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { mSource, msg, useGT } from "gt-react";
import { GaugeIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { SubscriptionQuotaList } from "../usage/UsageLimits";
import { useSubscriptionQuota } from "../usage/useSubscriptionQuota";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { savedThreadQuota } from "./ThreadDetailsUsage.logic";

export function usageLimitsBannerItem(
  id: string,
  selection: Parameters<typeof UsageLimitsBannerBody>[0],
  onDismiss: () => void,
  resolve: MessageResolver = mSource,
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
  providerInstanceId,
  model,
  providers,
  sources,
}: {
  readonly account: string;
  readonly driver: string;
  readonly environmentId: EnvironmentId;
  readonly now: number;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const gt = useGT();
  const { quota, error, refresh, isPending } = useSubscriptionQuota(environmentId, account, now);
  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body className="pt-1 pb-1.5 pe-2">
        {quota ? (
          <SubscriptionQuotaList
            quota={savedThreadQuota(quota, providerInstanceId, driver, model, providers, sources)}
            environmentId={environmentId}
            onRedeemed={refresh}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            {error ?? (isPending ? gt`Loading…` : gt`Unavailable`)}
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
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "fallback-model",
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg`Using ${{ model: fallbackModelName }}`),
    description: resetsAt
      ? resolve(
          msg`${{ provider: defaultProviderName }} is out of usage · resets ${{
            time: formatUpcomingTimestamp(
              resetsAt,
              timestampFormat,
              Date.now(),
              undefined,
              resolve,
            ),
          }}`,
        )
      : resolve(msg`${{ provider: defaultProviderName }} is out of usage`),
    actions: (
      <Button size="xs" variant="ghost" onClick={onUseDefault}>
        {resolve(msg`Use ${{ model: defaultModelName }}`)}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss fallback model notice")),
    onDismiss,
  };
}
