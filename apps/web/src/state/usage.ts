/**
 * Multi-environment usage state.
 *
 * Every connected environment answers the same typed query; the client merges
 * the results. Raw transcripts never leave the machine that produced them.
 *
 * @module state/usage
 */
import { usageSourceRevision } from "@t3tools/client-runtime/state/usage";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { usageQueryInput } from "@t3tools/client-runtime/usageRefresh";
import {
  AuthProvidersManageScope,
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageBucket,
  type UsageAccessRequest,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { needsCursorKeychainAccess, usageSummaryInput } from "@t3tools/client-runtime/state/usage";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { getDocumentActivity, subscribeDocumentActivity } from "../lib/documentActivity";
import { useSyncExternalStore, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStableCallback } from "../hooks/useStableCallback";

import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";
import { m } from "../i18n/forkMessages";

const DEFERRED_TRANSCRIPT_REFRESH_BASE_MS = 750;
const DEFERRED_TRANSCRIPT_REFRESH_MAX_MS = 8_000;
const MAX_FAILED_REFRESHES = 5;

const isDeferredTranscriptSource = (
  source: NonNullable<EnvironmentUsageStatus["summary"]>["sources"][number],
) =>
  source.status === "partial" &&
  /\bdeferred\b|response budget|complete-line chunks/i.test(source.message ?? "");

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned: boolean;
  readonly sourceRevision?: string | undefined;
  readonly connection: EnvironmentConnectionPresentation;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
  readonly needsCursorKeychainAccess: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

/**
 * Keep every environment in the selector, but only query selected environments.
 *
 * Keyed by the serialised window so switching ranges does not thrash the atom
 * cache, and so each environment's query is shared with any other reader of the
 * same window.
 */
const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const [input, ids, enabled] = JSON.parse(windowKey) as [
      UsageSummaryInput,
      string[] | null,
      boolean,
    ];
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        m,
      );
      if (!enabled || (ids && !ids.includes(environmentId)) || !access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          pinned: presentation.entry.pinned === true,
          connection: presentation.connection,
          isConnected,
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
            usageSourceRevision(presentation.serverConfig),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        pinned: presentation.entry.pinned === true,
        connection: presentation.connection,
        isPending: result.waiting,
        sourceRevision: usageSourceRevision(presentation.serverConfig),
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        isConnected,
        error:
          result._tag === "Failure" ? m(msg("This environment could not report usage.")) : null,
        needsCursorKeychainAccess: needsCursorKeychainAccess(
          summary,
          get(serverEnvironment.providersValueAtom(environmentId)),
        ),
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly shown: {
    readonly window: UsageSummaryInput;
    readonly merged: MergedUsage;
    readonly environments: readonly EnvironmentUsageStatus[];
  } | null;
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
  selectedEnvironmentIds: ReadonlySet<string> | null = null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
  enabled = true,
): UsageView {
  const { visible } = useSyncExternalStore(
    subscribeDocumentActivity,
    getDocumentActivity,
    getDocumentActivity,
  );
  const normalized = usageQueryInput(input, USAGE_CONTRACT_VERSION);
  const ids = selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds].sort();
  const atom = usageByWindowAtom(JSON.stringify([normalized, ids, enabled]));
  const observedEnvironments = useAtomValue(atom);
  const scope = JSON.stringify([
    ids,
    enabled,
    observedEnvironments
      .filter((e) => selectedEnvironmentIds === null || selectedEnvironmentIds.has(e.environmentId))
      .map((e) => [e.environmentId, e.sourceRevision])
      .sort(),
  ]);
  const windowKey = JSON.stringify([normalized, scope]);
  const [refreshed, setRefreshed] = useState<{
    readonly windowKey: string;
    readonly generation: number;
    readonly statuses: readonly EnvironmentUsageStatus[];
    readonly baselineReadAt: ReadonlyMap<string, string | undefined>;
  } | null>(null);
  const environments = (() => {
    if (refreshed?.windowKey !== windowKey) return observedEnvironments;
    const byId = new Map(refreshed.statuses.map((status) => [status.environmentId, status]));
    return observedEnvironments.map((environment) => {
      const refreshedEnvironment = byId.get(environment.environmentId);
      if (!environment.canReadDiagnostics || refreshedEnvironment === undefined) return environment;
      const observedAt = environment.summary?.readAt;
      const refreshedAt = refreshedEnvironment.summary?.readAt;
      const baselineAt = refreshed.baselineReadAt.get(environment.environmentId);
      // Imperative refreshes are kept locally because the shared atom can
      // finish on a later turn. Once that atom has a newer server reading,
      // let it win so a refresh cannot pin the page to an older answer.
      if (
        observedAt !== undefined &&
        ((refreshedAt !== undefined && observedAt > refreshedAt) ||
          (refreshedAt === undefined && observedAt !== baselineAt))
      ) {
        return environment;
      }
      return { ...refreshedEnvironment, connection: environment.connection };
    });
  })();
  const selectedEnvironments = (() =>
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) =>
          selectedEnvironmentIds.has(environment.environmentId),
        ))();
  const retriedFailures = useRef(new Set<string>());
  const delayedRetries = useRef(new Set<string>());
  const delayedRetryTimers = useRef(new Map<string, ReturnType<typeof globalThis.setTimeout>>());
  const deferredTranscriptRetry = useRef({
    windowKey,
    signature: "",
    stalledAttempts: 0,
    failedAttempts: 0,
    timer: null as ReturnType<typeof globalThis.setTimeout> | null,
  });
  const refreshInFlight = useRef<{
    readonly requestWindowKey: string;
    readonly promise: Promise<readonly EnvironmentUsageStatus[]>;
  } | null>(null);
  const refreshGeneration = useRef(0);
  const windowKeyRef = useRef(windowKey);
  const refreshAfterCommit = useRef<UsageView["refresh"] | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Async requests read the committed query window.
  useLayoutEffect(() => {
    windowKeyRef.current = windowKey;
  }, [windowKey]);

  // Refreshing only the derived atom would re-read the per-environment SWR
  // queries within their stale window and change nothing. Refresh each
  // environment's query so the button always rescans.
  const refresh = useStableCallback(async (nextInput?: UsageSummaryInput) => {
    const input = nextInput ? usageQueryInput(nextInput, USAGE_CONTRACT_VERSION) : normalized;
    const requestWindowKey = JSON.stringify([input, scope]);
    const inFlight = refreshInFlight.current;
    if (inFlight?.requestWindowKey === requestWindowKey) {
      return inFlight.promise;
    }
    const requestInput = { ...input, refresh: nextInput?.refresh ?? true };
    const generation = refreshGeneration.current + 1;
    refreshGeneration.current = generation;
    const baselineReadAt = new Map(
      environments.map((environment) => [environment.environmentId, environment.summary?.readAt]),
    );
    const requestStatuses = selectedEnvironments.map((environment) =>
      !environment.canReadDiagnostics
        ? environment
        : requestWindowKey === windowKey
          ? { ...environment, isPending: true }
          : { ...environment, isPending: true, error: null, summary: null },
    );
    setRefreshed({
      windowKey: requestWindowKey,
      generation,
      statuses: requestStatuses,
      baselineReadAt,
    });
    const promise = (async () => {
      const statuses = await Promise.all(
        selectedEnvironments.map(async (environment) => {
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
            serverEnvironment.usageSummary({
              environmentId: environment.environmentId,
              input: usageSummaryInput(
                requestInput,
                requestInput.modelFilter,
                environment.sourceRevision,
              ),
            }),
            { refresh: true, reportFailure: false, reportDefect: false },
          );
          const status = {
            ...environment,
            isPending: false,
            error:
              result._tag === "Failure" ? m(msg("This environment could not report usage.")) : null,
            summary:
              result._tag === "Failure" && requestWindowKey === windowKey
                ? environment.summary
                : Option.getOrNull(AsyncResult.value(result)),
          };
          setRefreshed((previous) => {
            if (previous?.generation !== generation) return previous;
            const nextStatuses = previous.statuses.map((entry) =>
              entry.environmentId === status.environmentId ? status : entry,
            );
            return { ...previous, statuses: nextStatuses };
          });
          return status;
        }),
      );
      setRefreshed((previous) =>
        previous?.generation === generation
          ? { ...previous, windowKey: requestWindowKey, statuses }
          : previous,
      );
      return statuses;
    })();
    refreshInFlight.current = { requestWindowKey, promise };
    const settleInFlight = (statuses?: readonly EnvironmentUsageStatus[]) => {
      if (refreshInFlight.current?.promise === promise) refreshInFlight.current = null;
      if (
        statuses?.some((status) => status.error !== null) === true &&
        windowKeyRef.current === requestWindowKey
      ) {
        const pendingRetryKeys = [...delayedRetries.current].filter((retryKey) =>
          retryKey.startsWith(`${requestWindowKey}:`),
        );
        for (const retryKey of pendingRetryKeys) delayedRetries.current.delete(retryKey);
        if (pendingRetryKeys.length > 0) void refreshAfterCommit.current?.();
      }
    };
    void promise.then(settleInFlight, () => settleInFlight());
    return promise;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Async request completion uses the committed refresh callback.
  useLayoutEffect(() => {
    refreshAfterCommit.current = refresh;
  }, [refresh]);

  // Route navigation can remount this view while its shared atom still holds a
  // transient disconnected result. Retry that result once on entry so mobile
  // users do not need to reload the whole browser tab.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retry external environment requests after reconnects.
  useEffect(() => {
    if (!enabled || !visible) {
      for (const timer of delayedRetryTimers.current.values()) globalThis.clearTimeout(timer);
      delayedRetryTimers.current.clear();
      retriedFailures.current.clear();
      delayedRetries.current.clear();
      return;
    }
    const failedIds = selectedEnvironments
      .filter((environment) => environment.error !== null && !environment.isPending)
      .map((environment) => environment.environmentId)
      .sort();
    if (failedIds.length === 0) {
      // A refresh keeps a prior error on its pending overlay so the delayed
      // reconnect retry survives until the request settles. Do not clear its
      // budget or timer merely because that overlay is pending.
      if (selectedEnvironments.some((environment) => environment.error !== null)) return;
      // A successful reading closes the previous reconnect episode; a later
      // disconnect must be eligible for its own recovery retry.
      retriedFailures.current.clear();
      delayedRetries.current.clear();
      for (const timer of delayedRetryTimers.current.values()) globalThis.clearTimeout(timer);
      delayedRetryTimers.current.clear();
      return;
    }
    const retryKey = `${windowKey}:${failedIds.join(",")}`;
    if (delayedRetries.current.has(retryKey)) {
      if (refreshInFlight.current?.requestWindowKey === windowKey) return;
      // The delayed retry elapsed while the first recovery request was still
      // active. Consume it once after that request settles, without resetting
      // the episode budget and allowing an unbounded retry loop.
      delayedRetries.current.delete(retryKey);
      void refresh();
      return;
    }
    if (retriedFailures.current.has(retryKey)) return;
    retriedFailures.current.add(retryKey);
    void refresh();
    // A first read can be interrupted while a remote WebSocket is reconnecting.
    // Keep one delayed retry alive across the transient pending/error renders.
    const timer = globalThis.setTimeout(() => {
      delayedRetryTimers.current.delete(retryKey);
      if (windowKeyRef.current !== windowKey) return;
      if (refreshInFlight.current?.requestWindowKey === windowKey) {
        // The first recovery request is still active. Let its settled result
        // drive this effect so a slow scan cannot be duplicated. The marker
        // is consumed by that settled result exactly once.
        delayedRetries.current.add(retryKey);
        return;
      }
      void refresh();
    }, 3_000);
    delayedRetryTimers.current.set(retryKey, timer);
  }, [enabled, visible, selectedEnvironments, refresh, windowKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel external retry timers when the query window changes.
  useEffect(() => {
    const timers = delayedRetryTimers.current;
    return () => {
      for (const [retryKey, timer] of timers) {
        if (!retryKey.startsWith(`${windowKey}:`)) continue;
        globalThis.clearTimeout(timer);
        timers.delete(retryKey);
      }
      for (const retryKey of delayedRetries.current) {
        if (retryKey.startsWith(`${windowKey}:`)) delayedRetries.current.delete(retryKey);
      }
      const deferred = deferredTranscriptRetry.current;
      if (deferred.windowKey === windowKey) {
        if (deferred.timer !== null) globalThis.clearTimeout(deferred.timer);
        deferred.timer = null;
      }
    };
  }, [windowKey, delayedRetryTimers, delayedRetries]);

  const hiddenProviderKey = JSON.stringify([...hiddenProviders].sort());
  const selectionKey = JSON.stringify([
    scope,
    observedEnvironments
      .filter(
        (environment) =>
          !environment.canReadDiagnostics &&
          !environment.isPending &&
          (selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId)),
      )
      .map((environment) => environment.environmentId)
      .sort(),
  ]);
  const merged = (() =>
    mergeAnsweredUsage(withoutProviders(selectedEnvironments, hiddenProviders)))();

  const hasDeferredTranscripts =
    enabled &&
    visible &&
    selectedEnvironments.some(
      (environment) =>
        environment.isConnected &&
        (environment.error !== null ||
          environment.summary?.rebuilding ||
          environment.summary?.sources.some(isDeferredTranscriptSource)),
    );

  // A bounded server scan intentionally returns partial data while its cache is
  // cold. Keep advancing that cache while the Usage page is mounted so totals
  // converge without asking the user to click Refresh once per 128 MiB batch.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Continue bounded external scans until their cache converges.
  useEffect(() => {
    const retry = deferredTranscriptRetry.current;
    if (retry.windowKey !== windowKey) {
      if (retry.timer !== null) globalThis.clearTimeout(retry.timer);
      retry.windowKey = windowKey;
      retry.signature = "";
      retry.stalledAttempts = 0;
      retry.failedAttempts = 0;
      retry.timer = null;
    }
    if (!hasDeferredTranscripts) {
      if (retry.timer !== null) globalThis.clearTimeout(retry.timer);
      retry.signature = "";
      retry.stalledAttempts = 0;
      retry.failedAttempts = 0;
      retry.timer = null;
      return;
    }
    const deferredSignature = selectedEnvironments
      .flatMap((environment) =>
        (environment.summary?.sources ?? [])
          .filter(isDeferredTranscriptSource)
          .map(
            (source) =>
              `${environment.environmentId}:${source.fingerprint.resolvedHomePath}:${source.scannedFiles}:${source.skippedFiles}:${source.message ?? ""}`,
          ),
      )
      .sort()
      .join("|");
    if (retry.signature !== deferredSignature) {
      retry.signature = deferredSignature;
      retry.stalledAttempts = 0;
    }
    const failed = selectedEnvironments.some((environment) => environment.error !== null);
    if (!failed) retry.failedAttempts = 0;
    if (failed && retry.failedAttempts >= MAX_FAILED_REFRESHES) return;
    const waitingOrFailed = selectedEnvironments.some((environment) => environment.isPending);
    if (waitingOrFailed) {
      if (retry.timer !== null) globalThis.clearTimeout(retry.timer);
      retry.timer = null;
      return;
    }
    if (retry.timer !== null) {
      return;
    }
    const delay = Math.min(
      DEFERRED_TRANSCRIPT_REFRESH_MAX_MS,
      DEFERRED_TRANSCRIPT_REFRESH_BASE_MS * 2 ** Math.min(retry.stalledAttempts, 4),
    );
    retry.timer = globalThis.setTimeout(() => {
      retry.timer = null;
      if (windowKeyRef.current !== windowKey) return;
      retry.stalledAttempts += 1;
      if (failed) retry.failedAttempts += 1;
      void refresh({
        ...normalized,
        refresh: false,
      });
    }, delay);
  }, [selectedEnvironments, hasDeferredTranscripts, refresh, windowKey, normalized]);

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.summary !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) =>
      environment.summary === null && environment.isPending && environment.error === null,
  ).length;

  const isPending = answeredCount === 0 && stillReporting > 0;
  const [lastAnswered, setLastAnswered] = useState<{
    readonly window: UsageSummaryInput;
    readonly merged: MergedUsage;
    readonly environments: readonly EnvironmentUsageStatus[];
    readonly selectionKey: string;
    readonly windowKey: string;
    readonly hiddenProviderKey: string;
  } | null>(null);
  if (
    answeredCount > 0 &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.windowKey !== windowKey ||
      lastAnswered.selectionKey !== selectionKey ||
      lastAnswered.hiddenProviderKey !== hiddenProviderKey)
  ) {
    setLastAnswered({
      window: input,
      merged,
      environments: selectedEnvironments,
      windowKey,
      selectionKey,
      hiddenProviderKey,
    });
  } else if (
    lastAnswered !== null &&
    (lastAnswered.selectionKey !== selectionKey ||
      lastAnswered.hiddenProviderKey !== hiddenProviderKey)
  ) {
    setLastAnswered(null);
  }
  return {
    merged,
    shown: !isPending
      ? { window: input, merged, environments: selectedEnvironments }
      : lastAnswered?.selectionKey === selectionKey &&
          lastAnswered.hiddenProviderKey === hiddenProviderKey
        ? lastAnswered
        : null,
    environments,
    selectedEnvironments,
    isPending,
    isPartial: answeredCount > 0 && stillReporting > 0,
    refresh,
  };
}

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

function withoutProviders(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly EnvironmentUsageStatus[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}
