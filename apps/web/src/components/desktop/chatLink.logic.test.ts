import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { resolveChatLinkSection, resolveChatLinkThread } from "./chatLink.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread-1");

describe("desktop chat link destinations", () => {
  it("finds a chat on its connected environment and refuses missing or ambiguous IDs", async () => {
    expect(
      await resolveChatLinkThread(
        threadId,
        [local, remote],
        async (ref) => ref.environmentId === remote,
      ),
    ).toEqual({ environmentId: remote, threadId });
    expect(await resolveChatLinkThread(threadId, [local, remote], async () => false)).toBeNull();
    expect(await resolveChatLinkThread(threadId, [local, remote], async () => true)).toBeNull();
    await expect(
      resolveChatLinkThread(threadId, [local, remote], async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
  });

  it("resolves a nested section with its parent without changing its saved collapse state", () => {
    const project = {
      environmentId: remote,
      projectId: ProjectId.make("project"),
      sections: [
        { id: "parent", collapsed: true },
        { id: "child", parentSectionId: "parent", collapsed: true },
      ],
    };
    const link = { kind: "section", sectionId: "child" } as const;
    expect(resolveChatLinkSection(link, [project])).toEqual({
      environmentId: remote,
      projectId: "project",
      sectionId: "child",
      parentSectionId: "parent",
    });
    expect(project.sections.every((section) => section.collapsed)).toBe(true);
    expect(resolveChatLinkSection({ kind: "section", sectionId: "missing" }, [project])).toBeNull();
    expect(
      resolveChatLinkSection(link, [project, { ...project, environmentId: local }]),
    ).toBeNull();
  });
});
