import type {
  EnvironmentId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { DesktopChatLink } from "@t3tools/shared/threadLinks";

export async function resolveChatLinkThread(
  threadId: ThreadId,
  environmentIds: readonly EnvironmentId[],
  exists: (ref: ScopedThreadRef) => Promise<boolean>,
): Promise<ScopedThreadRef | null> {
  const matches = await Promise.all(
    environmentIds.map(async (environmentId) => {
      const ref = { environmentId, threadId };
      return (await exists(ref)) ? ref : null;
    }),
  );
  const found = matches.filter((ref) => ref !== null);
  return found.length === 1 ? found[0]! : null;
}

export function resolveChatLinkSection(
  link: Extract<DesktopChatLink, { kind: "section" }>,
  projects: readonly (ScopedProjectRef & {
    readonly sections?:
      | readonly { readonly id: string; readonly parentSectionId?: string | undefined }[]
      | undefined;
  })[],
) {
  const matches = projects.filter((project) =>
    project.sections?.some((section) => section.id === link.sectionId),
  );
  if (matches.length !== 1) return null;
  const project = matches[0]!;
  const section = project.sections!.find((section) => section.id === link.sectionId)!;
  return {
    environmentId: project.environmentId,
    projectId: project.projectId,
    sectionId: section.id,
    parentSectionId: section.parentSectionId,
  };
}
