import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummary,
} from "@t3tools/contracts";
import { renderLocalizedMarkup } from "../../../test/renderLocalizedMarkup";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { OtisPlanStrip } from "../otis/sidebar/OtisPlanStrip";
import { PlanOutlook } from "./PlanOutlook";

const state = vi.hoisted(() => ({
  presentations: new Map(),
  refreshProviders: vi.fn(),
  history: vi.fn(),
  useUsage: vi.fn(),
}));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => state.presentations,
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
      weeklyPlanReadings: ["claude", "codex", "gemini"].map((plan) => ({
        plan,
        remaining: 27,
        observed: now - 60_000,
        reset: plan === "gemini" ? Date.parse(future) : now - 10_000,
      })),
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
    <PlanOutlook environmentId={environmentId} summary={summary} />,
  );
  expect(cards).not.toContain("% left");
  expect(cards).toContain("Weekly limit not reported");
  expect(cards).toContain("Weekly reset passed");
  await using screen = await render(
    <OtisPlanStrip environmentId={environmentId} onOpen={() => {}} />,
  );
  const buttons = Array.from(screen.container.querySelectorAll("button"));
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    expect.stringContaining("waiting for a reading"),
    expect.stringContaining("waiting for a reading"),
    expect.stringContaining("no reading yet"),
  ]);
  for (const button of buttons) {
    expect(button.textContent).not.toContain("%");
    expect(button.getAttribute("aria-label")).not.toContain("%");
  }
  expect(state.refreshProviders).not.toHaveBeenCalled();
  expect(state.useUsage).not.toHaveBeenCalled();
});

it.each(["runs out", "unused"])("explains the %s forecast and weekly reset", async (kind) => {
  const id = EnvironmentId.make("saved-plans");
  const now = Date.parse("2026-12-06T17:00:00Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const reading = { plan: "gemini", remaining: 92.5, observed: now, reset: now + 2 * 86400_000 };
  const forecast = kind === "runs out" ? { runsOutAt: now + 86400_000 } : { unused: 47 };
  state.presentations.set(id, {
    serverConfig: { providers: [], weeklyPlanReadings: [{ ...reading, ...forecast }] },
  });
  await using screen = await render(<OtisPlanStrip environmentId={id} onOpen={() => {}} />);
  const gemini = screen.container.querySelectorAll("button")[2]!;
  expect(gemini.textContent).toContain(
    kind === "runs out" ? "runs out Mon 11 AM" : "resets Tue 11 AM",
  );
  expect(gemini.getAttribute("aria-label")).toContain("resets Tue 11 AM.");
  expect(gemini.getAttribute("aria-label")).toContain(
    kind === "runs out" ? "Predicted to run out" : "about 47% unused at reset.",
  );
  screen.container.querySelectorAll("button")[1]!.focus();
  await userEvent.keyboard("{Tab}");
  await expect
    .poll(() => document.querySelector('[data-slot="tooltip-viewport"]')?.textContent)
    .toBe(gemini.getAttribute("aria-label"));
});
