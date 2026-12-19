import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type AuthSessionState,
  type EnvironmentMachineKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentSession } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import type { TodayReadFn } from "../../state/today";
import { SidebarProvider } from "../ui/sidebar";
import { TodayWorkspace } from "./Today";

const FIXED_NOW = 1_766_102_400_000;
const NOW_ISO = new Date(FIXED_NOW).toISOString();
const NOW_UTC = DateTime.makeUnsafe(NOW_ISO);

function makeThreadShell(input: {
  environmentId: string;
  id: string;
  title: string;
  updatedAt?: string;
  archivedAt?: string | null;
  snoozedUntil?: string | null;
  settledOverride?: "settled" | "active" | null;
  settledAt?: string | null;
  createdBy?: "user" | "agent";
  hasPendingApprovals?: boolean;
  hasPendingUserInput?: boolean;
  pendingRuntimeRequest?: EnvironmentThreadShell["source"]["pendingRuntimeRequest"];
  waitingQuestion?: EnvironmentThreadShell["source"]["waitingQuestion"];
  lastError?: string | null;
  failed?: boolean;
}): EnvironmentThreadShell {
  const environmentId = EnvironmentId.make(input.environmentId);
  const id = ThreadId.make(input.id);
  const projectId = ProjectId.make("proj:dev");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const updatedAt = input.updatedAt ?? NOW_ISO;
  const updatedUtc = DateTime.makeUnsafe(updatedAt);
  return {
    environmentId,
    id,
    projectId,
    title: input.title,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: {
      runId: RunId.make(`run:${input.id}`),
      status: input.failed ? "failed" : "completed",
      requestedAt: updatedAt,
      startedAt: updatedAt,
      completedAt: updatedAt,
      assistantMessageId: null,
    },
    runtime: input.failed
      ? {
          status: "failed",
          activeRunId: null,
          providerInstanceId,
          providerName: "Codex",
          lastError: input.lastError ?? "Build failed",
          updatedAt,
        }
      : null,
    latestUserMessageAt: updatedAt,
    hasPendingApprovals: input.hasPendingApprovals ?? false,
    hasPendingUserInput: input.hasPendingUserInput ?? false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: updatedAt,
    updatedAt,
    archivedAt: input.archivedAt ?? null,
    deletedAt: null,
    settledOverride: input.settledOverride ?? null,
    settledAt: input.settledAt ?? null,
    unsettledAt: null,
    snoozedUntil: input.snoozedUntil ?? null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    lastVisitedAt: null,
    source: {
      createdBy: input.createdBy ?? "user",
      creationSource: input.createdBy === "agent" ? "server" : "web",
      id,
      projectId,
      title: input.title,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: RunId.make(`run:${input.id}`),
      activeRunId: null,
      status: input.failed ? "failed" : "completed",
      lastError: input.lastError ?? null,
      pendingRuntimeRequest: input.pendingRuntimeRequest ?? null,
      waitingQuestion: input.waitingQuestion ?? null,
      latestVisibleMessage: null,
      latestUserMessageAt: updatedUtc,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
      itemCount: 1,
      visibleItemCount: 1,
      createdAt: updatedUtc,
      updatedAt: updatedUtc,
      archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    },
  };
}

it.each([1440, 390])(
  "renders full-pane Today workspace, filters, settles, and reopens at %i",
  async (width) => {
    await page.viewport(width, 840);
    let workState = "open";
    const read: TodayReadFn = (_environmentId, input) => {
      if (input.body) {
        return Promise.resolve({ rows: "[]", fetchedAt: FIXED_NOW });
      }
      if (input.mode === "Work" && input.action === "done") workState = "done";
      if (input.mode === "Work" && input.action === "reopen") workState = "reopened";
      const base = {
        version: 1,
        next: "Review this item",
        think: "Double-check timeline",
        unchecked: "None",
        changed: "New",
        fix: "Review this item",
        proof: null,
        undo: false,
        latest: "2026-12-19",
      };
      const personalRows = [
        {
          ...base,
          id: "p-bill",
          section: "bills",
          band: "Today",
          title: "Pay electric bill",
          state: "open",
        },
        {
          ...base,
          id: "p-sec",
          section: "account-security",
          band: "This week",
          title: "Bank security notice",
          state: "open",
        },
        {
          ...base,
          id: "p-auto",
          section: "card-statements",
          band: "This week",
          title: "Monthly statement",
          state: "auto",
          proof: "Receipt confirmed",
        },
      ];
      const workRows = [
        {
          ...base,
          id: "w-1",
          section: "Support",
          band: "Today",
          title: "Work card",
          state: workState,
          move: "You",
          days: 3,
        },
        {
          ...base,
          id: "w-2",
          section: "work-correspondence",
          band: "This week",
          title: "Returned item",
          state: "auto",
          proof: "Receipt confirmed",
        },
      ];
      return Promise.resolve({
        rows: JSON.stringify(input.mode === "Personal" ? personalRows : workRows),
        thread: input.action === "chat" ? "linked" : undefined,
        fetchedAt: FIXED_NOW,
      });
    };
    const open = vi.fn();
    await using _screen = await render(
      <SidebarProvider>
        <TodayWorkspace read={read} environmentId={EnvironmentId.make("test")} onOpen={open} />
      </SidebarProvider>,
    );

    // Renders full-pane Personal view immediately without opening a dialog.
    await expect.element(page.getByText("Pay electric bill")).toBeVisible();
    await expect.element(page.getByText("Bank security notice")).toBeVisible();

    // Human-readable category pills filter the list cleanly.
    await page.getByRole("button", { name: /Account Security/ }).click();
    await expect.element(page.getByText("Bank security notice")).toBeVisible();
    await expect.element(page.getByText("Pay electric bill")).not.toBeInTheDocument();
    await page.getByRole("button", { name: /^All/ }).click();

    // Switch to Work space and verify Support turn badge + Done + Sorting + Reopen + Chat.
    await page
      .getByRole("group", { name: "Today spaces" })
      .getByRole("button", { name: /^Work\b/ })
      .click();
    await expect.element(page.getByText("Work card")).toBeVisible();
    await expect.element(page.getByText("Your turn · 3d")).toBeVisible();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect.element(page.getByText("Work card")).not.toBeInTheDocument();

    await page.getByRole("button", { name: /Review \/ Sorting/ }).click();
    await expect.element(page.getByText("Receipt confirmed")).toBeVisible();
    await page.getByRole("button", { name: "Reopen", exact: true }).first().click();

    await page.getByRole("button", { name: /Back to Today/ }).click();
    await page.getByText("Details and chat").click();
    await page.getByRole("button", { name: "Start chat", exact: true }).click();
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
  },
);

it("paginates large Review / Sorting lists and filters via search", async () => {
  await page.viewport(1440, 840);
  const sortingRows = Array.from({ length: 55 }, (_, i) => ({
    id: `sort-${i}`,
    version: 1,
    section: i % 2 === 0 ? "account-activity" : "deliveries",
    band: "This week",
    title: `Archived notice #${i + 1}`,
    state: "auto",
    next: "Auto-filed",
    think: "Filed",
    unchecked: "None",
    changed: "Today",
    fix: "Auto-filed",
    proof: `Proof #${i + 1}`,
    undo: false,
    latest: null,
  }));

  const read: TodayReadFn = (_environmentId, input) => {
    if (input.body) return Promise.resolve({ rows: "[]" });
    return Promise.resolve({ rows: JSON.stringify(sortingRows), fetchedAt: FIXED_NOW });
  };

  await using _screen = await render(
    <SidebarProvider>
      <TodayWorkspace read={read} environmentId={EnvironmentId.make("test")} onOpen={vi.fn()} />
    </SidebarProvider>,
  );

  await page.getByRole("button", { name: /Review \/ Sorting/ }).click();
  await expect.element(page.getByText("Showing 40 of 55 items")).toBeVisible();
  await expect.element(page.getByText("Archived notice #55")).not.toBeInTheDocument();

  await page.getByRole("button", { name: /Show more \(15 remaining\)/ }).click();
  await expect.element(page.getByText("Archived notice #55")).toBeVisible();

  await page.getByRole("searchbox", { name: "Search items" }).fill("notice #42");
  await expect.element(page.getByText("Showing 1 of 1 items")).toBeVisible();
  await expect.element(page.getByText("Archived notice #42")).toBeVisible();
});

it("renders TodayQuotaStrip (hiding disabled Claude) and unified PC/Elora Needs You with inline approval", async () => {
  await page.viewport(1440, 840);
  using _clock = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW);

  const pcEnvId = EnvironmentId.make("env:pc");
  const eloraEnvId = EnvironmentId.make("env:elora");
  const reset = FIXED_NOW + 2 * 86_400_000;
  const approvalReqId = RuntimeRequestId.make("req:elora-approve");
  const eloraThreadId = ThreadId.make("thread-elora-approve");
  const eloraRef = scopeThreadRef(eloraEnvId, eloraThreadId);

  const presentations = new Map<EnvironmentId, unknown>([
    [
      pcEnvId,
      {
        serverConfig: {
          providers: [
            { enabled: false, driver: "claudeAgent" },
            { enabled: true, driver: "codex" },
            { enabled: true, driver: "antigravity" },
          ],
          weeklyPlanReadings: [
            { plan: "claude", remaining: 40, observed: FIXED_NOW, reset },
            {
              plan: "codex",
              remaining: 78,
              observed: FIXED_NOW,
              reset,
              runsOutAt: FIXED_NOW + 86_400_000,
            },
            { plan: "gemini", remaining: 94.2, observed: FIXED_NOW, reset },
          ],
        },
      },
    ],
  ]);

  const identities = [
    { environmentId: pcEnvId, label: "This computer" },
    { environmentId: eloraEnvId, label: "Elora" },
  ];
  const machines = new Map<EnvironmentId, EnvironmentMachineKind>([
    [pcEnvId, "desktop"],
    [eloraEnvId, "server"],
  ]);

  const threads = [
    makeThreadShell({
      environmentId: "env:elora",
      id: "thread-elora-approve",
      title: "Elora database migration",
      hasPendingApprovals: true,
      pendingRuntimeRequest: {
        id: approvalReqId,
        kind: "command",
        createdAt: NOW_UTC,
        text: "Run migration on Elora?",
      },
    }),
    // Duplicate of same requestId should be deduped.
    makeThreadShell({
      environmentId: "env:pc",
      id: "thread-pc-dup",
      title: "Duplicate relay mirror",
      hasPendingApprovals: true,
      pendingRuntimeRequest: {
        id: approvalReqId,
        kind: "command",
        createdAt: NOW_UTC,
        text: "Run migration on Elora?",
      },
    }),
    makeThreadShell({
      environmentId: "env:pc",
      id: "thread-pc-question",
      title: "PC morning brief",
      waitingQuestion: {
        id: MessageId.make("msg:q-1"),
        text: "Want me to include calendar notes?",
      },
    }),
    // Snoozed thread should be excluded.
    makeThreadShell({
      environmentId: "env:pc",
      id: "thread-snoozed",
      title: "Snoozed approval",
      snoozedUntil: "2099-01-01T00:00:00.000Z",
      hasPendingApprovals: true,
    }),
    // Already-settled thread should be excluded.
    makeThreadShell({
      environmentId: "env:pc",
      id: "thread-settled",
      title: "Settled failed run",
      settledOverride: "settled",
      settledAt: NOW_ISO,
      failed: true,
    }),
    // Agent-spawned background failed thread without approval/question should be excluded.
    makeThreadShell({
      environmentId: "env:pc",
      id: "thread-agent-bg",
      title: "Agent worker quota hit",
      createdBy: "agent",
      failed: true,
    }),
  ];

  const operateSession = {
    authenticated: true,
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthSettingsWriteScope],
  } as unknown as AuthSessionState;

  const operateSessionAtom = Atom.make<AsyncResult.AsyncResult<AuthSessionState, never>>(
    AsyncResult.success(operateSession),
  );
  using _sessionAtom = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(
      operateSessionAtom as unknown as ReturnType<typeof environmentSession.sessionStateAtom>,
    );

  const registry = AtomRegistry.make({
    initialValues: [
      [
        environmentPresentations.presentationsWithProvidersAtom,
        presentations as unknown as typeof environmentPresentations.presentationsWithProvidersAtom extends import("effect/reactivity").Atom.Atom<
          infer T
        >
          ? T
          : never,
      ],
      [environmentThreadShells.quietThreadShellsAtom, threads],
      [environmentThreadShells.delegatedUnderParentAtom, new Set<string>()],
      [environmentSummaries.identitiesAtom, identities],
      [environmentSummaries.machineByIdAtom, machines],
      [primaryEnvironmentIdAtom, pcEnvId],
      [
        environmentThreadDetails.pendingRequestsAtom(eloraRef),
        {
          approvals: [
            {
              requestId: approvalReqId,
              requestKind: "command",
              detail: "Run migration on Elora?",
              responseCapability: "live",
              supportsFeedback: false,
            },
          ],
          userInputs: [],
        } as unknown as ReturnType<
          typeof environmentThreadDetails.pendingRequestsAtom
        > extends import("effect/reactivity").Atom.Atom<infer T>
          ? T
          : never,
      ],
    ],
  });
  using _disposeRegistry = { [Symbol.dispose]: () => registry.dispose() };

  const approvalCalls: Array<unknown> = [];
  using _respondToApproval = vi
    .spyOn(threadEnvironment.respondToApproval, "run")
    .mockImplementation((_reg, target) => {
      approvalCalls.push(target);
      return Effect.succeed({ sequence: 1 });
    });
  const settleCalls: Array<unknown> = [];
  using _settleThread = vi
    .spyOn(threadEnvironment.settle, "run")
    .mockImplementation((_reg, target) => {
      settleCalls.push(target);
      return Effect.succeed({ sequence: 2 });
    });

  const read: TodayReadFn = (_environmentId, input) => {
    if (input.body) return Promise.resolve({ rows: "[]", fetchedAt: FIXED_NOW });
    return Promise.resolve({ rows: "[]", fetchedAt: FIXED_NOW });
  };
  const onOpen = vi.fn();
  const onOpenUsage = vi.fn();

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <TodayWorkspace
          read={read}
          environmentId={pcEnvId}
          onOpen={onOpen}
          onOpenUsage={onOpenUsage}
        />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );

  // Quota strip hides disabled Claude and shows Codex (with warning dot) and Gemini.
  const desktopQuota = screen.container.querySelector(
    "header [role='group'][aria-label='Weekly quota']",
  )!;
  expect(desktopQuota).not.toBeNull();
  expect(desktopQuota.textContent).toContain("Codex");
  expect(desktopQuota.textContent).toContain("78%");
  expect(desktopQuota.textContent).toContain("Gemini");
  expect(desktopQuota.textContent).toContain("94.2%");
  expect(desktopQuota.textContent).not.toContain("Claude");
  expect(
    desktopQuota.querySelector('[data-today-quota-plan="codex"] [data-quota-warning]'),
  ).not.toBeNull();

  // Clicking quota pill navigates to /usage via callback.
  (desktopQuota.querySelector('[data-today-quota-plan="codex"]') as HTMLButtonElement).click();
  expect(onOpenUsage).toHaveBeenCalledTimes(1);

  // Unified Needs You section shows Elora approval + PC question (count 2, excluding dup & snoozed).
  const needsYou = screen.container.querySelector('section[aria-label="Needs you"]')!;
  expect(needsYou).not.toBeNull();
  expect(needsYou.querySelector('[data-needs-you-count="2"]')).not.toBeNull();
  expect(needsYou.textContent).toContain("Elora");
  expect(needsYou.textContent).toContain("Elora database migration");
  expect(needsYou.textContent).toContain("PC");
  expect(needsYou.textContent).toContain("PC morning brief");
  expect(needsYou.textContent).not.toContain("Duplicate relay mirror");
  expect(needsYou.textContent).not.toContain("Snoozed approval");
  expect(needsYou.textContent).not.toContain("Settled failed run");
  expect(needsYou.textContent).not.toContain("Agent worker quota hit");

  // One-tap Settle button dispatches threadEnvironment.settle directly.
  const firstSettleButton = needsYou.querySelector("button[type='button']") as HTMLButtonElement;
  expect(firstSettleButton.textContent).toContain("Settle");
  firstSettleButton.click();
  await vi.waitFor(() =>
    expect(settleCalls).toEqual([
      {
        environmentId: eloraEnvId,
        input: {
          threadId: eloraThreadId,
        },
      },
    ]),
  );

  // Inline quick-approve directly dispatches respondToApproval for Elora!
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await vi.waitFor(() =>
    expect(approvalCalls).toEqual([
      {
        environmentId: eloraEnvId,
        input: {
          threadId: eloraThreadId,
          requestId: approvalReqId,
          decision: "accept",
        },
      },
    ]),
  );

  // Switching to Body hides TodayNeedsYou cleanly.
  await page
    .getByRole("group", { name: "Today spaces" })
    .getByRole("button", { name: /^Body\b/ })
    .click();
  expect(screen.container.querySelector('section[aria-label="Needs you"]')).toBeNull();
});

it("renders why, recommended options, and preserves real Support ticket questions", async () => {
  await page.viewport(1440, 840);
  const actions: Array<{ mode: string; action?: string | undefined; id?: string | undefined }> = [];
  const read: TodayReadFn = (_environmentId, input) => {
    if (input.body) return Promise.resolve({ rows: "[]", fetchedAt: FIXED_NOW });
    if (input.action) {
      actions.push({ mode: input.mode, action: input.action, id: input.id });
    }
    const rows = [
      {
        id: "support-1",
        version: 1,
        section: "Support",
        band: "Today",
        title: "Warranty claim #402",
        state: "open",
        move: "You",
        days: 2,
        why: "Support asked for the photo before shipping the replacement.",
        next: "Can you upload a photo of the serial label on the back panel?",
        options: [
          {
            label: "Send photo reply",
            detail: "Uses the draft reply already prepared",
            recommended: true,
            action: "approve",
          },
          {
            label: "Talk it through",
            action: "talk",
          },
        ],
        changed: "Reply received",
        fix: "Upload serial label photo",
        think: "Confirm serial number matches invoice",
        unchecked: "None",
        proof: null,
        undo: false,
        latest: "2026-12-19",
      },
    ];
    return Promise.resolve({
      rows: JSON.stringify(rows),
      fetchedAt: FIXED_NOW,
    });
  };

  await using screen = await render(
    <SidebarProvider>
      <TodayWorkspace read={read} environmentId={EnvironmentId.make("test")} onOpen={vi.fn()} />
    </SidebarProvider>,
  );

  await expect
    .element(page.getByText("Support asked for the photo before shipping the replacement."))
    .toBeVisible();
  await expect
    .element(page.getByText("Can you upload a photo of the serial label on the back panel?"))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain(
    "Check the latest request from Support and decide if it needs a reply.",
  );
  await expect.element(page.getByText("Recommended")).toBeVisible();
  await expect.element(page.getByText("Uses the draft reply already prepared")).toBeVisible();

  await page.getByRole("button", { name: /Send photo reply/ }).click();
  await vi.waitFor(() =>
    expect(actions).toContainEqual({
      mode: "Personal",
      action: "approve",
      id: "support-1",
    }),
  );
});
