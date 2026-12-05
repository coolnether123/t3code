import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ServerConfig,
  type ProjectUpdatePayload,
} from "@t3tools/contracts";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";
import { act, render } from "../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../state/entities";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useUiStateStore } from "../uiStateStore";
import { useSectionLinkStore } from "../sectionLinkStore";
import { makeThreadFixture } from "../test-fixtures";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";
import { SidebarProjectSections } from "./sidebar/SidebarProjectSections";
import "../index.css";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  vi.spyOn(actual.serverEnvironment.upsertScheduledTask, "permissionAtom").mockImplementation(() =>
    Atom.make(true),
  );
  return actual;
});
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (environments: readonly { environmentId: EnvironmentId }[]) =>
    new Set(environments.map((environment) => environment.environmentId)),
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

describe("sidebar project sections", () => {
  it("searches section names and chat titles, restores collapsed sections, and saves dragged order until reset", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    const previousScope = useUiStateStore.getState().sidebarEnvironmentScopeId;
    const previousProjectScope = useUiStateStore.getState().sidebarProjectScopeKeys;
    stack.defer(() =>
      useUiStateStore.setState({
        sidebarEnvironmentScopeId: previousScope,
        sidebarProjectScopeKeys: previousProjectScope,
      }),
    );
    const previousSectionTarget = useSectionLinkStore.getState().target;
    stack.defer(() => useSectionLinkStore.setState({ target: previousSectionTarget }));
    useSectionLinkStore.setState({ target: null });
    useUiStateStore.setState({ sidebarEnvironmentScopeId: "all" });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
    const environmentId = EnvironmentId.make("environment-test");
    const projectId = ProjectId.make("project-test");
    let project: EnvironmentProject = {
      id: projectId,
      environmentId,
      title: "Workroom",
      workspaceRoot: "/workroom",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sections: [
        { id: "zulu", name: "Zulu", collapsed: true },
        { id: "alpha", name: "Alpha", collapsed: false },
      ],
    };
    const threads = [
      makeThreadFixture({
        environmentId,
        projectId,
        id: ThreadId.make("payroll"),
        title: "Zulu Payroll review",
        sectionId: "zulu",
      }),
      makeThreadFixture({
        environmentId,
        projectId,
        id: ThreadId.make("receipts"),
        title: "Receipt filing",
        sectionId: "zulu",
      }),
      makeThreadFixture({
        environmentId,
        projectId,
        id: ThreadId.make("other"),
        title: "Different work",
        sectionId: "alpha",
      }),
      makeThreadFixture({
        environmentId,
        projectId,
        id: ThreadId.make("unsorted"),
        title: "Unsorted work",
        sectionId: null,
      }),
    ];
    vi.mocked(useProjects).mockImplementation(() => [project]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          environmentId,
          {
            environment: { capabilities: { projectSections: true } },
          } as EnvironmentServerConfig,
        ],
      ]),
    );
    const update = vi.fn(
      async (value: { environmentId: EnvironmentId; input?: ProjectUpdatePayload }) => {
        project = { ...project, ...JSON.parse(JSON.stringify(value.input)) };
        return AsyncResult.success(undefined);
      },
    );
    vi.mocked(useOrchestrationCommand).mockReturnValue(update);
    const ui = () => (
      <SidebarProvider>
        <aside className="flex h-screen w-72 flex-col">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </aside>
      </SidebarProvider>
    );
    await page.viewport(1024, 900);
    await using screen = await render(ui());
    const search = screen.getByRole("combobox", { name: /search.*threads/i });
    await userEvent.fill(search, "zulu");
    const options = screen.getByRole("listbox").getByRole("option");
    await expect
      .element(options.nth(0))
      .toHaveAttribute("aria-label", "Go to section Zulu in Workroom");
    await expect
      .element(options.nth(1))
      .toHaveAttribute("aria-label", "Zulu Payroll review, Workroom");
    await expect
      .element(screen.getByRole("option", { name: /Receipt filing/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await userEvent.fill(search, "payroll");
    await expect.element(screen.getByRole("option", { name: /Payroll review/ })).toBeVisible();
    await expect
      .element(screen.getByRole("option", { name: /Receipt filing/ }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("option", { name: /Go to section Zulu/ }))
      .not.toBeInTheDocument();
    await userEvent.fill(search, "");
    await expect.element(screen.getByRole("button", { name: "Expand Zulu section" })).toBeVisible();
    expect(update).not.toHaveBeenCalled();
    const order = () =>
      [...screen.container.querySelectorAll("[data-project-section]")].map((node) =>
        node.getAttribute("data-project-section"),
      );
    expect(order()).toEqual(["alpha", "zulu", "unsorted"]);
    const source = screen.getByRole("button", { name: "Zulu section", exact: true }).element();
    const target = screen.getByRole("button", { name: "Alpha section", exact: true }).element();
    const a = source.getBoundingClientRect(),
      b = target.getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 8,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => source.dispatchEvent(pointer("pointerdown", a.left + 5, a.top + 5)));
    await act(() => document.dispatchEvent(pointer("pointermove", a.left + 5, a.top + 20)));
    await act(() => document.dispatchEvent(pointer("pointermove", b.left + 10, b.top + 10)));
    await act(() => {
      document.dispatchEvent(pointer("pointerup", b.left + 10, b.top + 10));
      source.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            sectionSortOrder: "manual",
            sections: expect.arrayContaining([
              expect.objectContaining({ id: "zulu", sidebarOrder: 0 }),
            ]),
          }),
        }),
      ),
    );
    await screen.rerender(ui());
    expect(order()).toEqual(["zulu", "alpha", "unsorted"]);
    await userEvent.click(screen.getByRole("button", { name: "Manage Workroom project" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Alphabetical", exact: true }));
    await screen.rerender(ui());
    expect(project.sectionSortOrder).toBe("alphabetical");
    expect(order()).toEqual(["zulu", "alpha", "unsorted"]);
    await userEvent.click(screen.getByRole("button", { name: "Manage Workroom project" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Reset section order" }));
    await screen.rerender(ui());
    expect(project.sectionSortOrder).toBe("recent");
    expect(project.sections?.every((section) => section.sidebarOrder === undefined)).toBe(true);
    expect(order()).toEqual(["alpha", "zulu", "unsorted"]);

    using scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    await userEvent.fill(search, "zulu");
    const header = screen.getByRole("option", {
      name: "Go to section Zulu in Workroom",
      exact: true,
    });
    await expect.element(header).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe("/section/zulu");
      expect(useSectionLinkStore.getState().target).toEqual({
        environmentId,
        projectId,
        sectionId: "zulu",
      });
    });
    await expect.element(search).toHaveValue("");
    await expect
      .element(screen.getByRole("button", { name: "Collapse Zulu section" }))
      .toBeVisible();
    expect(scroll.mock.contexts).toContain(
      screen.container.querySelector('[data-project-section="zulu"]'),
    );
    expect(project.sections?.find((section) => section.id === "zulu")?.collapsed).toBe(true);

    await act(() => screen.router!.navigate({ to: "/" }));
    await expect.element(search).toHaveValue("");
    await userEvent.fill(search, "alpha");
    await userEvent.click(
      screen.getByRole("option", { name: "Go to section Alpha in Workroom", exact: true }),
    );
    await vi.waitFor(() => expect(useSectionLinkStore.getState().target?.sectionId).toBe("alpha"));
    await expect.element(search).toHaveValue("");

    await userEvent.fill(search, "unsorted");
    await expect
      .element(screen.getByRole("option", { name: /Go to section Unsorted/ }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: /Unsorted work/ }));
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/environment-test/unsorted"),
    );
    await expect.element(search).toHaveValue("");
    expect(useSectionLinkStore.getState().target).toBeNull();

    project = {
      ...project,
      sections: [
        ...project.sections!,
        { id: "empty", name: "Empty child", parentSectionId: "zulu", collapsed: true },
      ],
    };
    await screen.rerender(ui());
    await userEvent.fill(search, "empty child");
    await userEvent.click(
      screen.getByRole("option", { name: "Go to section Empty child in Workroom", exact: true }),
    );
    await vi.waitFor(() =>
      expect(useSectionLinkStore.getState().target).toEqual({
        environmentId,
        projectId,
        sectionId: "empty",
        parentSectionId: "zulu",
      }),
    );
    await expect.element(search).toHaveValue("");
    await expect
      .element(screen.getByRole("button", { name: "Collapse Zulu section" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Collapse Empty child section" }))
      .toBeVisible();
    expect(scroll.mock.contexts).toContain(
      screen.container.querySelector('[data-project-section="empty"]'),
    );
    expect(useUiStateStore.getState().sidebarEnvironmentScopeId).toBe(environmentId);
    expect(project.sections?.find((section) => section.id === "empty")?.collapsed).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Alpha section", exact: true }));
    await expect.element(page.getByRole("dialog", { name: "Section: Alpha" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    const zulu = screen.getByRole("button", { name: "Zulu section", exact: true }).element();
    zulu.focus();
    expect(document.activeElement).toBe(zulu);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("dialog", { name: "Section: Zulu" })).toBeVisible();
  });
  it.each(["folder", "project", "section"] as const)("opens %s schedules", async (menu) => {
    const sections = menu !== "folder";
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    const previousEnvironmentScope = useUiStateStore.getState().sidebarEnvironmentScopeId;
    stack.defer(() =>
      useUiStateStore.setState({ sidebarEnvironmentScopeId: previousEnvironmentScope }),
    );
    useUiStateStore.setState({ sidebarEnvironmentScopeId: "all" });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    const environmentId = EnvironmentId.make("schedule-environment");
    const project: EnvironmentProject = {
      id: ProjectId.make("schedule-project"),
      environmentId,
      title: "Schedule project",
      workspaceRoot: "/schedule-project",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sections: [{ id: "client", name: "Client", collapsed: false }],
    };
    vi.mocked(useProjects).mockReturnValue([project]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId,
        projectId: project.id,
        id: ThreadId.make("scheduled-project-chat"),
        sectionId: "client",
      }),
    ]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          environmentId,
          {
            environment: { capabilities: { projectSections: sections } },
          } as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider>
        <aside className="flex h-screen w-72 flex-col">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </aside>
      </SidebarProvider>,
    );
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const openMenu = async () => {
      if (sections) {
        if (menu === "section") {
          await userEvent.hover(
            screen.getByRole("button", { name: "Client section", exact: true }),
          );
        }
        await userEvent.click(
          screen.getByRole("button", {
            name: menu === "project" ? "Manage Schedule project project" : "Manage Client section",
          }),
        );
      } else {
        await userEvent.click(
          screen.getByTestId("sidebar-project-folder").getByRole("button").first(),
          { button: "right" },
        );
      }
    };
    for (const [label, create] of [
      ["Scheduled tasks", undefined],
      ["Make schedule", true],
    ] as const) {
      await openMenu();
      await userEvent.click(page.getByRole("menuitem", { name: label, exact: true }));
      await vi.waitFor(() =>
        expect(navigate).toHaveBeenLastCalledWith({
          to: "/settings/scheduled-tasks",
          search: {
            project: "schedule-environment:/schedule-project",
            machine: sections ? environmentId : undefined,
            checkout: sections ? "schedule-environment:/schedule-project" : undefined,
            taskId: undefined,
            create,
            ...(create ? { projectId: project.id, environmentId } : {}),
            ...(menu === "section"
              ? { section: JSON.stringify([environmentId, "schedule-project", "client"]) }
              : {}),
          },
        }),
      );
    }
  });

  it("shows source peers and one collapsed cross-project work group without changing saved identities", async () => {
    const environmentId = EnvironmentId.make("source-environment");
    const projectId = ProjectId.make("source-project");
    const project: EnvironmentProject = {
      id: projectId,
      environmentId,
      title: "Workroom",
      workspaceRoot: "/workroom",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sections: [
        {
          id: "client",
          name: "Client",
          collapsed: false,
          nativeSource: {
            providerInstanceId: ProviderInstanceId.make("codex-christine"),
            workspaceRoot: "/workroom",
            threads: [
              {
                nativeThreadId: "native",
                threadId: ThreadId.make("peer"),
                title: "Codex source title",
              },
            ],
          },
        },
      ],
    };
    const peer = makeThreadFixture({
      environmentId,
      projectId,
      id: ThreadId.make("peer"),
      title: "Existing handoff title",
      sectionId: "client",
    });
    const business = makeThreadFixture({
      environmentId,
      projectId,
      id: ThreadId.make("business"),
      title: "Protected business",
      sectionId: "client",
    });
    const lanes = [
      makeThreadFixture({
        environmentId,
        projectId,
        id: ThreadId.make("lane-a"),
        title: "Lane A",
        worktreePath: "/workroom",
      }),
      makeThreadFixture({
        environmentId,
        projectId: ProjectId.make("other-project"),
        id: ThreadId.make("lane-b"),
        title: "Lane B",
        worktreePath: "/infrastructure",
      }),
    ];
    const before = JSON.stringify([peer, business, ...lanes]);
    const update = vi.fn(async () => true);
    function Harness() {
      const [sourceOnly, setSourceOnly] = useState(true);
      return (
        <SidebarProjectSections
          projects={[project]}
          threads={[peer, business]}
          workThreads={lanes}
          nativeSourceOnly={sourceOnly}
          onNativeSourceOnlyChange={setSourceOnly}
          canUpdate={() => true}
          onUpdate={update}
          onOpenSection={() => {}}
          renderThread={(thread) => <li key={thread.id}>{thread.title}</li>}
        />
      );
    }
    // This isolated source/group control has no navigation.
    await using screen = await render(
      <ul>
        <Harness />
      </ul>,
      { router: false },
    );
    await expect.element(screen.getByText("Existing handoff title")).toBeVisible();
    await expect.element(screen.getByText("Protected business")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Lane A");
    await userEvent.click(screen.getByRole("button", { name: "Otis work (2)" }));
    await expect.element(screen.getByText("Lane A")).toBeVisible();
    await expect.element(screen.getByText("Lane B")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Show all T3 chats");
    expect(screen.container.textContent).not.toContain("Show Codex chats");
    expect(update).not.toHaveBeenCalled();
    expect(JSON.stringify([peer, business, ...lanes])).toBe(before);
  });
  it("preserves user child expansion but keeps agent subagents out of business sections", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });
    const environmentId = EnvironmentId.make("environment-test");
    const projectId = ProjectId.make("project-test");
    const project: EnvironmentProject = {
      id: projectId,
      environmentId,
      title: "Workroom",
      workspaceRoot: "/workroom",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sections: [
        { id: "client-a", name: "Client A", collapsed: false },
        { id: "client-b", name: "Client B", collapsed: false },
      ],
    };
    const parent = makeThreadFixture({
      id: ThreadId.make("parent"),
      title: "Parent work",
      sectionId: "client-a",
    });
    const child = makeThreadFixture({
      id: ThreadId.make("child"),
      title: "Child work",
      sectionId: "client-b",
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: parent.id,
        relationshipToParent: "child",
      },
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const grandchild = makeThreadFixture({
      id: ThreadId.make("grandchild"),
      title: "Grandchild work",
      sectionId: "client-b",
      hasPendingUserInput: true,
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: child.id,
        relationshipToParent: "subagent",
      },
    });
    const promoted = makeThreadFixture({
      id: ThreadId.make("client-orphan"),
      title: "Visible client work",
      sectionId: "client-b",
      lineage: {
        rootThreadId: ThreadId.make("hidden-infrastructure"),
        parentThreadId: ThreadId.make("hidden-infrastructure"),
        relationshipToParent: "child",
      },
    });
    let threads = [parent, child, grandchild, promoted];
    vi.mocked(useProjects).mockReturnValue([project]);
    vi.mocked(useQuietThreadShells).mockImplementation(() => threads);
    const config = { environment: { capabilities: { projectSections: true } } } as ServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[environmentId, config as EnvironmentServerConfig]]),
    );
    const update = vi.fn(
      async (value: {
        environmentId: EnvironmentId;
        input?: { threadId?: ThreadId; childrenExpanded?: boolean };
      }) => {
        const childrenExpanded = value.input?.childrenExpanded;
        if (childrenExpanded !== undefined) {
          threads = threads.map((thread) =>
            thread.id === value.input?.threadId ? { ...thread, childrenExpanded } : thread,
          );
        }
        return AsyncResult.success(undefined);
      },
    );
    vi.mocked(useOrchestrationCommand).mockReturnValue(update);
    const ui = () => (
      <SidebarProvider>
        <aside className="flex h-screen w-72 flex-col">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </aside>
      </SidebarProvider>
    );
    await using screen = await render(ui());
    const row = (id: ThreadId) =>
      screen.container.querySelector(`[data-thread-item="${environmentId}:${id}"]`);
    expect(row(child.id)).toBeNull();
    expect(
      row(promoted.id)?.closest("[data-project-section]")?.getAttribute("data-project-section"),
    ).toBe("client-b");
    await screen.getByRole("button", { name: "Expand children of Parent work, 1 child" }).click();
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ input: { threadId: parent.id, childrenExpanded: true } }),
      ),
    );
    await screen.rerender(ui());
    expect(
      row(child.id)?.closest("[data-project-section]")?.getAttribute("data-project-section"),
    ).toBe("client-a");
    expect(row(child.id)?.querySelector("[data-child-status]")?.textContent).toMatch(/Working\d/);
    expect(row(grandchild.id)).toBeNull();
    expect(screen.container.textContent).not.toContain("Grandchild work");
    expect(
      screen.container.querySelector('[aria-label="Expand children of Child work, 1 child"]'),
    ).toBeNull();
    await screen.getByRole("button", { name: "Collapse children of Parent work, 1 child" }).click();
    await screen.rerender(ui());
    expect(row(child.id)).toBeNull();
    expect(screen.container.textContent).not.toContain("hidden-infrastructure");
  });

  it("moves a chat by dragging and by its menu, then reads the assignments back from a fresh snapshot", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });
    const environmentId = EnvironmentId.make("environment-test");
    const projectId = ProjectId.make("project-test");
    const project: EnvironmentProject = {
      id: projectId,
      environmentId,
      title: "Workroom",
      workspaceRoot: "/workroom",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sections: [
        { id: "client-a", name: "Client A", collapsed: false },
        { id: "client-b", name: "Client B", collapsed: false },
        { id: "payables", name: "Payables", parentSectionId: "client-b", collapsed: false },
      ],
    };
    let thread = makeThreadFixture({
      environmentId,
      projectId,
      title: "Client work",
      sectionId: "client-a",
    });
    const otherThreads = [
      makeThreadFixture({
        id: ThreadId.make("pinned"),
        title: "Pinned work",
        pinnedAt: "2026-01-01T00:00:00.000Z",
      }),
      makeThreadFixture({
        id: ThreadId.make("settled"),
        title: "Settled work",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
      makeThreadFixture({
        id: ThreadId.make("snoozed"),
        title: "Snoozed work",
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      }),
      makeThreadFixture({
        id: ThreadId.make("working"),
        title: "Running work",
        runtime: {
          status: "running",
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    ];
    vi.mocked(useProjects).mockReturnValue([project]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread, ...otherThreads]);
    const config = { environment: { capabilities: { projectSections: true } } } as ServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[environmentId, config as EnvironmentServerConfig]]),
    );
    const move = vi.fn(
      async (value: {
        environmentId: EnvironmentId;
        input?: { sectionId?: string | null; sectionAssignment?: string };
      }) => {
        if (value.input?.sectionId !== undefined) {
          thread = { ...thread, sectionId: value.input.sectionId, sectionManualOverride: true };
        }
        return AsyncResult.success(undefined);
      },
    );
    vi.mocked(useOrchestrationCommand).mockReturnValue(move);
    const ui = () => (
      <SidebarProvider>
        <aside className="flex h-screen w-72 flex-col">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </aside>
      </SidebarProvider>
    );
    await page.viewport(1024, 900);
    await using screen = await render(ui());
    expect(
      screen.getByRole("button", { name: "New chat in Client A", exact: true }).element(),
    ).not.toBeNull();
    for (const other of otherThreads) {
      const row = screen.container.querySelector(
        `[data-thread-item="${scopedThreadKey(scopeThreadRef(other.environmentId, other.id))}"]`,
      );
      if (other.settledOverride === "settled") expect(row).toBeNull();
      else expect(row).not.toBeNull();
    }
    await userEvent.click(screen.getByRole("button", { name: "Settled (1)", exact: true }));
    expect(
      screen.container.querySelector(
        `[data-thread-item="${scopedThreadKey(scopeThreadRef(otherThreads[1]!.environmentId, otherThreads[1]!.id))}"]`,
      ),
    ).not.toBeNull();
    const source = screen.container.querySelector<HTMLElement>(
      `[data-thread-item="${scopedThreadKey(scopeThreadRef(environmentId, thread.id))}"] [data-sidebar-row]`,
    )!;
    expect(source).not.toBeNull();
    const target = screen.getByRole("button", { name: "Payables section", exact: true }).element();
    const sourceRect = source.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const pointer = {
      bubbles: true,
      cancelable: true,
      pointerId: 7,
      pointerType: "mouse",
      isPrimary: true,
      button: 0,
      buttons: 1,
    };
    await act(() =>
      source.dispatchEvent(
        new PointerEvent("pointerdown", {
          ...pointer,
          clientX: sourceRect.left + 30,
          clientY: sourceRect.top + 10,
        }),
      ),
    );
    await act(() =>
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          ...pointer,
          clientX: sourceRect.left + 30,
          clientY: sourceRect.top + 20,
        }),
      ),
    );
    await act(() =>
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          ...pointer,
          clientX: targetRect.left + 30,
          clientY: targetRect.top + 10,
        }),
      ),
    );
    await act(() =>
      document.dispatchEvent(
        new PointerEvent("pointerup", {
          ...pointer,
          buttons: 0,
          clientX: targetRect.left + 30,
          clientY: targetRect.top + 10,
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(move).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId,
          input: expect.objectContaining({ sectionId: "payables", sectionAssignment: "manual" }),
        }),
      ),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([thread, ...otherThreads]);
    await screen.rerender(ui());
    expect(
      screen.container.querySelector('[data-project-section="payables"] [data-thread-item]'),
    ).not.toBeNull();

    const row = screen.container.querySelector<HTMLElement>(
      '[data-project-section="payables"] [data-thread-item] [data-sidebar-row]',
    )!;
    await userEvent.click(row, { button: "right" });
    await userEvent.hover(page.getByRole("menuitem", { name: "Move to section", exact: true }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Unsorted", exact: true }));
    await vi.waitFor(() =>
      expect(move).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ sectionId: null, sectionAssignment: "manual" }),
        }),
      ),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([thread, ...otherThreads]);
    await screen.rerender(ui());
    expect(
      screen.container.querySelector('[data-project-section="unsorted"] [data-thread-item]'),
    ).not.toBeNull();
    expect(thread.sectionManualOverride).toBe(true);
  });
});
