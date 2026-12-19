import { PROVIDER_PRESENTATION } from "./usageProviders";
import { resetCreditFailureText } from "@t3tools/client-runtime/state/usage";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditOutcome,
  type ServerProviderResetCredits,
  type UsageProviderKind,
  type UsageReportQuota,
  type UsageSubscriptionWindow,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import type { ResetCreditChoice } from "@t3tools/shared/usageLimits";
import { formatDuration, resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { environmentPresentations } from "../../state/presentation";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { useSubscriptionQuota } from "./useSubscriptionQuota";

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
};

function useResetCredit(environmentId: EnvironmentId, onRedeemed: () => void) {
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });
  const m = useMessages();
  // Kept after close so the dialog's text survives its exit animation.
  const [choice, setChoice] = useState<ResetCreditChoice | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const redeem = async () => {
    setConfirming(false);
    if (!choice || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setBusy(true);
    setStatus(null);
    const result = await consume({ environmentId, input: choice.input });
    setBusy(false);
    if (result._tag === "Success") {
      onRedeemed();
      setStatus(result.value.warning ?? m(OUTCOME_TEXT[result.value.outcome]));
      return;
    }
    setStatus(resetCreditFailureText(result, m));
  };

  const confirm = (next: ResetCreditChoice) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setChoice(next);
    setConfirming(true);
  };

  return { canManageProviders, choice, confirming, setConfirming, confirm, busy, status, redeem };
}

/** Require confirmation because redemption spends credits. Mount outside popovers, which stack above
 * dialogs and unmount on close. */
function ResetCreditDialog({
  open,
  onOpenChange,
  choice,
  onConfirm,
  disabled = false,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly choice: ResetCreditChoice | null;
  readonly onConfirm: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Use a reset credit?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>{choice?.confirmDescription}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button disabled={disabled} onClick={onConfirm}>
            <T>Use credit</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function ResetCredits({
  environmentId,
  input,
  credits,
  now,
  onRedeemed,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
  readonly onRedeemed: () => void;
}) {
  const { canManageProviders, choice, confirming, setConfirming, confirm, busy, status, redeem } =
    useResetCredit(environmentId, onRedeemed);
  const gt = useGT();
  const m = useMessages();
  if (credits.availableCount === 0 && status === null) return null;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {resetCreditChoices(credits, input, now, false, m).map((choice) => (
        <div key={choice.key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="tabular-nums">{choice.summary}</span>
          {choice.availableCount > 0 ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canManageProviders}
              onClick={() => confirm(choice)}
            >
              {busy ? gt`Using…` : choice.actionLabel}
            </Button>
          ) : null}
        </div>
      ))}
      {status ? <span className="text-foreground">{status}</span> : null}
      <ResetCreditDialog
        open={confirming}
        onOpenChange={setConfirming}
        choice={choice}
        onConfirm={() => void redeem()}
        disabled={!canManageProviders}
      />
    </div>
  );
}

export function SubscriptionWindowStatus({ row }: { readonly row: UsageSubscriptionWindow }) {
  const gt = useGT();
  const locale = useLocale();
  if (row.status !== "current" || row.percentLeft === null) {
    return (
      <>
        <span>{row.message ?? gt`Unavailable`}</span>
        {row.resetCentral ? <> · {gt`Resets ${{ time: row.resetCentral }}`}</> : null}
      </>
    );
  }
  const format = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 1 });
  const verdict = row.pace?.verdict;
  const points = row.pace?.pointsFromPace;
  return [
    gt`${{ left: format(row.percentLeft) }}% left`,
    row.resetCentral && gt`Resets ${{ time: row.resetCentral }}`,
    verdict === "ahead"
      ? gt`Ahead of pace`
      : verdict === "behind"
        ? gt`Behind pace`
        : verdict === "on pace"
          ? gt`On pace`
          : null,
    points == null ? null : gt`${{ points: format(Math.abs(points)) }} points`,
    row.pace && gt`${{ rate: format(row.pace.percentLeftPerHour) }}% left per hour`,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function SubscriptionQuotaList({
  quota,
  driver,
  environmentId,
  onRedeemed,
  hiddenProviders = NO_HIDDEN_PROVIDERS,
  showUpcomingRefill = false,
}: {
  readonly quota: Pick<UsageReportQuota, "quotaWindows" | "quotaSubscriptions" | "readAt">;
  readonly showUpcomingRefill?: boolean;
  readonly driver?: string;
  readonly environmentId: EnvironmentId;
  readonly onRedeemed: () => void;
  readonly hiddenProviders?: ReadonlySet<UsageProviderKind>;
}) {
  const gt = useGT();
  const m = useMessages();
  const readTime = Date.parse(quota.readAt);
  const subscriptions = quota.quotaSubscriptions ?? [];
  const hiddenDriver = (kind: string) =>
    [...hiddenProviders].some(
      (provider) =>
        provider !== "chatgpt" &&
        provider !== "aistudio" &&
        PROVIDER_PRESENTATION[provider].driverKind === kind,
    );
  const windows = (quota.quotaWindows ?? []).filter((row) => {
    const subscription = subscriptions.find(({ id }) => id === row.subscriptionId);
    return (
      (driver === undefined ||
        driver === row.provider ||
        driver === subscription?.driver ||
        (driver === "antigravity" && row.provider === "gemini")) &&
      !hiddenDriver(
        subscription?.driver ?? (row.provider === "claude" ? "claudeAgent" : row.provider),
      )
    );
  });
  const shownSubscriptions = subscriptions.filter(
    (subscription) =>
      (driver === undefined || subscription.driver === driver) &&
      !hiddenDriver(subscription.driver),
  );
  return (
    <div className="space-y-2 text-xs">
      {windows.length === 0 && shownSubscriptions.length === 0 ? (
        <p className="text-muted-foreground">{gt`Unavailable`}</p>
      ) : null}
      {windows
        .filter((row) => !shownSubscriptions.some(({ id }) => id === row.subscriptionId))
        .map((row) => (
          <div
            key={JSON.stringify([
              row.provider,
              row.account,
              row.machine,
              row.subscriptionId,
              row.windowId,
            ])}
          >
            <p className="font-medium capitalize">
              {row.provider} · {row.label}
            </p>
            <p className="text-muted-foreground">
              <SubscriptionWindowStatus row={row} />
            </p>
          </div>
        ))}
      {shownSubscriptions.map((subscription) => {
        const rows = windows.filter(({ subscriptionId }) => subscriptionId === subscription.id);
        const manageUrl = subscription.manageUrl;
        const nextRefill = showUpcomingRefill
          ? rows
              .filter(
                (row) =>
                  row.percentLeft !== null &&
                  row.percentLeft < 100 &&
                  row.resetAt !== null &&
                  Date.parse(row.resetAt) > readTime,
              )
              .sort(
                (left, right) => Date.parse(left.resetAt ?? "") - Date.parse(right.resetAt ?? ""),
              )[0]
          : undefined;
        return (
          <div key={subscription.id} className="space-y-1">
            <p className="font-medium capitalize">
              {subscription.label.includes("@") ? (
                <RedactedSensitiveText
                  value={subscription.label}
                  ariaLabel={gt`Toggle account label visibility`}
                  revealTooltip={gt`Click to reveal account`}
                  hideTooltip={gt`Click to hide account`}
                />
              ) : (
                subscription.label
              )}
            </p>
            {rows.map((row) => (
              <div
                key={JSON.stringify([row.provider, row.account, row.machine, row.windowId])}
                className="text-muted-foreground"
              >
                {row.label} · <SubscriptionWindowStatus row={row} />
              </div>
            ))}
            {nextRefill?.resetAt && nextRefill.percentLeft !== null ? (
              <p className="text-muted-foreground tabular-nums">
                <T context="usage limit refill">
                  <span className="font-medium text-foreground">
                    ↻ +<Var>{100 - nextRefill.percentLeft}</Var>%
                  </span>{" "}
                  in <Var>{formatDuration(Date.parse(nextRefill.resetAt) - readTime, m)}</Var>
                </T>
              </p>
            ) : null}
            {subscription.message &&
            !rows.some(({ message }) => message === subscription.message) ? (
              <p className="text-muted-foreground">{subscription.message}</p>
            ) : null}
            {manageUrl ? (
              <Button
                size="sm"
                variant="link"
                onClick={() => void ensureLocalApi().shell.openExternal(manageUrl)}
              >
                <T>Manage usage</T>
              </Button>
            ) : null}
            {subscription.resetCredit ? (
              <ResetCredits
                environmentId={environmentId}
                {...subscription.resetCredit}
                now={Date.parse(quota.readAt)}
                onRedeemed={onRedeemed}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

export function UsageLimitsSection({
  environments,
  onRedeemed,
  selectedEnvironmentIds,
  hiddenProviders = NO_HIDDEN_PROVIDERS,
  now,
}: {
  readonly environments?: readonly import("../../state/usage").EnvironmentUsageStatus[];
  readonly onRedeemed?: () => void;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders?: ReadonlySet<UsageProviderKind>;
  readonly now: number;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const selected = [...presentations].filter(
    ([id]) => selectedEnvironmentIds === null || selectedEnvironmentIds.has(id),
  );
  return selected.map(([id, presentation]) => {
    const account = presentation.serverConfig?.usageAccount ?? "jared";
    if (presentation.connection.phase !== "connected") return null;
    const environment = environments?.find((e) => e.environmentId === id);
    if (
      environment &&
      (!environment.canReadDiagnostics || (environment.isPending && !environment.summary))
    )
      return null;
    if (environment?.summary?.quotaSubscriptions && onRedeemed) {
      return (
        <section key={id} className="space-y-2">
          {selected.length > 1 && <h3 className="text-sm font-medium">{environment.label}</h3>}
          <SubscriptionQuotaList
            quota={environment.summary}
            environmentId={id}
            hiddenProviders={hiddenProviders}
            onRedeemed={onRedeemed}
            showUpcomingRefill
          />
        </section>
      );
    }
    return (
      <EnvironmentLimits
        key={JSON.stringify([id, account, environment?.sourceRevision])}
        environmentId={id}
        account={account}
        label={selected.length > 1 ? presentation.entry.target.label : null}
        hiddenProviders={hiddenProviders}
        now={now}
      />
    );
  });
}

function EnvironmentLimits({
  environmentId,
  account,
  label,
  hiddenProviders,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: string;
  readonly label: string | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly now: number;
}) {
  const { quota, refresh, error } = useSubscriptionQuota(environmentId, account, now);
  return (
    <section className="space-y-2">
      {label ? <h3 className="text-sm font-medium">{label}</h3> : null}
      {quota ? (
        <SubscriptionQuotaList
          quota={quota}
          environmentId={environmentId}
          hiddenProviders={hiddenProviders}
          onRedeemed={refresh}
          showUpcomingRefill
        />
      ) : error ? (
        <p className="text-sm text-muted-foreground">{error}</p>
      ) : null}
    </section>
  );
}
