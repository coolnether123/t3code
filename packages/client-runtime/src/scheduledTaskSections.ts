import type { EnvironmentId, ProjectId, ProjectSection, ScheduledTask } from "@t3tools/contracts";

export const ALL_TASK_SECTIONS = "all";
export const NO_TASK_SECTION = "none";

export function scheduledTaskSectionKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  sectionId: string,
) {
  return JSON.stringify([environmentId, projectId, sectionId]);
}

export function matchesScheduledTaskSection(
  task: Pick<ScheduledTask, "projectId" | "sectionId">,
  environmentId: EnvironmentId,
  filter: string,
) {
  if (filter === ALL_TASK_SECTIONS) return true;
  if (filter === NO_TASK_SECTION) return task.sectionId == null;
  return (
    task.sectionId != null &&
    scheduledTaskSectionKey(environmentId, task.projectId, task.sectionId) === filter
  );
}

export function scheduledTaskSections(
  projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly title: string;
    readonly sections?: readonly ProjectSection[] | undefined;
  }>,
) {
  return projects
    .flatMap((project) =>
      (project.sections ?? []).map((section) => ({
        value: scheduledTaskSectionKey(project.environmentId, project.id, section.id),
        label: section.name,
        project,
        sectionId: section.id,
      })),
    )
    .sort(
      (left, right) =>
        left.label.localeCompare(right.label) || left.value.localeCompare(right.value),
    );
}
