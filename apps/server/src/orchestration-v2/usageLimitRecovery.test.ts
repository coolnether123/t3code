import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import { EnvironmentId } from "@t3tools/contracts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import {
  classifyAntigravityPromptFailure,
  parseAntigravityResetAt,
} from "../provider/acp/AntigravityTurnOutcome.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
const nowUtc = DateTime.makeUnsafe(nowMs);

function makeCandidate(
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
): ProjectionStore.ProjectionLimitRecoveryCandidate {
  const failedAt = DateTime.makeUnsafe(nowMs - 10 * 60_000);
  return {
    id: ThreadId.make("thread:sticky-limit"),
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60 * 60_000)),
    latestRunId: RunId.make("run:sticky-1"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    autoResumeOnLimit: false,
    snoozedUntil: null,
    ...overrides,
  };
}

describe("sticky per-thread autoResumeOnLimit", () => {
  it("arms and resumes even when global autoResume is false and thread is settled", () => {
    const settledDefault = makeCandidate({
      settledOverride: "settled",
      autoResumeOnLimit: false,
    });
    assert.isNull(limitRecoveryCommand(settledDefault, true, nowMs));

    const settledSticky = makeCandidate({
      settledOverride: "settled",
      autoResumeOnLimit: true,
    });
    // Arms automatically even when global autoResume is false and thread is settled.
    const arm = limitRecoveryCommand(settledSticky, false, nowMs);
    assert.isNotNull(arm);
    assert.equal(arm!.type, "thread.metadata.update");
    if (arm!.type === "thread.metadata.update") {
      assert.equal(arm!.limitRecovery?.autoResume, true);
      assert.equal(arm!.limitRecovery?.runId, settledSticky.latestRunId);
      assert.equal(arm!.limitRecovery?.resetAt, settledSticky.usageLimitResetAt);
    }

    // Dispatches resume once resetMs <= nowMs, even while settledOverride === "settled".
    const armedSticky = makeCandidate({
      settledOverride: "settled",
      autoResumeOnLimit: true,
      limitRecovery: {
        runId: settledSticky.latestRunId!,
        resetAt: settledSticky.usageLimitResetAt!,
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("cmd:arm-1"),
      },
    });
    const afterResetMs = Date.parse(settledSticky.usageLimitResetAt!) + 1_000;
    const resume = limitRecoveryCommand(armedSticky, false, afterResetMs);
    assert.isNotNull(resume);
    assert.equal(resume!.type, "message.dispatch");
    if (resume!.type === "message.dispatch") {
      assert.equal(resume!.usageLimitContinuationOfRunId, settledSticky.latestRunId);
      assert.equal(resume!.text, "Continue where you left off.");
    }
  });

  it("parses Antigravity quota reset durations (compact and spaced) into ISO timestamps", () => {
    // Compact Go duration: "Resets in 1h26m21s"
    const compact = parseAntigravityResetAt(
      "Quota exhausted for this model. Resets in 1h26m21s.",
      nowUtc,
    );
    assert.equal(
      compact,
      DateTime.formatIso(DateTime.add(nowUtc, { hours: 1, minutes: 26, seconds: 21 })),
    );

    // Spaced duration: "Resets in 4m 42s"
    const spaced = parseAntigravityResetAt(
      "You have reached your quota. Resets in 4m 42s.",
      nowUtc,
    );
    assert.equal(spaced, DateTime.formatIso(DateTime.add(nowUtc, { minutes: 4, seconds: 42 })));

    // Direct ACP prompt error classification carries class: "usage_limit" and resetAt.
    const failure = classifyAntigravityPromptFailure(
      new Error("QUOTA_EXHAUSTED: Model quota reached. Resets in 1h26m21s."),
      nowUtc,
    );
    assert.isDefined(failure);
    assert.equal(failure!.class, "usage_limit");
    assert.equal(failure!.resetAt, compact);
  });

  it.effect(
    "preserves armed auto-resume across thread.settle and unsets settledOverride when quota resets",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("sticky-auto-resume-settled");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-sticky-auto-resume-",
          name: "sticky-auto-resume",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          // Global auto-resume is OFF; only sticky per-thread autoResumeOnLimit is ON!
          settings: { autoResumeLimitedThreads: false },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:sticky-auto-resume"),
            "Sticky Auto Resume",
          ),
        });
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(base),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:sticky-settled-resume");
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const watch = (
            predicate: (event: { readonly type: string; readonly payload?: any }) => boolean,
          ) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-sticky"),
            threadId,
            projectId: ProjectId.make("project:sticky"),
            title: "Otis #1",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          // Enable sticky autoResumeOnLimit via thread.metadata.update.
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("enable-sticky"),
            threadId,
            autoResumeOnLimit: true,
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).thread.autoResumeOnLimit,
            true,
          );

          const turnRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" && event.payload?.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-work"),
            threadId,
            messageId: MessageId.make("msg:start-work"),
            text: "Finish the task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnRunning);

          const started = turns[0]!;
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
          const now = yield* DateTime.now;
          const resetAt = parseAntigravityResetAt("Resets in 1m0s", now)!;
          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload?.id === started.turn.runId &&
              event.payload?.status === "failed",
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...turn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.id,
                runOrdinal: started.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Quota exhausted. Resets in 1m0s.",
                  code: "QUOTA_EXHAUSTED",
                  retryable: true,
                  resetAt,
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(started.events, event),
            { discard: true },
          );
          yield* Fiber.join(runFailed);
          yield* worker.drain();

          // Sweep arms auto-resume because thread.autoResumeOnLimit === true.
          yield* sweep;
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery?.autoResume,
            true,
          );

          // Settle the thread while waiting for reset — sticky flag preserves armed auto-resume!
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-while-waiting"),
            threadId,
          });
          const settledProjection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(settledProjection.thread.settledOverride, "settled");
          assert.equal(settledProjection.thread.limitRecovery?.autoResume, true);

          // Advance past reset and run sweep — thread automatically resumes AND unsets settledOverride!
          yield* TestClock.adjust("2 minutes");
          yield* sweep;
          const afterResume = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(afterResume.thread.settledOverride);
          assert.deepEqual(
            afterResume.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            ["Finish the task", "Continue where you left off."],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
