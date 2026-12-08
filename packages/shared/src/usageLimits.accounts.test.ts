import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { collectLimitAccounts } from "./usageLimits.ts";

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const checkedAt = "2026-09-03T11:00:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const laptop = { entry: { target: { label: "Laptop" } } };

it("uses Jared's Claude pool when both account environments are selected", () => {
  const native = (usedPercent: number) =>
    provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      usageLimits: { checkedAt, windows: [{ ...window, id: "seven_day_fable", usedPercent }] },
    });
  const pc = { ...laptop, serverConfig: { usageAccount: "jared", providers: [native(20)] } };
  const elora = {
    ...laptop,
    serverConfig: { usageAccount: "christine", providers: [native(99)] },
  };
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const input = new Map([
    [envA, pc],
    [envB, elora],
  ]);
  expect(
    collectLimitAccounts(input).map((account) => account.limits.windows[0]?.usedPercent),
  ).toEqual([20]);
  expect(collectLimitAccounts(new Map([[envB, elora]]))[0]?.limits.windows[0]?.usedPercent).toBe(
    99,
  );
});
