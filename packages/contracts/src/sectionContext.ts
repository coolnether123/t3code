import {
  resolveProjectSectionContext,
  type ProjectSection,
  type ProjectSectionScope,
} from "./project.ts";

export function renderProjectSectionRules(
  sections: readonly ProjectSection[],
  sectionId: string | null | undefined,
): string {
  const resolved = resolveProjectSectionContext(sections, sectionId);
  return resolved.sections
    .map((section) => {
      const scope = section.scope;
      return [
        `Section: ${section.name}`,
        scope?.clientName && `Company: ${scope.clientName}`,
        scope?.qboRealm && `QBO company number: ${scope.qboRealm}`,
        scope?.microsoftProfileCode && `Microsoft profile: ${scope.microsoftProfileCode}`,
        scope?.mailbox && `Mailbox: ${scope.mailbox}`,
        scope?.doubleClientId && `Double client: ${scope.doubleClientId}`,
        scope?.standingDecisions?.length &&
          `Standing decisions:\n${scope.standingDecisions.join("\n")}`,
        section.rules && `Rules:\n${section.rules}`,
        section.prompt && `Prompt:\n${section.prompt}`,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}

export function projectSectionClientsDiffer(
  left: ProjectSectionScope,
  right: ProjectSectionScope,
): boolean {
  if (left.qboRealm && right.qboRealm && left.qboRealm !== right.qboRealm) return true;
  return (
    !!left.clientName &&
    !!right.clientName &&
    left.clientName.trim().toLowerCase() !== right.clientName.trim().toLowerCase()
  );
}
