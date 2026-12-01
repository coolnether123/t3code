import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import { vi } from "vite-plus/test";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import { readClaudeSubscriptionWindows } from "../provider/ClaudeProvider.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClaudeQuotaSampler from "./ClaudeQuotaSampler.ts";
import {
  appendClaudeQuotaReadings,
  CLAUDE_QUOTA_HISTORY_FILE,
  claudeQuotaHistories,
  decodeClaudeQuotaHistory,
  emptyClaudeQuotaHistory,
} from "./claudeQuotaHistory.ts";

vi.mock("../provider/ClaudeProvider.ts", () => ({ readClaudeSubscriptionWindows: vi.fn() }));

describe("ClaudeQuotaSampler", () => {
  it.live("refreshes persisted cycles without a connected client", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-11-08T09:00:00.000Z");
      const clock = yield* Clock.Clock;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const historyPath = path.join(config.stateDir, CLAUDE_QUOTA_HISTORY_FILE);
      const sleeps = yield* Queue.unbounded<number>();
      const tick = yield* Queue.unbounded<void>();
      const window = {
        id: "seven_day",
        label: "Weekly",
        kind: "weekly" as const,
        usedPercent: 10,
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
      };
      const old = appendClaudeQuotaReadings(
        emptyClaudeQuotaHistory,
        [{ ...window, resetsAt: "2026-10-22T08:00:00.000Z" }],
        Date.parse("2026-10-19T15:09:00.000Z"),
      );
      yield* fs.writeFileString(historyPath, JSON.stringify(old));
      const read = vi.mocked(readClaudeSubscriptionWindows).mockReset();
      read.mockReturnValueOnce(
        Effect.succeed({
          _tag: "Windows",
          windows: [window],
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now + 45000)),
        }),
      );
      read.mockReturnValueOnce(
        Effect.succeed({
          _tag: "Windows",
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now + 105000)),
          windows: [{ ...window, usedPercent: 0, resetsAt: "2026-11-15T09:01:00.000Z" }],
        }),
      );
      const policy = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        snapshot: Effect.succeed({
          hostPower: {
            source: "unknown",
            idle: "unknown",
            idleSeconds: null,
            locked: "unknown",
            suspended: false,
            onBattery: "unknown",
            lowPowerMode: "unknown",
            thermalState: "unknown",
            stale: true,
            updatedAt: DateTime.makeUnsafe(now),
          },
          leases: [],
          activeForegroundLeaseCount: 0,
          activeScopeKeys: [],
          shouldRunOpportunisticWork: false,
          updatedAt: DateTime.makeUnsafe(now),
        }),
      });
      const testClock = Object.assign(Object.create(clock) as Clock.Clock, {
        sleep: (duration: Duration.Duration) =>
          Queue.offer(sleeps, Duration.toMillis(duration)).pipe(Effect.andThen(Queue.take(tick))),
      });
      const nextSleep = (stage: string) =>
        Queue.take(sleeps).pipe(
          Effect.timeout("5 seconds"),
          Effect.mapError(() => new Error(`Sampler did not schedule ${stage}`)),
        );
      yield* Effect.gen(function* () {
        yield* ClaudeQuotaSampler.make.pipe(Effect.provideService(Clock.Clock, testClock));
        expect(yield* nextSleep("initial delay")).toBe(45_000);
        expect(read).not.toHaveBeenCalled();
        yield* Queue.offer(tick, undefined);
        expect(yield* nextSleep("second reading")).toBe(60_000);
        const first = decodeClaudeQuotaHistory(JSON.parse(yield* fs.readFileString(historyPath)));
        expect(claudeQuotaHistories(first)[0]?.samples.at(-1)?.resetsAt).toBe(window.resetsAt);
        yield* Queue.offer(tick, undefined);
        expect(yield* nextSleep("third reading")).toBe(60_000);
        const second = decodeClaudeQuotaHistory(JSON.parse(yield* fs.readFileString(historyPath)));
        expect(claudeQuotaHistories(second)[0]?.samples.map((sample) => sample.resetsAt)).toEqual([
          "2026-10-22T08:00:00.000Z",
          window.resetsAt,
          "2026-11-15T09:01:00.000Z",
        ]);
        expect(read).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(policy));
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({ backgroundActivity: { profile: "performance" } }).pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "claude-quota-sampler" }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Effect.scoped,
    ),
  );
});
