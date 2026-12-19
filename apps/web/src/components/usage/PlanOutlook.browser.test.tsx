import { RegistryContext } from "@effect/atom-react";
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
import { WeeklyLimits } from "./WeeklyLimits";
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
