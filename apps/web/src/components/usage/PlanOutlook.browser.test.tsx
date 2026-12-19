import { RegistryContext } from "@effect/atom-react";
import { resetScheduledPublicResetStoreForTests } from "@t3tools/client-runtime/publicResetHistory";
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummary,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { renderLocalizedMarkup } from "../../../test/renderLocalizedMarkup";
import { render } from "../../../test/render";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { TodayQuotaStrip } from "../otis/TodayQuotaStrip";
import { WeeklyLimits } from "./WeeklyLimits";
import { UsagePaceChart } from "./UsagePaceChart";
import { PlanOutlook } from "./PlanOutlook";

function withPresentations(presentations: Map<EnvironmentId, unknown>) {
  const original = environmentPresentations.presentationsWithProvidersAtom;
  const atom = Atom.make(
    presentations as unknown as typeof original extends Atom.Atom<infer T> ? T : never,
  );
  (
    environmentPresentations as { presentationsWithProvidersAtom: typeof original }
  ).presentationsWithProvidersAtom = atom;
  const registry = AtomRegistry.make();
  return {
    registry,
    [Symbol.dispose]() {
      (
        environmentPresentations as { presentationsWithProvidersAtom: typeof original }
      ).presentationsWithProvidersAtom = original;
      registry.dispose();
    },
  };
}

it("suppresses expired balances and model-only readings in both Plans views and the sidebar's accessible names", async () => {
  const environmentId = EnvironmentId.make("plans-test");
  const now = Date.parse("2026-12-01T06:30:00.000Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  using refreshSpy = vi.spyOn(serverEnvironment.refreshProviders, "run");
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
  const presentations = new Map<EnvironmentId, unknown>([
    [
      environmentId,
      {
        connection: { phase: "connected" },
        serverConfig: {
          weeklyPlanReadings: ["claude", "codex", "gemini"].map((plan) => ({
            plan,
            remaining: 27,
            observed: now - 60_000,
            reset: plan === "gemini" ? Date.parse(future) : now - 10_000,
          })),
          providers: [
            { enabled: true, driver: "claudeAgent" },
            { enabled: true, driver: "codex" },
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
      },
    ],
  ]);
  using scope = withPresentations(presentations);

  const cards = renderLocalizedMarkup(
    <RegistryContext.Provider value={scope.registry}>
      <PlanOutlook environmentId={environmentId} summary={summary} />
    </RegistryContext.Provider>,
  );
  expect(cards).not.toContain("% left");
  expect(cards).toContain("Weekly limit not reported");
  expect(cards).toContain("Weekly reset passed");
  await using screen = await render(
    <RegistryContext.Provider value={scope.registry}>
      <WeeklyLimits environmentId={environmentId} onOpen={() => {}} />
    </RegistryContext.Provider>,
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
  expect(refreshSpy).not.toHaveBeenCalled();
});

it.each(["runs out", "unused"])("explains the %s forecast and weekly reset", async (kind) => {
  const id = EnvironmentId.make("saved-plans");
  const now = Date.parse("2026-12-06T17:00:00Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const reading = { plan: "gemini", remaining: 92.5, observed: now, reset: now + 2 * 86400_000 };
  const forecast = kind === "runs out" ? { runsOutAt: now + 86400_000 } : { unused: 47 };
  using scope = withPresentations(
    new Map([
      [id, { serverConfig: { providers: [], weeklyPlanReadings: [{ ...reading, ...forecast }] } }],
    ]),
  );

  await using screen = await render(
    <RegistryContext.Provider value={scope.registry}>
      <WeeklyLimits environmentId={id} onOpen={() => {}} />
    </RegistryContext.Provider>,
  );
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

it("auto-hides disabled providers from WeeklyLimits and returns null when none are enabled", async () => {
  const id = EnvironmentId.make("disabled-providers");
  const now = Date.parse("2026-12-06T17:00:00Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const reset = now + 2 * 86400_000;
  const readings = [
    { plan: "claude", remaining: 50, observed: now, reset },
    { plan: "codex", remaining: 82, observed: now, reset },
    { plan: "gemini", remaining: 91.5, observed: now, reset },
  ];

  {
    using scope = withPresentations(
      new Map([
        [
          id,
          {
            serverConfig: {
              providers: [
                { enabled: false, driver: "claudeAgent" },
                { enabled: true, driver: "codex" },
                { enabled: true, driver: "antigravity" },
              ],
              weeklyPlanReadings: readings,
            },
          },
        ],
      ]),
    );
    await using screen = await render(
      <RegistryContext.Provider value={scope.registry}>
        <WeeklyLimits environmentId={id} onOpen={() => {}} />
      </RegistryContext.Provider>,
    );
    const visibleLabels = Array.from(screen.container.querySelectorAll("button")).map(
      (button) => button.textContent,
    );
    expect(visibleLabels).toHaveLength(2);
    expect(visibleLabels[0]).toContain("Codex");
    expect(visibleLabels[1]).toContain("Gemini");
    expect(screen.container.textContent).not.toContain("Claude");

    const outlookMarkup = renderLocalizedMarkup(
      <RegistryContext.Provider value={scope.registry}>
        <PlanOutlook environmentId={id} summary={null} />
      </RegistryContext.Provider>,
    );
    expect(outlookMarkup).toContain("Codex");
    expect(outlookMarkup).toContain("Gemini");
    expect(outlookMarkup).not.toContain("Claude");
  }

  // Re-enabling Claude brings it back automatically.
  {
    using scope = withPresentations(
      new Map([
        [
          id,
          {
            serverConfig: {
              providers: [
                { enabled: true, driver: "claudeAgent" },
                { enabled: true, driver: "codex" },
                { enabled: true, driver: "antigravity" },
              ],
              weeklyPlanReadings: readings,
            },
          },
        ],
      ]),
    );
    await using reenabled = await render(
      <RegistryContext.Provider value={scope.registry}>
        <WeeklyLimits environmentId={id} onOpen={() => {}} />
      </RegistryContext.Provider>,
    );
    expect(reenabled.container.querySelectorAll("button")).toHaveLength(3);
    expect(reenabled.container.textContent).toContain("Claude");
  }

  // Zero enabled tracked providers hides the whole section instead of an empty header.
  {
    using scope = withPresentations(
      new Map([
        [
          id,
          {
            serverConfig: {
              providers: [
                { enabled: false, driver: "claudeAgent" },
                { enabled: false, driver: "codex" },
                { enabled: false, driver: "antigravity" },
              ],
              weeklyPlanReadings: readings,
            },
          },
        ],
      ]),
    );
    await using empty = await render(
      <RegistryContext.Provider value={scope.registry}>
        <WeeklyLimits environmentId={id} onOpen={() => {}} />
      </RegistryContext.Provider>,
    );
    expect(empty.container.querySelector("section")).toBeNull();
    expect(empty.container.textContent).toBe("");
  }
});

it("shows Thibault's scheduled Codex reset in WeeklyLimits and TodayQuotaStrip without duplicating status requests", async () => {
  resetScheduledPublicResetStoreForTests();
  using _resetStore = {
    [Symbol.dispose]() {
      resetScheduledPublicResetStoreForTests();
      vi.unstubAllGlobals();
    },
  };
  const id = EnvironmentId.make("thibault-scheduled-reset");
  // Sat Dec 19, 2026 12:00 PM CST (18:00Z).
  // Thibault reset: Sat Dec 19, 2026 6:00 PM CST (2026-12-20T00:00:00.000Z).
  // Codex natural weekly reset: Mon Dec 21, 2026 4:00 PM CST (2026-12-21T22:00:00.000Z).
  const now = Date.parse("2026-12-19T18:00:00.000Z");
  const naturalReset = Date.parse("2026-12-21T22:00:00.000Z");
  const scheduledFor = "2026-12-20T00:00:00.000Z";
  const announcement = "OK fine. Reset landing tomorrow by 4pm PST. Merry GPT-6.3 Astra.";
  using clock = vi.spyOn(Date, "now").mockReturnValue(now);

  const fetchMock = vi.fn().mockImplementation(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          data: {
            scheduled_reset: {
              id: "2134162240869916889",
              status: "scheduled",
              reset_type: "regular",
              announced_at: "2026-12-19T05:41:43.000Z",
              scheduled_for: scheduledFor,
              text: announcement,
              source: {
                type: "x_post",
                author: "thsottiaux",
                url: "https://x.com/thsottiaux/status/2134162240869916889",
              },
            },
          },
          meta: { api_version: "v1", generated_at: "2026-12-19T17:59:00.000Z" },
        }),
      ),
    ),
  );
  vi.stubGlobal("fetch", fetchMock);

  using scope = withPresentations(
    new Map([
      [
        id,
        {
          serverConfig: {
            providers: [
              { enabled: false, driver: "claudeAgent" },
              { enabled: true, driver: "codex" },
              { enabled: true, driver: "antigravity" },
            ],
            weeklyPlanReadings: [
              { plan: "codex", remaining: 0, observed: now - 60_000, reset: naturalReset },
              { plan: "gemini", remaining: 78.5, observed: now - 60_000, reset: naturalReset },
            ],
          },
        },
      ],
    ]),
  );

  await using screen = await render(
    <RegistryContext.Provider value={scope.registry}>
      <WeeklyLimits environmentId={id} onOpen={() => {}} />
      <TodayQuotaStrip environmentId={id} />
    </RegistryContext.Provider>,
  );

  // Both WeeklyLimits and TodayQuotaStrip subscribe, but only one status fetch is issued.
  await expect.poll(() => fetchMock.mock.calls.length).toBe(1);
  expect(String(fetchMock.mock.calls[0]![0])).toBe("https://codex-resets.com/api/v1/status");

  const samples = [
    {
      observedAt: new Date(now - 60000).toISOString(),
      remainingPercent: 30,
      resetsAt: new Date(naturalReset).toISOString(),
    },
  ];
  await using usage = await render(
    <RegistryContext.Provider value={scope.registry}>
      <PlanOutlook
        environmentId={id}
        summary={{
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: samples[0]!.observedAt,
          timeZone: "UTC",
          sinceDay: UsageDay.make("2026-12-19"),
          untilDay: UsageDay.make("2026-12-19"),
          buckets: [],
          sources: [],
          pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 0 },
          scanDurationMs: 0,
          quotaHistory: { samples, status: "ready", message: null, source: "fixture" },
        }}
      />
      <UsagePaceChart samples={samples} />
    </RegistryContext.Provider>,
  );
  expect(usage.container.querySelector("#plans")?.textContent).toContain("Thibault");
  expect(usage.container.querySelector("#plans")?.textContent).not.toContain("Claude");
  expect(usage.container.querySelector('svg line[aria-label="Thibault"]')).not.toBeNull();
  expect(usage.container.textContent).toContain("6h 0m");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const weeklyCodex = screen.container.querySelector("section button")!;
  await expect.poll(() => weeklyCodex.textContent).toContain("back Sat 6 PM (Thibault)");
  expect(weeklyCodex.textContent).not.toContain("Mon 4 PM");
  const weeklyLabel = weeklyCodex.getAttribute("aria-label") ?? "";
  expect(weeklyLabel).toContain("Sat 6 PM");
  expect(weeklyLabel).toContain("Mon 4 PM");
  expect(weeklyLabel).toContain(announcement);

  const todayCodex = screen.container.querySelector('[data-today-quota-plan="codex"]')!;
  expect(todayCodex.textContent).toContain("back Sat 6 PM (Thibault)");
  const todayLabel = todayCodex.getAttribute("aria-label") ?? "";
  expect(todayLabel).toContain("Sat 6 PM");
  expect(todayLabel).toContain("Mon 4 PM");
  expect(todayLabel).toContain(announcement);

  // Once the scheduled reset time passes, WeeklyLimits falls back to Codex's natural weekly reset.
  const afterNow = Date.parse("2026-12-20T00:05:00.000Z");
  clock.mockReturnValue(afterNow);
  using afterScope = withPresentations(
    new Map([
      [
        id,
        {
          serverConfig: {
            providers: [
              { enabled: false, driver: "claudeAgent" },
              { enabled: true, driver: "codex" },
              { enabled: true, driver: "antigravity" },
            ],
            weeklyPlanReadings: [
              { plan: "codex", remaining: 0, observed: afterNow - 60_000, reset: naturalReset },
              { plan: "gemini", remaining: 78.5, observed: afterNow - 60_000, reset: naturalReset },
            ],
          },
        },
      ],
    ]),
  );
  await using afterReset = await render(
    <RegistryContext.Provider value={afterScope.registry}>
      <WeeklyLimits environmentId={id} onOpen={() => {}} />
    </RegistryContext.Provider>,
  );
  const fallbackCodex = afterReset.container.querySelector("section button")!;
  expect(fallbackCodex.textContent).toContain("back Mon 4 PM");
  expect(fallbackCodex.textContent).not.toContain("Thibault");
});

it("swaps WeeklyLimits day and time to in X hours on hover and restores it on unhover", async () => {
  const id = EnvironmentId.make("hover-countdown");
  const now = Date.parse("2026-12-19T21:15:00.000Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  // 2h 45m from now (2.8 hours) and 48 hours from now
  const codexReset = now + (2 * 60 + 45) * 60_000;
  const geminiReset = now + 48 * 3_600_000;
  using scope = withPresentations(
    new Map([
      [
        id,
        {
          serverConfig: {
            providers: [
              { enabled: true, driver: "codex" },
              { enabled: true, driver: "antigravity" },
            ],
            weeklyPlanReadings: [
              { plan: "codex", remaining: 0, observed: now - 60_000, reset: codexReset },
              { plan: "gemini", remaining: 82, observed: now - 60_000, reset: geminiReset },
            ],
          },
        },
      ],
    ]),
  );

  await using screen = await render(
    <RegistryContext.Provider value={scope.registry}>
      <div>
        <WeeklyLimits environmentId={id} onOpen={() => {}} />
        <div data-outside="">outside</div>
      </div>
    </RegistryContext.Provider>,
  );

  const timeSpans = Array.from(screen.container.querySelectorAll<HTMLElement>("[data-limit-time]"));
  expect(timeSpans).toHaveLength(2);
  const codexTime = timeSpans[0]!;
  const geminiTime = timeSpans[1]!;
  const outside = screen.container.querySelector<HTMLElement>("[data-outside]")!;

  expect(codexTime.textContent).toBe("back Sat 6 PM");
  expect(geminiTime.textContent).toBe("resets Mon 3 PM");

  await userEvent.hover(codexTime);
  await expect.poll(() => codexTime.textContent).toBe("in 2.8 hours");
  expect(geminiTime.textContent).toBe("resets Mon 3 PM");

  await userEvent.hover(outside);
  await expect.poll(() => codexTime.textContent).toBe("back Sat 6 PM");

  await userEvent.hover(geminiTime);
  await expect.poll(() => geminiTime.textContent).toBe("in 48 hours");

  await userEvent.hover(outside);
  await expect.poll(() => geminiTime.textContent).toBe("resets Mon 3 PM");
});
