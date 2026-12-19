import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  ProviderInstanceId,
  USAGE_CONTRACT_VERSION,
  type UsageQuotaSubscription,
  type UsageSubscriptionWindow,
} from "@t3tools/contracts";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import type { Atom } from "effect/reactivity";
import { act, render } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

type Presentations = ReadonlyMap<EnvironmentId, Record<string, unknown>>;
const state = vi.hoisted(() => ({
  presentations: null as unknown as Atom.Writable<Presentations>,
  refreshProviders: vi.fn<(input: unknown) => Promise<undefined>>(),
  usage: vi.fn(),
  refreshMonitor: vi.fn(),
  readQuota: vi.fn<(input: unknown) => unknown>(),
}));

// oxlint-disable t3code/no-mock-soup-in-tests -- Drive the existing browser fixture with deterministic RPC responses and no external status requests.
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  Link: "a" as never,
  useNavigate: (() => vi.fn()) as never,
  useCanGoBack: () => false,
}));
// Real presentations come from live connections; these tests drive them directly.
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const presentations = Atom.make<Presentations>(new Map()).pipe(Atom.keepAlive);
  state.presentations = presentations;
  const providers = Atom.make(
    (get) =>
      new Map(
        [...get(presentations)].map(([id, presentation]) => [
          id,
          (presentation.serverConfig as { providers: unknown }).providers,
        ]),
      ),
  );
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: presentations as never,
      presentationsWithProvidersAtom: presentations as never,
      providersByEnvironmentAtom: providers as never,
    },
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const quotas = Atom.family((request: string) =>
    Atom.make(() => AsyncResult.success(state.readQuota(JSON.parse(request)))),
  );
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      usageReport: ((request: Parameters<typeof actual.serverEnvironment.usageReport>[0]) =>
        quotas(JSON.stringify(request))) as unknown as typeof actual.serverEnvironment.usageReport,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.refreshProviders) as never,
}));
vi.mock(import("../../state/usage"), async (original) => {
  const environment = {
    environmentId: EnvironmentId.make("test"),
    label: "Test",
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    needsCursorKeychainAccess: false,
    error: null,
    summary: null,
  };
  return {
    ...(await original()),
    useUsage: ((input: unknown) => {
      state.usage(input);
      const presentations = useAtomValue(state.presentations);
      const environments = [...presentations].map(([environmentId, presentation]) => ({
        ...environment,
        environmentId,
        connection: presentation.connection,
      }));
      return {
        merged: mergeUsage([], USAGE_CONTRACT_VERSION),
        environments,
        selectedEnvironments: environments,
        isPending: false,
        shown: null,
        isPartial: false,
        refresh: state.refreshMonitor,
      };
    }) as never,
  };
});

// oxlint-enable t3code/no-mock-soup-in-tests
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { UsagePage } from "./UsagePage";

const PREFERENCES_KEY = "t3code:usage-page-preferences:v1";
function presentation(phase = "connected") {
  return {
    entry: { target: { label: "Test" } },
    connection: { phase, error: null, traceId: null },
    serverConfig: {
      providers: [
        { enabled: false, driver: "claudeAgent", auth: { status: "unknown" } },
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: "codex",
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-09-11T12:00:00Z",
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-09-11T12:00:00Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 40,
                windowDurationMins: 300,
                resetsAt: "2026-09-11T14:00:00Z",
              },
            ],
          },
        },
      ],
    },
  };
}

const setPresentations = (entries: ReadonlyArray<readonly [EnvironmentId, object]>) =>
  act(async () => appAtomRegistry.set(state.presentations, new Map(entries) as Presentations));
const setNow = (iso: string) => vi.mocked(Date.now).mockReturnValue(Date.parse(iso));
const refreshButton = () => page.getByRole("button", { name: "Refresh limits" });
const selectMetric = (label: string) => userEvent.click(page.getByRole("button", { name: label }));

function renderUsagePage() {
  const content = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsagePage />
    </RegistryContext.Provider>
  );
  return render(content);
}

let fixtureEnvironmentSequence = 0;

async function setup() {
  await using scope = new AsyncDisposableStack();
  scope.use(vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-11T12:00:00Z")));
  const previousPreferences = localStorage.getItem(PREFERENCES_KEY);
  scope.defer(() => {
    if (previousPreferences === null) localStorage.removeItem(PREFERENCES_KEY);
    else localStorage.setItem(PREFERENCES_KEY, previousPreferences);
  });
  localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ metric: "limits", windowDays: 30 }));
  state.refreshProviders.mockReset().mockResolvedValue(undefined);
  state.usage.mockReset();
  state.refreshMonitor.mockReset().mockResolvedValue([]);
  state.readQuota.mockReset();
  scope.defer(() => {
    state.refreshProviders.mockReset();
    state.readQuota.mockReset();
  });
  const environmentId = EnvironmentId.make(`usage-refresh-fixture-${fixtureEnvironmentSequence++}`);
  scope.defer(() => appAtomRegistry.set(state.presentations, new Map()));
  await setPresentations([[environmentId, presentation()]]);
  // The metric toggle and its refresh button only show on wide screens.
  await page.viewport(1440, 900);
  return Object.assign(scope.move(), { environmentId });
}

function snapshot(row: Partial<UsageSubscriptionWindow> = {}) {
  return {
    mode: "quota",
    readAt: "2026-09-11T12:00:00Z",
    quotaSubscriptions: [
      {
        id: "codex-subscription",
        driver: "codex",
        label: "Codex fixture",
        account: "jared",
        machine: "pc",
        instanceIds: [ProviderInstanceId.make("codex")],
        readAt: "2026-09-11T12:00:00Z",
      } satisfies UsageQuotaSubscription,
    ],
    quotaWindows: [
      {
        provider: "codex",
        subscriptionId: "codex-subscription",
        account: "jared",
        machine: "pc",
        windowId: "weekly",
        label: "Weekly",
        kind: "weekly",
        status: "current",
        readAt: "2026-09-11T12:00:00Z",
        percentLeft: 88,
        resetAt: "2026-09-11T14:00:00Z",
        resetCentral: "Friday 9:00 AM CDT",
        pace: {
          verdict: "ahead",
          pointsFromPace: 4,
          hoursToReset: 2,
          percentLeftPerHour: 44,
          observedBurnPercentPerHour: null,
          runsOutBeforeReset: null,
        },
        message: null,
        ...row,
      } satisfies UsageSubscriptionWindow,
    ],
  };
}

it.each([
  ["wide", 1440],
  ["compact", 800],
])(
  "reads the saved Limits projection from the %s toolbar and hides the balance when it goes stale",
  async (_layout, width) => {
    await using fixture = await setup();
    state.readQuota.mockReturnValue(snapshot());
    await page.viewport(width, 900);
    await using _screen = await renderUsagePage();

    await expect
      .element(page.getByText(/88% left · Resets Friday 9:00 AM CDT · Ahead of pace/))
      .toBeVisible();
    await expect.element(page.getByText(/\+12% in 2h 0m/)).toBeVisible();
    expect(state.readQuota).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: fixture.environmentId,
        input: expect.objectContaining({
          mode: "quota",
          accounts: ["jared"],
          quotaSnapshotOnly: true,
        }),
      }),
    );
    await expect.element(page.getByText(/60% left/)).not.toBeInTheDocument();

    state.readQuota.mockReturnValue(
      snapshot({
        status: "stale",
        percentLeft: null,
        pace: null,
        message: "stale since Friday 7:15 AM CDT",
      }),
    );
    setNow("2026-09-11T12:30:00Z");
    await userEvent.click(refreshButton());

    await expect.element(page.getByText("stale since Friday 7:15 AM CDT")).toBeVisible();
    await expect.element(page.getByText(/88% left/)).not.toBeInTheDocument();
    await expect.element(page.getByText(/\+12% in/)).not.toBeInTheDocument();
    expect(state.refreshProviders).toHaveBeenCalledExactlyOnceWith({
      environmentId: fixture.environmentId,
      input: { limitsOnly: true, fresh: true },
    });
    expect(state.refreshMonitor).toHaveBeenCalledTimes(1);
    expect(state.usage.mock.calls.every(([input]) => input.quotaHistoryOnly)).toBe(true);
  },
);

it("keeps the verified balance during one manual refresh and lets a failed monitor retry", async () => {
  await using _fixture = await setup();
  state.readQuota.mockReturnValue(snapshot());
  const pending = Promise.withResolvers<never>();
  state.refreshMonitor.mockReturnValueOnce(pending.promise);
  await using _screen = await renderUsagePage();
  await userEvent.click(refreshButton());
  await expect.element(refreshButton()).toBeDisabled();
  await expect.element(page.getByText(/88% left/)).toBeVisible();
  expect(state.refreshMonitor).toHaveBeenCalledTimes(1);
  await act(async () => pending.reject(new Error("offline")));
  await expect.element(page.getByText(/Refresh did not finish/)).toBeVisible();
  await expect.element(refreshButton()).toBeEnabled();
});

it("shows inactive providers only on request and reads the active account", async () => {
  await using fixture = await setup();
  const current = presentation();
  await setPresentations([
    [
      fixture.environmentId,
      { ...current, serverConfig: { ...current.serverConfig, usageAccount: "christine" } },
    ],
  ]);
  state.readQuota.mockReturnValue(snapshot());
  await using _screen = await renderUsagePage();
  await expect.element(page.getByText(/88% left/)).toBeVisible();
  expect(state.readQuota).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ accounts: ["christine"] }) }),
  );
  await userEvent.click(page.getByRole("button", { name: "Codex", exact: true }));
  await expect.element(page.getByText("Claude Code")).not.toBeInTheDocument();
  await userEvent.click(page.getByText("Show inactive"));
  await expect.element(page.getByText("Claude Code")).toBeVisible();
});

it("uses the same quota request when returning to Limits from Tokens", async () => {
  await using _fixture = await setup();
  state.readQuota.mockReturnValue(snapshot());
  await using _screen = await renderUsagePage();
  await selectMetric("Tokens");
  await selectMetric("Limits");

  await expect.element(page.getByText(/88% left/)).toBeVisible();
  expect(state.refreshProviders).not.toHaveBeenCalled();
});
