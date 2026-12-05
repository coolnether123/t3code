import { DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, type ScopedProjectRef } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarProjectSections, type SidebarProjectSectionsProps } from "./SidebarProjectSections";
import type { ProjectSection } from "./projectSections.logic";

function Harness({
  record,
  open = () => {},
  initialSections = [],
  schedules,
  makeSchedule,
  canMakeSchedule = true,
  canUpdate = true,
  linkedSection,
}: {
  readonly record: (
    sections: readonly ProjectSection[],
    unsortedSectionCollapsed?: boolean,
  ) => void;
  readonly open?: (project: ScopedProjectRef, section: ProjectSection) => void;
  readonly initialSections?: readonly ProjectSection[];
  readonly schedules?: (project: ScopedProjectRef) => void;
  readonly makeSchedule?: (project: ScopedProjectRef) => void;
  readonly canMakeSchedule?: boolean;
  readonly canUpdate?: boolean;
  readonly linkedSection?: SidebarProjectSectionsProps["linkedSection"];
}) {
  const [project, setProject] = useState<EnvironmentProject>({
    id: ProjectId.make("project-test"),
    environmentId: EnvironmentId.make("environment-test"),
    title: "Workroom",
    workspaceRoot: "/workroom",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    sections: initialSections,
    unsortedSectionCollapsed: false,
  });
  const thread = makeThreadFixture({ title: "Client work", sectionId: "deleted-section" });
  const update = async (
    _project: ScopedProjectRef,
    sections: readonly ProjectSection[],
    unsortedSectionCollapsed = project.unsortedSectionCollapsed,
  ) => {
    record(sections, unsortedSectionCollapsed);
    setProject({ ...project, sections, unsortedSectionCollapsed });
    return true;
  };
  return (
    <DndContext
      sensors={useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))}
    >
      <ul>
        <SidebarProjectSections
          linkedSection={linkedSection}
          projects={[project]}
          threads={[thread]}
          canUpdate={() => canUpdate}
          onUpdate={update}
          onOpenSection={open}
          onScheduledTasks={schedules}
          onMakeSchedule={makeSchedule}
          canMakeSchedule={() => canMakeSchedule}
          canNest={() => true}
          renderThread={(thread) => <li key={thread.id}>{thread.title}</li>}
        />
      </ul>
    </DndContext>
  );
}

describe("project section management", () => {
  it("expands a linked nested section and its parent without a project save", async () => {
    const record = vi.fn();
    await using screen = await render(
      <div style={{ height: 180, overflowY: "auto" }}>
        <Harness
          record={record}
          initialSections={[
            ...Array.from({ length: 20 }, (_, index) => ({
              id: `before-${index}`,
              name: `A ${index}`,
              collapsed: true,
            })),
            { id: "parent", name: "Parent", collapsed: true },
            { id: "child", name: "Child", parentSectionId: "parent", collapsed: true },
          ]}
          linkedSection={{
            environmentId: EnvironmentId.make("environment-test"),
            projectId: ProjectId.make("project-test"),
            sectionId: "child",
            parentSectionId: "parent",
          }}
        />
      </div>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Collapse Parent section" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Collapse Child section" }))
      .toBeVisible();
    expect(record).not.toHaveBeenCalled();
    const scrollport = screen.container.firstElementChild!;
    expect(scrollport.scrollTop).toBeGreaterThan(0);
    const bounds = screen
      .getByRole("button", { name: "Child section", exact: true })
      .element()
      .getBoundingClientRect();
    const viewport = scrollport.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(viewport.top);
    expect(bounds.bottom).toBeLessThanOrEqual(viewport.bottom);
    await userEvent.click(screen.getByRole("button", { name: "Collapse Child section" }));
    await vi.waitFor(() => expect(record).toHaveBeenCalled());
  });
  it("keeps viewing schedules available when making schedules is not permitted", async () => {
    await using screen = await render(
      <Harness
        record={vi.fn()}
        schedules={vi.fn()}
        makeSchedule={vi.fn()}
        canMakeSchedule={false}
        canUpdate={false}
        initialSections={[{ id: "client", name: "Client", collapsed: false }]}
      />,
    );
    for (const menu of ["Manage Workroom project", "Manage Client section"]) {
      if (menu === "Manage Client section") {
        await userEvent.hover(screen.getByRole("button", { name: "Client section", exact: true }));
      }
      await userEvent.click(screen.getByRole("button", { name: menu }));
      await expect
        .element(page.getByRole("menuitem", { name: "Scheduled tasks", exact: true }))
        .toBeEnabled();
      await expect
        .element(page.getByRole("menuitem", { name: "Make schedule", exact: true }))
        .toBeDisabled();
      if (menu === "Manage Client section") {
        await expect
          .element(page.getByRole("menuitem", { name: "Rename section", exact: true }))
          .toBeDisabled();
      }
      await userEvent.keyboard("{Escape}");
    }
  });

  it("creates from an empty layout, renames, reorders, collapses and deletes without losing chats", async () => {
    const record = vi.fn();
    await using screen = await render(<Harness record={record} />);
    const create = async (name: string) => {
      await userEvent.click(screen.getByRole("button", { name: "Create section in Workroom" }));
      await userEvent.type(page.getByRole("textbox", { name: "Section name" }), name);
      await userEvent.keyboard("{Enter}");
      await expect
        .element(screen.getByRole("button", { name: `${name} section`, exact: true }))
        .toBeVisible();
    };
    await create("Client A");
    await create("Client B");
    await userEvent.hover(screen.getByRole("button", { name: "Client B section", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Manage Client B section" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Move section up" }));
    expect(record.mock.lastCall?.[0].map((section: ProjectSection) => section.name)).toEqual([
      "Client B",
      "Client A",
    ]);
    await userEvent.hover(screen.getByRole("button", { name: "Client B section", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Manage Client B section" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Rename section" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Section name" }), "Client C");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Client C section", exact: true }))
      .toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Collapse Client A section", exact: true }),
    );
    expect(
      record.mock.lastCall?.[0].find((section: ProjectSection) => section.name === "Client A")
        ?.collapsed,
    ).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Unsorted section", exact: true }));
    expect(record.mock.lastCall?.[1]).toBe(true);
    await expect.element(screen.getByText("Client work", { exact: true })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Unsorted section", exact: true }));
    await expect.element(screen.getByText("Client work", { exact: true })).toBeVisible();
    await userEvent.hover(screen.getByRole("button", { name: "Client C section", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Manage Client C section" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete section" }));
    await expect
      .element(
        page.getByText(
          "Chats in Client C will move to Unsorted. Child sections become top-level sections. No chats will be deleted.",
        ),
      )
      .toBeVisible();
    page.getByRole("button", { name: "Delete section", exact: true }).element().focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Client C section", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Client work", { exact: true })).toBeVisible();
    expect(record.mock.lastCall?.[0].map((section: ProjectSection) => section.name)).toEqual([
      "Client A",
    ]);
  });

  it("opens section details without collapsing, creates one child level and keeps children inside parent collapse", async () => {
    const record = vi.fn();
    const open = vi.fn();
    await using screen = await render(
      <Harness
        record={record}
        open={open}
        initialSections={[{ id: "client", name: "Client", collapsed: false }]}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Client section", exact: true }));
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-test" }),
      expect.objectContaining({ id: "client" }),
    );
    expect(record).not.toHaveBeenCalled();
    await userEvent.hover(screen.getByRole("button", { name: "Client section", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Manage Client section" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Create child section" }));
    await userEvent.type(page.getByRole("textbox", { name: "Section name" }), "Payables");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Payables section", exact: true }))
      .toBeVisible();
    expect(record.mock.lastCall?.[0]).toContainEqual(
      expect.objectContaining({ name: "Payables", parentSectionId: "client" }),
    );
    await userEvent.hover(screen.getByRole("button", { name: "Payables section", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Manage Payables section" }));
    await expect
      .element(page.getByRole("menuitem", { name: "Create child section" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Collapse Client section" }));
    await expect
      .element(screen.getByRole("button", { name: "Payables section", exact: true }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Expand Client section" }));
    await expect
      .element(screen.getByRole("button", { name: "Payables section", exact: true }))
      .toBeVisible();
  });
  it("shows See in Connect only on client sections", async () => {
    await using screen = await render(
      <Harness
        record={vi.fn()}
        initialSections={[
          { id: "client", name: "HT FICT Fictional Roofing", collapsed: false },
          {
            id: "named",
            name: "RSQ Sample Owner",
            collapsed: false,
            scope: { clientName: "Sample Owner LLC" },
          },
          { id: "systems", name: "Otis systems", collapsed: false },
        ]}
      />,
    );
    await userEvent.hover(
      screen.getByRole("button", { name: "HT FICT Fictional Roofing section", exact: true }),
    );
    await expect
      .element(screen.getByRole("button", { name: "See HT FICT Fictional Roofing in Connect" }))
      .toBeVisible();
    await userEvent.hover(
      screen.getByRole("button", { name: "RSQ Sample Owner section", exact: true }),
    );
    await expect
      .element(screen.getByRole("button", { name: "See RSQ Sample Owner in Connect" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Otis systems section", exact: true }))
      .toBeVisible();
    expect(screen.container.querySelectorAll("[data-connect-see]")).toHaveLength(2);
  });
});
