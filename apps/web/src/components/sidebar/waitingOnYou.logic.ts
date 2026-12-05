import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { isOtisWorkThread, isSectionHelperThread } from "./projectSections.logic";

export type WaitingKind = "approval" | "input";

export interface WaitingOnYouEntry {
  readonly thread: EnvironmentThreadShell;
  readonly kind: WaitingKind;
  readonly sectionId: string | null;
  readonly sectionName: string;
  readonly since: string;
}

function waitingKind(thread: EnvironmentThreadShell): WaitingKind | null {
  switch (resolveThreadStatusPill({ thread })?.label) {
    case "Pending Approval":
      return "approval";
    case "Awaiting Input":
      return "input";
    default:
      return null;
  }
}

/** Chats waiting on the user, oldest ask first, in the sections the sidebar shows them in. */
export function resolveWaitingOnYou(
  projects: readonly EnvironmentProject[],
  threads: readonly EnvironmentThreadShell[],
  isSettled: (thread: EnvironmentThreadShell) => boolean = (thread) =>
    thread.settledOverride === "settled",
): readonly WaitingOnYouEntry[] {
  const entries: WaitingOnYouEntry[] = [];
  for (const thread of threads) {
    const kind = waitingKind(thread);
    if (
      kind === null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      isSettled(thread) ||
      // Hidden from sections; their parent chat carries the ask.
      isSectionHelperThread(thread) ||
      isOtisWorkThread(thread, projects)
    )
      continue;
    const project = projects.find(
      (candidate) =>
        candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
    );
    if (!project) continue;
    // Same fallback as groupThreadsIntoSections: an unknown section is Unsorted.
    const section = project.sections?.find((candidate) => candidate.id === thread.sectionId);
    const request = thread.source.pendingRuntimeRequest;
    entries.push({
      thread,
      kind,
      sectionId: section?.id ?? null,
      sectionName: section?.name ?? "Unsorted",
      since: request ? DateTime.formatIso(request.createdAt) : thread.updatedAt,
    });
  }
  return entries.toSorted(
    (a, b) => Date.parse(a.since) - Date.parse(b.since) || a.thread.id.localeCompare(b.thread.id),
  );
}

/** Waiting count per section header, child sections rolled into their parent. */
export function countWaitingBySection(
  project: EnvironmentProject,
  entries: readonly WaitingOnYouEntry[],
): ReadonlyMap<string | null, number> {
  const parents = new Map(
    (project.sections ?? []).map((section) => [section.id, section.parentSectionId]),
  );
  const counts = new Map<string | null, number>();
  for (const entry of entries) {
    if (
      entry.thread.environmentId !== project.environmentId ||
      entry.thread.projectId !== project.id
    )
      continue;
    counts.set(entry.sectionId, (counts.get(entry.sectionId) ?? 0) + 1);
    // Sections nest one level deep.
    const parent = entry.sectionId === null ? undefined : parents.get(entry.sectionId);
    if (parent) counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  return counts;
}
