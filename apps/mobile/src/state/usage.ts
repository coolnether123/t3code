import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { usageQueryInput } from "@t3tools/client-runtime/usageRefresh";
import {
  AuthProvidersManageScope,
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageProviderKind,
  type UsageAccessRequest,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { needsCursorKeychainAccess, usageSummaryInput } from "@t3tools/client-runtime/state/usage";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { AsyncResult, Atom } from "effect/reactivity";
import { mFallback, msg, useMessages } from "gt-react-native";
import { use, useCallback, useEffect, useMemo, useRef } from "react";

import { useAtomValueWhileVisible } from "../features/home/home-route-visibility";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly canReadDiagnostics: boolean;
  readonly isConnected: boolean;
  readonly needsCursorKeychainAccess: boolean;
  readonly isPending: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        // English: the screen resolves it, and this atom outlives a language switch.
        mFallback,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isConnected: presentation.connection.phase === "connected",
          ...access,
          needsCursorKeychainAccess: false,
          accessRequests: [],
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: result.waiting,
        isConnected: presentation.connection.phase === "connected",
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        needsCursorKeychainAccess: needsCursorKeychainAccess(
          summary,
          get(serverEnvironment.providersValueAtom(environmentId)),
        ),
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`mobile-usage:window:${windowKey}`)),
);

/** Every environment usage can come from, without asking any of them for usage. */
const usageEnvironmentsAtom = Atom.make((get): readonly EnvironmentUsageStatus[] =>
  [...get(environmentPresentations.presentationsAtom)].map(([environmentId, presentation]) => ({
    environmentId,
    label: presentation.entry.target.label,
    isPending: true,
    isConnected: presentation.connection.phase === "connected",
    canReadDiagnostics: false,
    needsCursorKeychainAccess: false,
    accessRequests: [],
    error: null,
    summary: null,
  })),
).pipe(Atom.withLabel("mobile-usage:environments"));

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  /** True until at least one environment has answered. */
  readonly isPending: boolean;
  /**
   * True while environments that have not failed are still answering. Failed
   * environments are reported through their own error rows: totals will not
   * improve by waiting on them, so they must not read as "still reporting".
   */
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<readonly EnvironmentUsageStatus[]>;
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  providers?: readonly UsageProviderKind[],
  /** Off, it lists the environments without loading their usage. */
  load = true,
): UsageView {
  const windowKey = useMemo(
    () => JSON.stringify(usageQueryInput(input, USAGE_CONTRACT_VERSION)),
    [input],
  );
  const messages = useMessages();
  // Reads each environment's config, which every provider check rewrites; a retained, hidden
  // Usage tab holds its last value until shown.
  const markedEnvironments = useAtomValueWhileVisible(
    load ? usageByWindowAtom(windowKey) : usageEnvironmentsAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const environments = useMemo(
    () =>
      markedEnvironments.map((environment) =>
        environment.error === null
          ? environment
          : { ...environment, error: messages(environment.error) },
      ),
    [markedEnvironments, messages],
  );
  const selectedEnvironments = useMemo(
    () =>
      selectedEnvironmentIds === null
        ? environments
        : environments.filter((entry) => selectedEnvironmentIds.has(entry.environmentId)),
    [environments, selectedEnvironmentIds],
  );

  // Refreshing only the derived atom would re-read the per-environment SWR
  // queries within their stale window and change nothing. Refresh each
  // environment's query so pull-to-refresh always rescans.
  const refresh = useCallback(
    async (nextInput?: UsageSummaryInput) => {
      const input = nextInput
        ? usageQueryInput(nextInput, USAGE_CONTRACT_VERSION)
        : (JSON.parse(windowKey) as UsageSummaryInput);
      return Promise.all(
        environments.map(async (environment) => {
          if (
            !environment.canReadDiagnostics ||
            !readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope)
          ) {
            return {
              ...environment,
              canReadDiagnostics: false,
              isPending: false,
              error: null,
              summary: null,
            };
          }
          const result = await executeAtomQuery(
            appAtomRegistry,
            serverEnvironment.usageSummary({ environmentId: environment.environmentId, input }),
            { refresh: true, timeoutMs: 30_000, reportFailure: false, reportDefect: false },
          );
          return {
            ...environment,
            isPending: false,
            error:
              result._tag === "Failure"
                ? messages(msg("This environment could not report usage."))
                : null,
            summary: AsyncResult.getOrElse(result, () => null),
          };
        }),
      );
    },
    [environments, messages, windowKey],
  );

  const merged = useMemo(() => {
    const answered: EnvironmentUsage[] = selectedEnvironments.flatMap((environment) =>
      environment.summary === null
        ? []
        : [
            {
              environmentId: environment.environmentId,
              label: environment.label,
              summary:
                providers === undefined
                  ? environment.summary
                  : {
                      ...environment.summary,
                      buckets: environment.summary.buckets.filter((bucket) =>
                        providers.includes(bucket.provider),
                      ),
                      sources: environment.summary.sources.filter((source) =>
                        providers.includes(source.fingerprint.provider),
                      ),
                    },
            },
          ],
    );
    return mergeUsage(answered, USAGE_CONTRACT_VERSION);
  }, [selectedEnvironments, providers]);

  const retry = useRef({ windowKey, failures: 0, attempts: 0 });
  const hasDeferredTranscripts = environments.some(
    (environment) =>
      environment.isConnected &&
      (environment.error !== null ||
        environment.summary?.sources.some(
          (source) =>
            source.status === "partial" &&
            /\bdeferred\b|response budget|complete-line chunks/i.test(source.message ?? ""),
        )),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retry deferred server reads on a timer while this window is active.
  useEffect(() => {
    if (retry.current.windowKey !== windowKey)
      retry.current = { windowKey, failures: 0, attempts: 0 };
    const failed = environments.some((environment) => environment.error !== null);
    if (!failed) retry.current.failures = 0;
    if (!hasDeferredTranscripts) retry.current.attempts = 0;
    if (failed && retry.current.failures >= 5) return;
    if (!hasDeferredTranscripts || environments.some((environment) => environment.isPending))
      return;
    const timer = setTimeout(
      () => {
        if (failed) retry.current.failures++;
        retry.current.attempts++;
        void refresh();
      },
      Math.min(8_000, 750 * 2 ** Math.min(retry.current.attempts, 4)),
    );
    return () => clearTimeout(timer);
  }, [environments, hasDeferredTranscripts, refresh, windowKey]);

  const answeredCount = environments.filter((environment) => environment.summary !== null).length;
  const stillReporting = environments.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending: answeredCount === 0 && stillReporting > 0,
    isPartial: answeredCount > 0 && stillReporting > 0,
    refresh,
  };
}
