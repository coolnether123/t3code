import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { OtisChat } from "./OtisChat";

const NOW = "2026-12-19T09:00:00.000Z";
const NOW_UTC = DateTime.makeUnsafe(NOW);

function makeOtisShell(overrides: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  const envId = EnvironmentId.make("env:pc");
  const threadId = ThreadId.make("thread:otis-1");
  const projectId = ProjectId.make("project:dev");
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    environmentId: envId,
    id: threadId,
    projectId,
    title: "Otis #1",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: {
      runId: RunId.make("run:1"),
      status: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      assistantMessageId: null,
    },
    runtime: null,
    latestUserMessageAt: NOW,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    lastVisitedAt: NOW,
    source: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: "Otis #1",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: RunId.make("run:1"),
      activeRunId: null,
      status: "completed",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: NOW_UTC,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
      itemCount: 1,
      visibleItemCount: 1,
      createdAt: NOW_UTC,
      updatedAt: NOW_UTC,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    },
    ...overrides,
  };
}

it.each([
  {
    name: "working",
    thread: makeOtisShell({
      runtime: {
        status: "running",
        activeRunId: RunId.make("run:2"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: NOW,
      },
    }),
    expectedStatus: "working",
    expectedLabel: "Working",
    expectPulse: true,
  },
  {
    name: "approval",
    thread: makeOtisShell({
      hasPendingApprovals: true,
      source: {
        ...makeOtisShell().source,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req:approve"),
          kind: "command",
          createdAt: NOW_UTC,
          text: "Run deploy script?",
        },
      },
    }),
    expectedStatus: "approval",
    expectedLabel: "Approval",
    expectPulse: false,
  },
  {
    name: "input",
    thread: makeOtisShell({
      hasPendingUserInput: true,
      source: {
        ...makeOtisShell().source,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req:input"),
          kind: "user_input",
          createdAt: NOW_UTC,
          text: "Which branch?",
        },
      },
    }),
    expectedStatus: "input",
    expectedLabel: "Needs input",
    expectPulse: false,
  },
  {
    name: "ready",
    thread: makeOtisShell(),
    expectedStatus: "ready",
    expectedLabel: "Idle",
    expectPulse: false,
  },
])(
  "shows live $name status next to Otis #1",
  async ({ thread, expectedStatus, expectedLabel, expectPulse }) => {
    const envId = EnvironmentId.make("env:pc");
    const otisId = ThreadId.make("thread:otis-1");
    const registry = AtomRegistry.make({
      initialValues: [[serverEnvironment.openOtis.permissionAtom(envId), true]],
    });
    using _disposeRegistry = { [Symbol.dispose]: () => registry.dispose() };
    using _openOtis = vi
      .spyOn(serverEnvironment.openOtis, "run")
      .mockReturnValue(Effect.succeed(otisId));
    const onOpen = vi.fn();

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <OtisChat environmentId={envId} thread={thread} onOpen={onOpen} />
      </RegistryContext.Provider>,
    );

    await expect.element(page.getByRole("button", { name: /Otis #1/ })).toBeVisible();
    const badge = screen.container.querySelector(`[data-otis-status="${expectedStatus}"]`);
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain(expectedLabel);
    const dot = badge?.querySelector("span[aria-hidden]");
    expect(dot?.className.includes("animate-pulse") ?? false).toBe(expectPulse);

    await page.getByRole("button", { name: /Otis #1/ }).click();
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(otisId));
  },
);
