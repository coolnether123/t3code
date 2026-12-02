import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummary,
} from "@t3tools/contracts";
import { renderLocalizedMarkup } from "../../../test/renderLocalizedMarkup";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { OtisPlanStrip } from "../otis/sidebar/OtisPlanStrip";
import { PlanOutlook } from "./PlanOutlook";

const state = vi.hoisted(() => ({
  presentations: new Map(),
  threads: [] as Array<{ environmentId: EnvironmentId; latestRun: { completedAt: string } }>,
  refreshProviders: vi.fn(),
  history: vi.fn(),
  useUsage: vi.fn(),
}));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => state.presentations,
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useQuietThreadShells: () => state.threads,
}));
vi.mock("../../state/usage", () => ({ useUsage: state.useUsage }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.refreshProviders }));

it("suppresses expired balances and model-only readings in both Plans views and the sidebar's accessible names", async () => {
  const environmentId = EnvironmentId.make("plans-test");
  const now = Date.parse("2026-12-01T06:30:00.000Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const observedAt = new Date(now - 60_000).toISOString();
  const sample = {
    observedAt,
    resetsAt: new Date(now - 10_000).toISOString(),
    remainingPercent: 27,
  };
  const future = new Date(now + 86400_000).toISOString();
  const day = UsageDay.make(observedAt.slice(0, 10));
  const summary = {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: observedAt,
    timeZone: "UTC",
    sinceDay: day,
    untilDay: day,
    buckets: [],
    sources: [],
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 0 },
    scanDurationMs: 0,
    quotaHistory: { status: "ready", samples: [sample], message: null, source: "test" },
    providerQuotaHistories: [
      {
        provider: "claude",
        windowId: "seven_day",
        kind: "weekly",
        label: "Weekly",
        status: "ready",
        message: null,
        samples: [sample],
      },
      {
        provider: "antigravity",
        windowId: "antigravity/gemini-weekly",
        kind: "weekly",
        label: "Weekly",
        status: "ready",
        message: null,
        samples: [{ ...sample, resetsAt: future }],
      },
    ],
  } satisfies UsageSummary;
  state.presentations.set(environmentId, {
    connection: { phase: "connected" },
    serverConfig: {
      providers: [
        {
          enabled: true,
          driver: "antigravity",
          usageLimits: {
            checkedAt: new Date(now).toISOString(),
            windows: [
              {
                id: "model:neon:weekly",
                kind: "weekly",
                label: "Neon",
                usedPercent: 0,
                resetsAt: future,
              },
            ],
          },
        },
      ],
    },
  });
  state.useUsage.mockReturnValue({
    environments: [{ environmentId, summary }],
    refresh: state.history,
  });
  const cards = renderLocalizedMarkup(
    <PlanOutlook environmentId={environmentId} summary={summary} refreshHistory={state.history} />,
  );
  expect(cards).not.toContain("% left");
  expect(cards).toContain("Weekly limit not reported");
  expect(cards).toContain("Weekly reset passed");
  let finish!: () => void;
  state.refreshProviders.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await using screen = await render(
    <OtisPlanStrip environmentId={environmentId} onOpen={() => {}} />,
  );
  await vi.waitFor(() =>
    expect(state.refreshProviders).toHaveBeenCalledWith({
      environmentId,
      input: { limitsOnly: true },
    }),
  );
  expect(state.history).not.toHaveBeenCalled();
  finish();
  await vi.waitFor(() => expect(state.history).toHaveBeenCalled());
  const buttons = Array.from(screen.container.querySelectorAll("button"));
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    expect.stringContaining("Claude. Weekly reset passed"),
    expect.stringContaining("Codex. Weekly reset passed"),
    expect.stringContaining("Gemini. Weekly limit not reported"),
  ]);
  for (const button of buttons) {
    expect(button.textContent).not.toContain("%");
    expect(button.getAttribute("aria-label")).not.toContain("%");
  }
});

it("refreshes visible weekly limits after a completed run on that environment", async () => {
  const environmentId = EnvironmentId.make("plans-turn-test");
  const now = Date.parse("2026-12-01T06:30:00.000Z");
  using clock = vi.spyOn(Date, "now").mockReturnValue(now);
  state.refreshProviders.mockReset().mockResolvedValue(undefined);
  state.history.mockReset().mockResolvedValue([]);
  state.presentations.set(environmentId, {
    connection: { phase: "connected" },
    serverConfig: { providers: [] },
  });
  state.useUsage.mockReturnValue({ environments: [], refresh: state.history });
  state.threads = [];
  const strip = () => <OtisPlanStrip environmentId={environmentId} onOpen={() => {}} />;
  await using screen = await render(strip());
  await vi.waitFor(() => expect(state.history).toHaveBeenCalledTimes(1));
  // The shared provider probe is throttled for five minutes.
  const completed = now + 6 * 60_000;
  clock.mockReturnValue(completed);
  state.threads = [
    { environmentId, latestRun: { completedAt: new Date(completed).toISOString() } },
  ];
  await screen.rerender(strip());
  await vi.waitFor(() => expect(state.refreshProviders).toHaveBeenCalledTimes(2));
  expect(state.history).toHaveBeenCalledTimes(2);
});
