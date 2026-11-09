import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  groupThreadsIntoSections,
  isOtisWorkThread,
  projectSectionDropId,
  reorderProjectSection,
  resolveProjectSectionDrop,
  withSidebarDisplayTitle,
} from "./projectSections.logic";

const sections = [
  { id: "b", name: "Second client", collapsed: true },
  { id: "a", name: "First client", collapsed: false },
];

describe("project sections", () => {
  it("keeps exact source titles when a live row subscription replaces its quiet shell", () => {
    const live = {
      title: "11/7 Accepted handoff",
      status: "running",
      projectId: "original-project",
      worktreePath: "/original-worktree",
    };
    expect(withSidebarDisplayTitle(live, "11/6 Native source title")).toEqual({
      ...live,
      title: "11/6 Native source title",
    });
    expect(withSidebarDisplayTitle(live, undefined)).toBe(live);
    expect(live.title).toBe("11/7 Accepted handoff");
  });
  it("groups tagged lanes and existing Otis section lanes across projects without reclassifying business chats", () => {
    const projects = [
      {
        environmentId: "host",
        id: "business-project",
        sections: [{ id: "otis", name: "Otis work", collapsed: true }],
      },
    ];
    const tagged = {
      environmentId: "host",
      projectId: "infrastructure-project",
      source: { tags: ["otis-infrastructure"] },
      worktreePath: "/infrastructure",
    };
    const legacy = {
      environmentId: "host",
      projectId: "business-project",
      sectionId: "otis",
      worktreePath: "/workroom",
    };
    expect(isOtisWorkThread(tagged, projects)).toBe(true);
    expect(isOtisWorkThread(legacy, projects)).toBe(true);
    expect(isOtisWorkThread({ ...legacy, sectionId: "client" }, projects)).toBe(false);
    expect(tagged.worktreePath).toBe("/infrastructure");
    expect(legacy.projectId).toBe("business-project");
  });
  it("keeps the user's order and groups deleted or missing assignments into Unsorted last", () => {
    const threads = [
      { id: "one", sectionId: "a" },
      { id: "two", sectionId: "deleted" },
      { id: "three", sectionId: null },
      { id: "four", sectionId: "b" },
    ];
    const grouped = groupThreadsIntoSections(sections, threads);
    expect(groupThreadsIntoSections(sections, threads, true).at(-1)?.collapsed).toBe(true);
    expect(grouped.map(({ id, threads }) => [id, threads.map((thread) => thread.id)])).toEqual([
      ["b", ["four"]],
      ["a", ["one"]],
      [null, ["two", "three"]],
    ]);
    expect(
      groupThreadsIntoSections(
        sections.filter(({ id }) => id !== "a"),
        threads,
      ).at(-1)?.threads,
    ).toEqual(threads.slice(0, 3));
  });

  it("reorders within bounds without changing section contents", () => {
    expect(reorderProjectSection(sections, "a", -1)).toEqual([sections[1], sections[0]]);
    expect(reorderProjectSection(sections, "b", -1)).toBe(sections);
    expect(reorderProjectSection(sections, "missing", 1)).toBe(sections);
    const nested = [
      ...sections,
      { id: "child", name: "Payables", collapsed: false, parentSectionId: "b" },
      { id: "other-child", name: "Receivables", collapsed: false, parentSectionId: "b" },
    ];
    expect(reorderProjectSection(nested, "child", -1)).toBe(nested);
    const reordered = reorderProjectSection(nested, "child", 1);
    expect(reordered.map((section) => section.id)).toEqual(["b", "a", "other-child", "child"]);
    expect(groupThreadsIntoSections(reordered, []).map((group) => group.id)).toEqual([
      "b",
      "other-child",
      "child",
      "a",
      null,
    ]);
  });

  it("shows the exact Codex source peers without moving or renaming other business chats", () => {
    const sourceSections = [
      {
        id: "a",
        name: "Client",
        collapsed: false,
        nativeSource: {
          providerInstanceId: ProviderInstanceId.make("codex-christine"),
          workspaceRoot: "/workroom",
          threads: [
            {
              nativeThreadId: "native",
              threadId: ThreadId.make("peer"),
              title: "11/6 Source title",
            },
          ],
        },
      },
    ];
    const threads = [
      { id: "peer", sectionId: "a", title: "11/7 Handoff title" },
      { id: "business", sectionId: "a", title: "Keep me" },
    ];
    const grouped = groupThreadsIntoSections(sourceSections, threads, false, true);
    expect(grouped[0]?.threads).toEqual([
      { ...threads[0], title: "11/6 Source title" },
      threads[1],
    ]);
    expect(groupThreadsIntoSections(sourceSections, threads)[0]?.threads).toEqual(
      grouped[0]?.threads,
    );
    expect(threads[0]?.title).toBe("11/7 Handoff title");
    expect(threads[1]).toEqual({ id: "business", sectionId: "a", title: "Keep me" });
  });

  it("freezes saved section positions across completion, updates, continuation and reload", () => {
    const section = {
      id: "a",
      name: "Client",
      collapsed: false,
      threadOrder: [ThreadId.make("third"), ThreadId.make("first"), ThreadId.make("second")],
    };
    const rows = ["first", "second", "third"].map((id, i) => ({
      id,
      sectionId: "a",
      createdAt: `2026-11-08T00:00:0${i}Z`,
      updatedAt: "before",
      status: "running",
    }));
    const order = (items: typeof rows) =>
      groupThreadsIntoSections([section], items)[0]!.threads.map((t) => t.id);
    expect(order(rows)).toEqual(["third", "first", "second"]);
    const after = rows
      .toReversed()
      .map((t) => ({ ...t, status: "completed", updatedAt: "bulk-shutdown" }));
    expect(order(after)).toEqual(order(rows));
    expect(
      groupThreadsIntoSections(JSON.parse(JSON.stringify([section])), after)[0]!.threads.map(
        (t) => t.id,
      ),
    ).toEqual(order(rows));
    expect(
      order([...after, { ...rows[0]!, id: "new", createdAt: "2026-11-09T00:00:00Z" }]),
    ).toEqual(["third", "first", "second", "new"]);
  });

  it("accepts moves only within the same project and environment, including Unsorted", () => {
    const source = {
      environmentId: EnvironmentId.make("elora"),
      projectId: ProjectId.make("workroom"),
    };
    expect(resolveProjectSectionDrop(projectSectionDropId(source, "a"), source)).toEqual({
      sectionId: "a",
    });
    expect(resolveProjectSectionDrop(projectSectionDropId(source, null), source)).toEqual({
      sectionId: null,
    });
    expect(
      resolveProjectSectionDrop(
        projectSectionDropId({ ...source, environmentId: EnvironmentId.make("millie") }, "a"),
        source,
      ),
    ).toBeNull();
    expect(
      resolveProjectSectionDrop(
        projectSectionDropId({ ...source, projectId: ProjectId.make("other") }, "a"),
        source,
      ),
    ).toBeNull();
    expect(resolveProjectSectionDrop("project-section:bad-json", source)).toBeNull();
  });
});
