import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  ALL_TASK_SECTIONS,
  NO_TASK_SECTION,
  matchesScheduledTaskSection,
  scheduledTaskSectionKey,
  scheduledTaskSections,
} from "./scheduledTaskSections.ts";

describe("scheduled task sections", () => {
  it("filters all, one section and no section without mixing projects or environments", () => {
    const environment = EnvironmentId.make("elora");
    const projectId = ProjectId.make("workroom");
    const tasks = [
      { projectId },
      { projectId, sectionId: null },
      { projectId, sectionId: "client" },
      { projectId: ProjectId.make("other"), sectionId: "client" },
    ];
    expect(
      tasks.filter((task) => matchesScheduledTaskSection(task, environment, ALL_TASK_SECTIONS)),
    ).toEqual(tasks);
    expect(
      tasks.filter((task) => matchesScheduledTaskSection(task, environment, NO_TASK_SECTION)),
    ).toEqual(tasks.slice(0, 2));
    const filter = scheduledTaskSectionKey(environment, projectId, "client");
    expect(tasks.filter((task) => matchesScheduledTaskSection(task, environment, filter))).toEqual([
      tasks[2],
    ]);
    expect(matchesScheduledTaskSection(tasks[2]!, EnvironmentId.make("millie"), filter)).toBe(
      false,
    );
    expect(
      scheduledTaskSections([
        {
          id: projectId,
          environmentId: environment,
          title: "Workroom",
          sections: [
            { id: "z", name: "Zebra", collapsed: false },
            { id: "client", name: "Client", collapsed: false },
          ],
        },
      ]).map((section) => section.label),
    ).toEqual(["Client", "Zebra"]);
  });
});
