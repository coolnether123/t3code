import type {
  ContextMenuItem,
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  ProjectSection,
} from "@t3tools/contracts";
import type { ThreadActionMenuId } from "../threadActionMenu.logic";

export type { ProjectSection } from "@t3tools/contracts";

export function withSidebarDisplayTitle<T extends { readonly title: string }>(
  thread: T,
  displayTitle: string | undefined,
): T {
  return displayTitle === undefined || displayTitle === thread.title
    ? thread
    : { ...thread, title: displayTitle };
}

export function isOtisWorkThread(
  thread: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly sectionId?: string | null;
    readonly source?: { readonly tags?: readonly string[] | undefined };
  },
  projects: readonly {
    readonly environmentId: string;
    readonly id: string;
    readonly sections?: readonly ProjectSection[] | undefined;
  }[],
) {
  return (
    thread.source?.tags?.includes("otis-infrastructure") === true ||
    projects.some(
      (project) =>
        project.environmentId === thread.environmentId &&
        project.id === thread.projectId &&
        project.sections?.some(
          (section) => section.id === thread.sectionId && section.name === "Otis work",
        ),
    )
  );
}

function orderedProjectSections(sections: readonly ProjectSection[]) {
  const roots = sections.filter((section) => !section.parentSectionId);
  const ordered = roots.flatMap((section) => [
    section,
    ...sections.filter((child) => child.parentSectionId === section.id),
  ]);
  return [
    ...ordered,
    ...sections.filter((section) => !ordered.some((entry) => entry.id === section.id)),
  ];
}

export function groupThreadsIntoSections<
  T extends {
    readonly sectionId?: string | null;
    readonly id?: string;
    readonly title?: string;
    readonly createdAt?: string;
  },
>(
  sections: readonly ProjectSection[],
  threads: readonly T[],
  unsortedCollapsed = false,
  _nativeSourceOnly = false,
) {
  const bySection = new Map(sections.map((section) => [section.id, [] as T[]]));
  const unsorted: T[] = [];
  for (const thread of threads) {
    (bySection.get(thread.sectionId ?? "") ?? unsorted).push(thread);
  }
  return [
    ...orderedProjectSections(sections).map((section) => {
      const order =
        section.threadOrder ?? section.nativeSource?.threads.map((source) => source.threadId) ?? [];
      const positions = new Map<string, number>(order.map((id, index) => [id, index]));
      const titles = new Map(
        section.nativeSource?.threads.map((source) => [source.threadId as string, source.title]) ??
          [],
      );
      const assigned = bySection.get(section.id)!;
      return {
        ...section,
        threads: [...assigned]
          .sort((a, b) => {
            const aPosition = positions.get(a.id ?? "");
            const bPosition = positions.get(b.id ?? "");
            if (aPosition !== undefined || bPosition !== undefined) {
              return (
                (aPosition ?? Number.MAX_SAFE_INTEGER) - (bPosition ?? Number.MAX_SAFE_INTEGER)
              );
            }
            // New chats append. Session/run/update timestamps are never order inputs.
            return (
              (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
              (a.id ?? "").localeCompare(b.id ?? "")
            );
          })
          .map((thread) => {
            const title = titles.get(thread.id ?? "");
            return title === undefined ? thread : { ...thread, title };
          }),
      };
    }),
    { id: null, name: "Unsorted", collapsed: unsortedCollapsed, threads: unsorted },
  ];
}

export function reorderProjectSection(
  sections: readonly ProjectSection[],
  id: string,
  direction: -1 | 1,
): readonly ProjectSection[] {
  const section = sections.find((entry) => entry.id === id);
  if (!section) return sections;
  const siblings = sections.filter((entry) => entry.parentSectionId === section.parentSectionId);
  const siblingIndex = siblings.findIndex((entry) => entry.id === id);
  const neighbor = siblings[siblingIndex + direction];
  if (!neighbor) return sections;
  const index = sections.indexOf(section);
  const nextIndex = sections.indexOf(neighbor);
  const next = [...sections];
  [next[index], next[nextIndex]] = [next[nextIndex]!, next[index]!];
  return next;
}

export function projectSectionDropId(project: ScopedProjectRef, sectionId: string | null) {
  return `project-section:${JSON.stringify([project.environmentId, project.projectId, sectionId])}`;
}

export function resolveProjectSectionDrop(
  id: string,
  source: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): { readonly sectionId: string | null } | null {
  if (!id.startsWith("project-section:")) return null;
  let value: unknown;
  try {
    value = JSON.parse(id.slice("project-section:".length));
  } catch {
    return null;
  }
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    value[0] !== source.environmentId ||
    value[1] !== source.projectId ||
    (value[2] !== null && typeof value[2] !== "string")
  )
    return null;
  return { sectionId: value[2] };
}

export function buildMoveToSectionMenuItem(
  sections: readonly ProjectSection[],
  sectionId: string | null,
): ContextMenuItem<ThreadActionMenuId> {
  const selected = sections.some((section) => section.id === sectionId) ? sectionId : null;
  return {
    id: "move-to-section",
    label: "Move to section",
    icon: "folder",
    children: [
      ...orderedProjectSections(sections).map((section) => ({
        id: `move-to-section:${section.id}` as const,
        label: section.parentSectionId
          ? `${sections.find((entry) => entry.id === section.parentSectionId)?.name ?? "Section"} › ${section.name}`
          : section.name,
        checked: section.id === selected,
      })),
      { id: "move-to-unsorted", label: "Unsorted", checked: selected === null },
    ],
  };
}
