import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  groupThreadsIntoSections,
  isOtisWorkThread,
  isSectionHelperThread,
  projectSectionDropId,
  reorderProjectSection,
  resolveProjectSectionDrop,
  withSidebarDisplayTitle,
  sortProjectSections,
  pinProjectSection,
} from "./projectSections.logic";

const sections = [
  { id: "b", name: "Second client", collapsed: true },
  { id: "a", name: "First client", collapsed: false },
];

describe("project sections", () => {
  it("orders recent sections before inactive alphabetical sections and preserves dragged positions", () => {
    const now = Date.parse("2026-11-12T12:00:00Z");
    const items = [
      { id: "z", name: "Zulu", collapsed: false },
      { id: "b", name: "Bravo", collapsed: false },
      { id: "a", name: "Alpha", collapsed: false },
      { id: "c", name: "Charlie", collapsed: false },
    ];
    const threads = [
      { sectionId: "z", latestUserMessageAt: "2026-11-11T12:00:00Z" },
      { sectionId: "c", latestRun: { completedAt: "2026-11-12T10:00:00Z" } },
      { sectionId: "b", latestUserMessageAt: "2026-11-04T12:00:00Z" },
    ];
    const sorted = sortProjectSections(items, threads, "recent", now);
    expect(sorted.map((s) => s.id)).toEqual(["c", "z", "a", "b"]);
    const pinned = pinProjectSection(sorted, "b", "z");
    expect(
      sortProjectSections(JSON.parse(JSON.stringify(pinned)), threads, "recent", now).map(
        (s) => s.id,
      ),
    ).toEqual(["c", "b", "z", "a"]);
    const repinned = pinProjectSection(pinned, "b", "c");
    expect(sortProjectSections(repinned, threads, "recent", now).map((s) => s.id)).toEqual([
      "b",
      "c",
      "z",
      "a",
    ]);
    expect(
      sortProjectSections(
        pinned,
        [...threads, { sectionId: "a", latestUserMessageAt: "2026-11-12T11:59:00Z" }],
        "manual",
        now,
      ).map((s) => s.id),
    ).toEqual(["c", "b", "a", "z"]);
    const nested = [
      ...items,
      { id: "child", name: "Child", collapsed: false, parentSectionId: "z" },
    ];
    expect(
      sortProjectSections(
        nested,
        [{ sectionId: "child", latestRun: { startedAt: "2026-11-05T12:00:00Z" } }],
        "recent",
        now,
      ).map((s) => s.id),
    ).toEqual(["z", "child", "a", "b", "c"]);
    expect(pinProjectSection(nested, "child", "a")).toBe(nested);
    const reset = pinned.map(({ sidebarOrder: _order, ...section }) => section);
    expect(sortProjectSections(reset, threads, "recent", now).map((s) => s.id)).toEqual([
      "c",
      "z",
      "a",
      "b",
    ]);
    expect(sortProjectSections(items, threads, "alphabetical", now).map((s) => s.id)).toEqual([
      "a",
      "b",
      "c",
      "z",
    ]);
    expect(sortProjectSections(items, threads, "manual", now).map((s) => s.id)).toEqual([
      "c",
      "z",
      "a",
      "b",
    ]);
  });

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
    expect(grouped[0]?.threads).toEqual(threads);
    expect(groupThreadsIntoSections(sourceSections, threads)[0]?.threads).toEqual(
      grouped[0]?.threads,
    );
    expect(threads[0]?.title).toBe("11/7 Handoff title");
    expect(threads[1]).toEqual({ id: "business", sectionId: "a", title: "Keep me" });
  });

  it("keeps exact current 11/8 titles and excludes helpers without modifying their records", () => {
    const rows = [
      { id: "lmr", title: "11/8 LMR October Invoice Custom Reports", sectionId: "a" },
      { id: "vendor", title: "11/8 Enter ITA vendor invoices", sectionId: "a" },
      {
        id: "native-child",
        title: "/root/pinnacle_entry",
        sectionId: "a",
        lineage: { parentThreadId: "vendor", relationshipToParent: "subagent" },
      },
      { id: "thread:delegated-task:repair", title: "Otis repair: connection", sectionId: "a" },
      { id: "orphan", title: "/root/ap_inventory_retry", sectionId: "a", createdBy: "agent" },
      {
        id: "fork",
        title: "11/8 Human fork",
        sectionId: "a",
        lineage: { parentThreadId: "vendor", relationshipToParent: "fork" },
      },
    ];
    const before = JSON.stringify(rows);
    expect(
      groupThreadsIntoSections(
        [{ id: "a", name: "HT ITA IT Ally", collapsed: false }],
        rows,
      )[0]!.threads.map((t) => t.title),
    ).toEqual([
      "11/8 Human fork",
      "11/8 LMR October Invoice Custom Reports",
      "11/8 Enter ITA vendor invoices",
    ]);
    expect(isSectionHelperThread(rows[2]!)).toBe(true);
    expect(isSectionHelperThread(rows[5]!)).toBe(false);
    expect(JSON.stringify(rows)).toBe(before);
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
